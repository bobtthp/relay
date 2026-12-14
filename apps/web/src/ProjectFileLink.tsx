import { useEffect, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { createPortal } from 'react-dom'
import { authenticatedFetch } from './services/auth'

export type FileProject = { id: string; path: string }

function projectFilePath(href: string, root: string, parent = '') {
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
    if (!file || file.startsWith('/')) return
    const parts = parent.split('/').slice(0, -1)
    for (const part of file.split('/')) {
      if (part === '..') {
        if (!parts.pop()) return
      } else if (part && part !== '.') parts.push(part)
    }
    return parts.join('/')
  } catch {
    return
  }
}

export function ProjectFileLink({ href, children, project, language, parent }: {
  parent?: string
  href?: string
  children?: ReactNode
  project: FileProject
  language: 'zh' | 'en'
}) {
  const file = href && projectFilePath(href, project.path, parent)
  const [open, setOpen] = useState(false)
  if (!file) {
    if (!parent) return <a href={href}>{children}</a>
    if (href?.startsWith('#')) return <a href={href} onClick={event => {
      event.preventDefault()
      const article = event.currentTarget.closest('article')
      if (!article) return
      let anchor: string
      try { anchor = decodeURIComponent(href.slice(1)) } catch { return }
      const heading = Array.from(article.querySelectorAll('h1,h2,h3,h4,h5,h6')).find(node =>
        node.textContent?.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-') === anchor.toLowerCase())
      heading?.scrollIntoView({ block: 'start' })
    }}>{children}</a>
    return href && /^(https?:|mailto:|\/\/)/i.test(href)
      ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <>{children}</>
  }

  return <>
    <a href={href} onClick={event => { event.preventDefault(); setOpen(true) }}>{children}</a>
    {open && <FilePreview project={project} file={file} language={language} onClose={() => setOpen(false)} />}
  </>
}

const isMarkdown = (file: string) => /\.(md|markdown|mdown)$/i.test(file)

function useFilePreview(projectId: string, file: string) {
  const [preview, setPreview] = useState<{ url: string; type: string; text?: string }>()
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    let url: string | undefined
    const loadFile = async () => {
      const query = new URLSearchParams({ path: file })
      const response = await authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/file-content?${query}`, { signal: controller.signal })
      if (!response.ok) throw new Error('Unable to read project file')
      const blob = await response.blob()
      const text = blob.type.startsWith('text/plain') || isMarkdown(file) ? await blob.text() : undefined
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

  return { preview, error }
}

function ProjectImage({ projectId, file, alt }: { projectId: string; file: string; alt: string }) {
  const { preview } = useFilePreview(projectId, file)
  return preview?.type.startsWith('image/') ? <img src={preview.url} alt={alt} /> : <>{alt}</>
}

function FilePreview({ project, file, language, onClose }: {
  project: FileProject
  file: string
  language: 'zh' | 'en'
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { preview, error } = useFilePreview(project.id, file)
  const [source, setSource] = useState(false)
  const markdown = isMarkdown(file) && preview?.text !== undefined
  const zh = language === 'zh'
  const name = file.split('/').at(-1) ?? file

  useEffect(() => { dialog.current?.showModal() }, [])

  return createPortal(<dialog ref={dialog} className="project-file-preview" aria-label={name}
    onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
    onClose={event => { event.stopPropagation(); onClose() }}>
    <header>
      <strong>{name}</strong>
      {markdown && <div className="document-mode" role="group" aria-label={zh ? '查看方式' : 'View mode'}>
        <button type="button" aria-pressed={!source} onClick={() => setSource(false)}>{zh ? '预览' : 'Preview'}</button>
        <button type="button" aria-pressed={source} onClick={() => setSource(true)}>{zh ? '源码' : 'Source'}</button>
      </div>}
      {preview && <a href={preview.url} download={name}>{zh ? '下载' : 'Download'}</a>}
      <button type="button" onClick={onClose}>{zh ? '关闭' : 'Close'}</button>
    </header>
    {error ? <p role="alert">{zh ? '无法读取项目文件' : 'Unable to read project file'}</p>
      : !preview ? <p role="status">{zh ? '正在读取文件…' : 'Loading file…'}</p>
      : preview.type.startsWith('image/') ? <img src={preview.url} alt={name} />
      : preview.type.startsWith('video/') ? <video src={preview.url} controls />
      : preview.type === 'application/pdf' ? <iframe src={preview.url} title={name} />
      : markdown && !source ? <article className="message-markdown" tabIndex={0}>
        <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
          a: ({ href, children }) => <ProjectFileLink href={href} project={project} language={language} parent={file}>{children}</ProjectFileLink>,
          img: ({ src, alt }) => {
            const path = typeof src === 'string' && projectFilePath(src, project.path, file)
            if (path && /\.(png|jpe?g|gif|webp|avif)$/i.test(path)) return <ProjectImage projectId={project.id} file={path} alt={alt ?? ''} />
            return typeof src === 'string' && /^https?:\/\//i.test(src)
              ? <a href={src} target="_blank" rel="noopener noreferrer">{alt || src}</a> : <>{alt}</>
          },
        }}>{preview.text}</ReactMarkdown>
      </article>
      : preview.text !== undefined ? <pre>{preview.text}</pre>
      : <p>{zh ? '请下载文件查看' : 'Download the file to view it'}</p>}
  </dialog>, document.body)
}
