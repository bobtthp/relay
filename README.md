# Relay

[English](README.md) · [简体中文](README.zh-CN.md)

Relay lets you continue coding-agent work on your Mac from any browser. It runs
Codex and Claude Code tasks side by side, can switch a task between them, and
gives both agents a shared project memory. This repository contains the
open-source local Agent and browser UI. The hosted
Relay Cloud control plane is maintained separately and is not included in this
source distribution.

## Preview

![Relay web interface showing task execution logs and the Codex conversation](en.jpg)

## Repository map

```text
apps/
  web/             Current local-first browser product
packages/
  agent/           Open-source Relay Agent for macOS
  protocol/        Open protocol types, versioning and client SDKs
  shared/          Shared domain types and utilities
deploy/
  launchd/         macOS private LaunchAgent installer and guide
  homebrew/        local Homebrew formula installer and service guide
docs/
  architecture.md  Product, trust boundary and rollout design
```

Read [the architecture document](docs/architecture.md) before changing the
Agent trust boundary.

## Security model

Relay starts privileged coding-agent work. By default it is available to
devices on the local network and requires a generated access token stored in
`~/.relay-web/auth-token`. Use it only on a trusted network; never expose port
3000 to the public internet or forward it on your router. Automatic approval is
opt-in; check the approval setting and review the activity recorded in each
session.

## Run locally

Relay's local Agent currently targets macOS. Install Node.js 22.13 or newer and at
least one agent CLI, signed in from a local terminal:

- **Codex CLI**: sign in with `codex login`.
- **Claude Code** 2.1.289 or newer: run `claude` once and sign in. Relay always
  runs your own Claude Code and blocks Claude tasks, pointing to the Overview
  page, when it is missing, too old, or signed out. The Overview page can
  install either CLI. On macOS, **Install for Relay** keeps a separate native
  Claude Code in `$RELAY_DATA_DIR/bin/claude` (default `~/.relay-web/bin/claude`).
  Relay checks the official SHA-256, macOS signature and CLI version before
  switching. Use **Update Claude Code** for updates. Relay disables background
  updates only for its Claude processes and leaves terminal installations alone.
  An explicit `CLAUDE_BIN` takes precedence. Copy the sign-in command from Agent accounts.

Relay uses the existing CLI sessions and does not store your Codex or Claude
credentials.

```sh
cp .env.example .env
npm ci
npm run dev:backend
```

In a second terminal, run `npm run dev` and open `http://localhost:5173`.
On first launch, choose a local Git repository in the Relay UI. When the
browser asks for the access token, read it with `cat ~/.relay-web/auth-token`.

## Project terminal

Start the Agent with `RELAY_WEB_TERMINAL=1 npm run dev:backend` on your Mac, then select **Open terminal** on a project page. The shell starts in the project directory with your macOS user's permissions. Run `codex` or `claude` once the CLI is installed and available in that shell. Returning to tasks, changing projects, or disconnecting ends the terminal session.

For Homebrew or LaunchAgent installs, set `RELAY_WEB_TERMINAL=1` in the Agent service environment and restart it. The browser needs a Relay access token even when the Agent listens only on loopback. Use the terminal on a trusted network.

## Development

```sh
npm run check
npm run build
```

Relay state is stored outside the target repository by default. Codex retains
ownership of its own thread history.

## Install as a macOS service

Requirements: macOS, Homebrew, and the Codex CLI and/or Claude Code, signed in
as described above. Each release publishes precompiled bottles for Apple Silicon
and Intel on macOS 15 and 26, so the normal install downloads Relay without
building it locally. Building from source or using an OS/architecture without a
published bottle requires compatible Command Line Tools.

Add the source repository as a tap and install Relay:

```sh
brew tap bobtthp/relay https://github.com/bobtthp/relay.git
brew install bobtthp/relay/relay
brew services start bobtthp/relay/relay
```

Open `http://127.0.0.1:3000` on the Mac, or `http://<Mac-LAN-IP>:3000` from a
device on the same trusted network. Enter the access token shown by the
installer; retrieve it later with `cat ~/.relay-web/auth-token`. Do not expose
port 3000 to the public internet or forward it on your router. Manage the
background service with:

```sh
brew services stop bobtthp/relay/relay
brew services restart bobtthp/relay/relay
brew services list
```

