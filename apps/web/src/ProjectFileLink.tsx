import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { authenticatedFetch } from './services/auth'

export type FileProject = { id: string; path: string }

function projectFilePath(href: string, root: string) {
  try {
    let file = href
    if (/^https?:\/\//i.test(href)) {
      const url = new URL(href)
      if (url.origin !== window.location.origin) return
      file = url.pathname
    } else if (/^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith('//')) {
      return
    }
    file = decodeURIComponent(file.split('#')[0].split('?')[0]).replace(/:\d+(?::\d+)?$/, '')
    const prefix = root.replace(/\/+$/, '') + '/'
    if (file.startsWith(prefix)) return file.slice(prefix.length)
    if (file && !file.startsWith('/')) return file
  } catch {
    return
  }
}

export function ProjectFileLink({ href, children, project, language }: {
  href?: string
  children?: ReactNode
  project: FileProject
  language: 'zh' | 'en'
}) {
  const file = href && projectFilePath(href, project.path)
  const [open, setOpen] = useState(false)
  if (!file) return <a href={href}>{children}</a>

  return <>
    <a href={href} onClick={event => { event.preventDefault(); setOpen(true) }}>{children}</a>
    {open && <FilePreview projectId={project.id} file={file} language={language} onClose={() => setOpen(false)} />}
  </>
}

function FilePreview({ projectId, file, language, onClose }: {
  projectId: string
  file: string
  language: 'zh' | 'en'
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [preview, setPreview] = useState<{ url: string; type: string; text?: string }>()
  const [error, setError] = useState(false)
  const zh = language === 'zh'
  const name = file.split('/').at(-1) ?? file

  useEffect(() => { dialog.current?.showModal() }, [])

  useEffect(() => {
    const controller = new AbortController()
    let url: string | undefined
    const loadFile = async () => {
      const query = new URLSearchParams({ path: file })
      const response = await authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/file-content?${query}`, { signal: controller.signal })
      if (!response.ok) throw new Error('Unable to read project file')
      const blob = await response.blob()
      const text = blob.type.startsWith('text/plain') ? await blob.text() : undefined
      if (controller.signal.aborted) return
      url = URL.createObjectURL(blob)
      setPreview({ url, type: blob.type, text })
    }
    void loadFile().catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [projectId, file])

  return createPortal(<dialog ref={dialog} className="project-file-preview" aria-label={name} onClose={onClose}>
    <header>
      <strong>{name}</strong>
      {preview && <a href={preview.url} download={name}>{zh ? '下载' : 'Download'}</a>}
      <button type="button" onClick={onClose}>{zh ? '关闭' : 'Close'}</button>
    </header>
    {error ? <p role="alert">{zh ? '无法读取项目文件' : 'Unable to read project file'}</p>
      : !preview ? <p role="status">{zh ? '正在读取文件…' : 'Loading file…'}</p>
      : preview.type.startsWith('image/') ? <img src={preview.url} alt={name} />
      : preview.type.startsWith('video/') ? <video src={preview.url} controls />
      : preview.type === 'application/pdf' ? <iframe src={preview.url} title={name} />
      : preview.text !== undefined ? <pre>{preview.text}</pre>
      : <p>{zh ? '请下载文件查看' : 'Download the file to view it'}</p>}
  </dialog>, document.body)
}
