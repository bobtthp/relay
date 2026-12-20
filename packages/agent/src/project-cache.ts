import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { SessionEvent, Task } from '../../protocol/src/types.js'

export type DeletedTask = { task: Task; deletedAt: string }
type LegacyState = { tasks: Task[]; events: SessionEvent[]; deletedTasks?: (DeletedTask & { events: SessionEvent[] })[] }

const relayDataDirectory = process.env.RELAY_DATA_DIR ?? path.join(os.homedir(), '.relay-web')
export const projectDataDirectory = (projectPath: string) => path.join(relayDataDirectory, 'projects', createHash('sha256').update(projectPath).digest('hex'))

/** One connection per loaded project. Archived tasks retain their original event rows. */
export class ProjectStore {
  private readonly db: DatabaseSync
  private readonly writeTask: StatementSync
  private readonly insertEvent: StatementSync
  private readonly progress: StatementSync

  constructor(projectPath: string) {
    const directory = projectDataDirectory(projectPath)
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const target = path.join(directory, 'tasks.sqlite')
    this.db = new DatabaseSync(target)
    try {
      fs.chmodSync(target, 0o600)
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON')
      const version = this.db.prepare('PRAGMA user_version').get()!.user_version
      if (version !== 0 && version !== 1) throw new Error(`Unsupported task database version ${version}`)
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL, deleted_at TEXT);
        CREATE TABLE IF NOT EXISTS events (
          task_id TEXT NOT NULL REFERENCES tasks(id), seq INTEGER NOT NULL, id TEXT NOT NULL UNIQUE,
          progress_key TEXT, kind TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(task_id, seq)
        );
        CREATE INDEX IF NOT EXISTS progress_lookup ON events(task_id, progress_key) WHERE progress_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS user_turns ON events(task_id, seq) WHERE kind='user_message';
      `)
      this.writeTask = this.db.prepare('INSERT INTO tasks VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body, deleted_at=excluded.deleted_at')
      this.insertEvent = this.db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?)')
      this.progress = this.db.prepare('SELECT body FROM events WHERE task_id=? AND progress_key=? ORDER BY seq DESC LIMIT 1')
      if (version === 0) this.migrate(path.join(directory, 'state.json'))
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private transaction(action: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      action()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private migrate(source: string) {
    // Leave the old snapshot untouched. A failed import rolls back the version too.
    this.transaction(() => {
      if (this.db.prepare('PRAGMA user_version').get()!.user_version !== 0) return
      if (fs.existsSync(source)) {
        const state = JSON.parse(fs.readFileSync(source, 'utf8')) as LegacyState
        if (!Array.isArray(state.tasks) || !Array.isArray(state.events)) throw new Error(`Invalid task cache: ${source}`)
        const archived = state.deletedTasks ?? []
        let count = state.events.length
        for (const task of [...state.tasks].reverse()) this.save(task)
        for (const event of state.events) this.append(event)
        for (const item of archived) {
          this.save(item.task, item.deletedAt)
          for (const event of item.events) this.append(event)
          count += item.events.length
        }
        if (this.db.prepare('SELECT count(*) AS n FROM tasks').get()!.n !== state.tasks.length + archived.length ||
            this.db.prepare('SELECT count(*) AS n FROM events').get()!.n !== count) throw new Error(`Incomplete task import: ${source}`)
      }
      this.db.exec('PRAGMA user_version=1')
    })
  }

  list() {
    return this.db.prepare(`SELECT body, deleted_at,
      (SELECT max(seq) FROM events WHERE task_id=tasks.id) AS seq FROM tasks ORDER BY rowid DESC`).all()
      .map(row => ({ task: JSON.parse(String(row.body)) as Task, deletedAt: row.deleted_at as string | null, sequence: Number(row.seq ?? 0) }))
  }

  save(task: Task, deletedAt: string | null = null) {
    this.writeTask.run(task.id, JSON.stringify(task), deletedAt)
  }

  append(event: SessionEvent, task?: Task) {
    const insert = () => {
      const key = event.payload.method === 'relay/progress' && typeof event.payload.progressKey === 'string' ? event.payload.progressKey : null
      this.insertEvent.run(event.taskId, event.sequence, event.id, key, event.type, JSON.stringify(event))
    }
    if (task) this.transaction(() => { this.save(task); insert() })
    else insert()
  }

  // Only needed on startup for a turn interrupted between task checkpoints.
  lastMessageTime(taskId: string) {
    return this.db.prepare(`SELECT json_extract(body, '$.createdAt') AS sent
      FROM events WHERE task_id=? AND (kind='user_message' OR (kind='assistant_message'
        AND json_extract(body, '$.payload.method') IN ('item/agentMessage/delta', 'relay/localModel/messageDelta')))
      ORDER BY seq DESC LIMIT 1`).get(taskId)?.sent as string | undefined
  }

  findProgress(taskId: string, key: string): SessionEvent | undefined {
    const row = this.progress.get(taskId, key)
    return row ? JSON.parse(String(row.body)) : undefined
  }

  updateProgress(event: SessionEvent) {
    this.db.prepare('UPDATE events SET body=? WHERE task_id=? AND seq=? AND id=?')
      .run(JSON.stringify(event), event.taskId, event.sequence, event.id)
  }

  recent(taskId: string, before = Number.MAX_SAFE_INTEGER, limit = 1000, since = 0): SessionEvent[] {
    return this.db.prepare('SELECT body FROM events WHERE task_id=? AND seq>? AND seq<? ORDER BY seq DESC LIMIT ?')
      .all(taskId, since, before, limit).reverse().map(row => JSON.parse(String(row.body)))
  }

  context(taskId: string, since: number, before: number): SessionEvent[] {
    // A single large streamed reply can push every user instruction out of the tail.
    const turns = this.db.prepare(`SELECT body FROM events WHERE task_id=? AND kind='user_message'
      AND seq>? AND seq<? ORDER BY seq DESC LIMIT 8`).all(taskId, since, before)
    const first = this.db.prepare(`SELECT body FROM events WHERE task_id=? AND kind='user_message'
      AND seq>? AND seq<? ORDER BY seq LIMIT 1`).get(taskId, since, before)
    const tail = this.recent(taskId, before, 1000, since)
    const byId = new Map(tail.map(event => [event.id, event]))
    for (const row of first ? [...turns, first] : turns) {
      const event = JSON.parse(String(row.body)) as SessionEvent
      byId.set(event.id, event)
    }
    return [...byId.values()].sort((a, b) => a.sequence - b.sequence)
  }

  close() { this.db.close() }
}