Upgrade to the latest release with:

```sh
brew update && brew upgrade --formula bobtthp/relay/relay
```

To uninstall Relay while keeping its local task data:

```sh
brew services stop bobtthp/relay/relay
brew uninstall bobtthp/relay/relay
```

The source repository hosts the tap formula. Maintainers installing from a
local checkout can use the [local Homebrew guide](deploy/homebrew/README.md).
See the [LaunchAgent guide](deploy/launchd/README.md) for the alternative
setup, which uses an existing local Node.js installation and does not use
Homebrew to install or manage Relay.

## Use Relay from a phone or iPad

The responsive Relay interface works in mobile Safari on iPhone and iPad. Relay
and the Codex CLI continue running on your Mac; the mobile device connects to
that Mac to view tasks and send instructions.

For private remote access, install and sign in to Tailscale on the Mac and
mobile device, then use Tailscale Serve as an HTTPS proxy to Relay. Open the
Mac's Tailscale HTTPS address in Safari, enter the access token, and limit
access with your tailnet ACLs. Do not expose port 3000 to the public internet.
See the [private remote access guide](deploy/launchd/README.md#private-remote-access).

## Temporary project image uploads

Select **Images** in a workspace to upload PNG, JPEG, GIF, or WebP files. Relay
stores them under `/tmp/relay/uploads/<project-id>/` and shows the absolute path
that Codex or Claude can use in a task. Each file is limited to 10 MB. These are
temporary assets and macOS may remove them automatically.

The Images page can also create a project-scoped collaborative upload link.
Anyone with that unguessable link can upload images without the Relay access
token, but cannot list images or see local paths. Regenerating or disabling the
link revokes the old URL. Share it only over a trusted LAN or private network
such as Tailscale; do not expose Relay to the public internet.

## Codex and Claude Code tasks

Choose the agent, model, and reasoning level when you start a task. Claude
tasks use the same approval cards and automatic-approval setting as Codex:
commands, file edits with a diff, and Claude's questions. The top bar shows the
5-hour and 7-day usage windows for the agent of the selected task.

### Multiple local Agent accounts

Relay can keep any number of named Codex and Claude account profiles, such as
`Personal 1`, `Personal 2`, or `Client A`. Open **Agent accounts** in the web
interface to add a profile, then copy its login command and complete the normal
CLI login in Terminal. Profiles are available to every project; each task keeps
the account it selected, and an idle task can switch to another profile.

Relay stores profile names and isolated config-directory paths in
`~/.relay-web/agent-accounts.json`. Codex and Claude keep their own credentials
inside those directories; Relay does not put tokens or passwords in its config
file. Removing a profile keeps its login directory on disk to avoid deleting
credentials unexpectedly.

### Switch agents within a task

When an agent runs out of quota, or you simply want the other one, use the
**Codex / Claude** switch next to the model selector while the task is idle (a
failed task also offers a button). Each agent keeps its own session; switching
back resumes it. Replies in the timeline are labelled with the agent that wrote
them.

The incoming agent receives a handoff assembled from what Relay recorded: the
recent conversation, changed files, commands and failures, and the current
`git status`. It works even when the previous agent can no longer answer. With
**Agents keep a progress checkpoint** turned on under Settings → Agent handoff
(off by default), agents keep a short progress note for handoffs. After Codex or
Claude compacts context, Relay carries that note into the next new user turn.
The task header shows estimated tokens for these additions.

Relay tracks native sessions, models, checkpoint state and event cursors per
agent and account. A handoff prioritizes the first and latest unseen requests,
checkpoint and errors within about 1,600 tokens. It stays pending until the
receiver completes a turn, so a retry may repeat some information. When Codex
requires a fresh thread, the replayed conversation text has a separate budget
of about 12,000 tokens. These limits leave the current message intact.

In the task view, open **Project instructions** to see which files Relay could
confirm the session loaded. Relay matches Codex's startup record to a rules file
at the repository root and records project-local paths reported by Claude.
Expand a file under **Current repository versions** to read the Markdown source
on disk. The panel compares current file hashes with the session-start snapshot
when available. Sessions without matching evidence show **No load evidence yet**.
Use **Refresh files** to reread the files on disk. On an idle task, choose
**Reload Agent rules** to continue in a fresh agent session on the next message
while keeping the task's conversation in Relay.

## Execution logs

Open **Logs** on a task and switch between **Output** and **Entries**. Output is the
initial view. The browser remembers your choice. Output shows commands and exit codes,
preserves whitespace, and highlights common ANSI colors and file changes. Toggle line
wrapping or copy the displayed filtered output. Entries can be expanded and copied individually.

Both views support search, type filters and live updates. Scroll up to pause following,
then select **Latest** to resume. The most recent 100 matches appear first.
Choose **Show earlier logs** to see more.

## HTML and image previews

Click a project file link or inline code path such as `reports/index.html` or `assets/hero.png`
in an agent reply to preview and download it. Click a project image in a reply or Markdown
document to switch between fit and actual size. Supported formats depend on browser decoding
and include PNG, APNG, JPEG, GIF, WebP, AVIF, SVG, BMP and ICO.

HTML and HTM files have a source view and a static sandboxed preview. The preview disables
scripts and external requests. Relative project stylesheets, images and CSS background images
are supported, up to 40 local resource references and 16 MiB in total per preview.
Pages that depend on JavaScript or remote resources may be incomplete.

## Task API

Set a dedicated `RELAY_API_TOKEN` to enable [the asynchronous task API](docs/task-api.md)
at `/api/v1`. Clients can submit structured requests with an output schema,
attach PNGs, poll results, check usage and cancel work. The API is disabled by default.

## Image generation API

Send an authenticated JSON request to `POST /api/images/generations` with
`{"prompt":"Watercolor harbor at dawn"}`. Relay uses a signed-in Codex account
and returns one image in `data[0].b64_json` with `data[0].mime_type`. Optionally
pass `accountId`, `model`, or `projectId`. With a project ID, Relay also saves
a temporary project image and returns `image.previewUrl`. Allow up to five minutes.
For asynchronous jobs and idempotent retries, see the
[asynchronous image API](docs/image-api.md).

## Task context and automatic compaction

The task header shows the latest context usage, window size and percentage for
the active agent session. Approximate counts have an ≈ prefix. Missing readings
appear as “Awaiting usage” or a dash. Session spending is tracked separately.

Relay enables auto-compaction on new and existing tasks by default. After a
successful turn with fresh usage at or above 80%, Relay requests compaction.
Configured Claude percentages and custom Codex token thresholds take precedence.
Failed, interrupted, pending approval and already compacted turns are skipped.
Compaction may use quota and lose detail. The per-task switch controls Relay's
requests. Manual compaction and the agent's native policy remain available.

## Shared project memory

Codex and Claude can share one long-term memory per project: conventions,
decisions, pitfalls, and preferences that matter in future sessions. Turn it on
for a project from **Memory** in the sidebar.

- Claude Code's auto-memory is redirected into the project's memory directory.
  Codex receives the rules and index at session start or once when shared
  memory first becomes available to an existing session. Relay ranks metadata by
  task title keywords and recency within about 800 tokens. Existing sessions
  get a short notice when the index changes. Claude manages its native auto-memory separately.
- Relay rebuilds `MEMORY.md` from Markdown entries. The index fits within 200 lines
  and 16,000 UTF-8 bytes. Omitted entries remain available in the directory.
  Write durable facts in English as reference material. Use checkpoints for task progress.
- Edit or delete entries on the memory page. Each entry shows who wrote it, and
  a change log records every edit.
- Import existing Claude Code memories for the project. The import copies them
  (originals stay untouched) and can be rolled back.
- When memory grows, **Propose consolidation** asks Claude or Codex, in one
  tool-less call, to propose merging duplicates and removing outdated entries. Nothing
  changes until you apply the proposal, and removed entries are archived.
  If an affected entry changed since generation began, Relay rejects the
  proposal. Generate a fresh one to include those edits.
- The memory page shows the estimated extra tokens memory costs, per task and
  as a share of task tokens.

## DeepSeek

To use DeepSeek models in Codex tasks, enter a DeepSeek API key in Settings.
`deepseek-flash` and `deepseek-v4-pro` then appear in the model list. Relay
stores the key only on this Mac and configures the provider itself; you do not
need to edit `~/.codex/config.toml`.

## Custom model providers

Open **Agent settings → Custom model provider** to add a model served locally,
on the LAN, or by a remote service. Enter any HTTP or HTTPS Base URL, the model
ID, and an optional API key. Use HTTPS for remote services so the key is not
sent in cleartext. The model then appears in the Codex model selector; Relay
keeps Codex as the tool and approval runtime while inference uses the configured
endpoint. It must implement the Responses API at `/responses`; a Chat
Completions-only server is not sufficient.

Enable **Delegate pre-commit regression to this provider** in the same card to gate an
agent's `git commit` command. Relay runs the repository's shared `ci-local`
entry when present, otherwise its standard check, test, build, and UI install
scripts. The configured model reviews the bounded result. A failed command, invalid
model verdict, unavailable provider endpoint, or changed worktree snapshot blocks
the commit request.

## Network proxy

The Relay service runs in the background and does not inherit proxy variables
from your shell. If your network reaches the agents' APIs only through a proxy,
set it under **Settings → HTTP proxy** (Relay offers your macOS system proxy).
Without it, Claude requests can fail with `403 Request not allowed`.

## Customize Relay

Open the settings button in the top-right corner to change the reading size
and interface language. You can enable task-completion sounds, choose Chime,
Bell, or Digital, adjust the volume, and preview the sound. Settings also hold
the DeepSeek API key, local model and regression delegation, the HTTP proxy,
and agent-handoff checkpoints. Automatic
approval is optional and off by default; review its description in Settings
before enabling it.

## Where Relay keeps data

Stop the old backend before upgrading. On first open, Relay imports legacy
tasks and events in a transaction and verifies row counts before committing.
The original `state.json` remains unchanged. Only SQLite receives new writes.
Stop Relay before copying the whole project data directory for backup, including
any `-wal` and `-shm` files. Older releases only see the pre-migration snapshot.

After a restart, unfinished tasks are marked interrupted and old approvals
expire. Check the workspace and send a message to continue. History loads in
pages of up to 1,000 events. Scroll up or choose **Load earlier messages**.

Everything stays on the Mac under `~/.relay-web/` (or `$RELAY_DATA_DIR`):

```text
auth-token               access token for the browser
provider-settings.json   Provider keys, local model/regression, proxy, checkpoints (mode 600)
projects/<hash>/
  tasks.sqlite           tasks, archives, session metadata and events
  state.json             preserved legacy snapshot, when present
  memory/                shared project memory (MEMORY.md is rebuilt by Relay)
  memory-audit.jsonl     memory change log
  checkpoints/           per-task progress notes used for handoffs
```

Codex and Claude Code keep their own session histories in `~/.codex` and
`~/.claude`.

## Status

Implemented:

- Codex and Claude Code tasks: streamed messages, approvals, interruption,
  session resume, history, and token usage; local Codex session discovery and a
  cross-task activity feed.
- Switching a task between Codex and Claude with an automatic handoff, and
  optional progress checkpoints.
- Shared project memory for both agents, with Claude memory import,
  consolidation, a change log, and token estimates.
- DeepSeek models in Codex tasks, an HTTP proxy setting, and Codex and Claude
  plan usage windows.
- Session timelines that group consecutive execution progress into one card and
  follow new output automatically, keeping the latest response in view.
- Per-task model and reasoning selections saved by the Agent and restored when
  the task is opened from another device connected to that Agent.
- Optional completion sounds with three styles, volume control, and preview.
- Responsive browser UI with a mobile navigation drawer and layouts for narrow
  screens.
- Explicit command, file-change, and permission approvals; MCP forms and URL
  confirmations; and Codex user-input prompts.
- Optional automatic approval, disabled by default and stored by the Agent so
  connected devices share the setting. When enabled, it accepts command requests,
  file changes only when a reviewable diff is available, and permissions limited
  to the current turn. MCP URLs, forms, and Codex questions still need manual
  handling. Relay never opens MCP URLs automatically, and unsupported form
  schemas can only be declined.
- Local task cache and authenticated macOS service installers: LaunchAgent under
  `deploy/launchd/` and Homebrew formula/service under `deploy/homebrew/`.

Planned: extraction of the local Relay Agent, machine pairing, a hosted relay
control plane, SSH machine registration, and encrypted credential storage.

## License

[MIT](LICENSE)
