import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { createPortal } from 'react-dom'
import { imageData, isHtml, isImage, projectFilePath, readProjectFile, staticHtml, type FileProject } from './projectPreview'

export type { FileProject } from './projectPreview'
const InsideLink = createContext(false)

export function ProjectFileLink({ href, children, project, language, parent }: {
  parent?: string
  href?: string
  children?: ReactNode
  project: FileProject
  language: 'zh' | 'en'
}) {
  const file = href && projectFilePath(href, project.path, parent)
  children = <InsideLink.Provider value={true}>{children}</InsideLink.Provider>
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
    {open && <FilePreview key={project.id + file} project={project} file={file} language={language} onClose={() => setOpen(false)} />}
  </>
}

const isMarkdown = (file: string) => /\.(md|markdown|mdown)$/i.test(file)

type Preview = { url: string; type: string; text?: string; image?: string }

function useFilePreview(projectId: string, file: string, loaded?: Preview) {
  const [preview, setPreview] = useState<Preview | undefined>(loaded)
  const [error, setError] = useState(false)
  useEffect(() => {
    if (loaded) return
    const controller = new AbortController()
    let url: string | undefined
    const loadFile = async () => {
      const blob = await readProjectFile(projectId, file, controller.signal)
      const svg = /\.svg$/i.test(file)
      const text = !svg && (blob.type.startsWith('text/plain') || isMarkdown(file) || isHtml(file)) ? await blob.text() : undefined
      const svgImage = svg ? await imageData(file, blob) : undefined
      if (controller.signal.aborted) return
      url = URL.createObjectURL(svg || isHtml(file) ? blob.slice(0, blob.size, 'text/plain') : blob)
      setPreview({ url, type: blob.type, text, image: svgImage ?? (blob.type.startsWith('image/') ? url : undefined) })
    }
    void loadFile().catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [projectId, file, loaded])
  return { preview, error }
}

type ProjectProps = { project: FileProject; language: 'zh' | 'en' }

// Agents often return a bare inline code path. Keep fenced code and link labels intact.
export function ProjectCode({ children, className, ...props }: ProjectProps & { children?: ReactNode; className?: string }) {
  const linked = useContext(InsideLink)
  const code = <code className={className}>{children}</code>
  if (linked || className || typeof children !== 'string' || /[\r\n]/.test(children)) return code
  const file = projectFilePath(children, props.project.path)
  return file && (isHtml(file) || isImage(file))
    ? <ProjectFileLink {...props} href={children}>{code}</ProjectFileLink> : code
}

export function ProjectImage({ src, alt, parent, ...props }: ProjectProps & { src?: string; alt?: string; parent?: string }) {
  const file = src && projectFilePath(src, props.project.path, parent)
  if (file && isImage(file)) return <LazyThumbnail key={props.project.id + file} {...props} file={file} alt={alt || file.split('/').at(-1)!} />
  if (src && /^https?:\/\//i.test(src)) {
    if (!parent) return <img src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" />
    return <a href={src} target="_blank" rel="noopener noreferrer">{alt || src}</a>
  }
  return <>{alt}</>
}

type ThumbnailProps = ProjectProps & { file: string; alt: string }

// Defer the authenticated fetch itself, not just decoding the resulting blob.
function LazyThumbnail(props: ThumbnailProps) {
  const placeholder = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!placeholder.current || visible) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setVisible(true)
    }, { rootMargin: '400px' })
    observer.observe(placeholder.current)
    return () => observer.disconnect()
  }, [visible])
  return visible ? <Thumbnail {...props} /> : <span ref={placeholder}>{props.alt}</span>
}

function Thumbnail({ project, language, file, alt }: ThumbnailProps) {
  const inLink = useContext(InsideLink)
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  const { preview, error } = useFilePreview(project.id, file)
  if (failed || error) return <span>{alt} ({language === 'zh' ? '图片不可用' : 'Image unavailable'})</span>
  if (!preview?.image) return <>{alt}</>
  const image = <img src={preview.image} alt={alt} loading="lazy" onError={() => setFailed(true)} />
  if (inLink) return image
  return <>
    <button className="project-image-thumb" type="button" onClick={() => setOpen(true)}>{image}</button>
    {open && <FilePreview project={project} file={file} language={language} loaded={preview} onClose={() => setOpen(false)} />}
  </>
}

function HtmlPreview({ project, file, text, language }: ProjectProps & { file: string; text: string }) {
  const [result, setResult] = useState<{ html: string; incomplete: boolean }>()
  const [error, setError] = useState(false)
  const zh = language === 'zh'
  useEffect(() => {
    const controller = new AbortController()
    void staticHtml(project, file, text, controller.signal)
      .then(value => { if (!controller.signal.aborted) setResult(value) })
      .catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [project.id, project.path, file, text])
  if (error) return <p role="alert">{zh ? '无法预览 HTML，请查看源码' : 'Unable to preview HTML. View source instead.'}</p>
  if (!result) return <p role="status">{zh ? '正在加载页面…' : 'Loading page…'}</p>
  return <>
    <div className="project-preview-note">
      {zh ? '静态预览 · 脚本和外部请求已禁用' : 'Static preview · Scripts and external requests disabled'}
      {result.incomplete && (zh ? ' · 部分资源未加载' : ' · Some assets unavailable')}
    </div>
    <iframe className="project-html" title={file} sandbox="" referrerPolicy="no-referrer" srcDoc={result.html} />
  </>
}

function ImagePreview({ src, name, zh }: { src: string; name: string; zh: boolean }) {
  const [actual, setActual] = useState(false)
  const [size, setSize] = useState('')
  const [failed, setFailed] = useState(false)
  if (failed) return <p role="alert">{zh ? '无法显示图片，请下载原文件' : 'Cannot display image. Download the original file.'}</p>
  return <>
    <div className="project-preview-note">{size}</div>
    <div className="project-image-viewport">
      <button className={actual ? 'actual-size' : ''} type="button" onClick={() => setActual(!actual)}
        aria-label={actual ? (zh ? '适应窗口' : 'Fit to window') : (zh ? '查看原始尺寸' : 'View actual size')}>
        <img src={src} alt={name} onError={() => setFailed(true)} onLoad={({ currentTarget }) => {
          setSize(currentTarget.naturalWidth + ' × ' + currentTarget.naturalHeight + (zh ? ' · 点击切换原图 / 适应窗口' : ' · Click to toggle actual size / fit'))
        }} />
      </button>
    </div>
  </>
}

function FilePreview({ project, file, language, loaded, onClose }: {
  loaded?: Preview
  project: FileProject
  file: string
  language: 'zh' | 'en'
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { preview, error } = useFilePreview(project.id, file, loaded)
  const [source, setSource] = useState(false)
  const html = isHtml(file) && preview?.text !== undefined
  const markdown = isMarkdown(file) && preview?.text !== undefined
  const zh = language === 'zh'
  const name = file.split('/').at(-1) ?? file

  useEffect(() => { dialog.current?.showModal() }, [])

  return createPortal(<dialog ref={dialog} className="project-file-preview" aria-label={name}
    onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
    onClose={event => { event.stopPropagation(); onClose() }}>
    <header>
      <strong>{name}</strong>
      {(markdown || html) && <div className="document-mode" role="group" aria-label={zh ? '查看方式' : 'View mode'}>
        <button type="button" aria-pressed={!source} onClick={() => setSource(false)}>{zh ? '预览' : 'Preview'}</button>
        <button type="button" aria-pressed={source} onClick={() => setSource(true)}>{zh ? '源码' : 'Source'}</button>
      </div>}
      {preview && <a href={preview.url} download={name}>{zh ? '下载' : 'Download'}</a>}
      <button type="button" onClick={onClose}>{zh ? '关闭' : 'Close'}</button>
    </header>
    {error ? <p role="alert">{zh ? '无法读取项目文件' : 'Unable to read project file'}</p>
      : !preview ? <p role="status">{zh ? '正在读取文件…' : 'Loading file…'}</p>
      : preview.image ? <ImagePreview src={preview.image} name={name} zh={zh} />
      : html && !source ? <HtmlPreview project={project} language={language} file={file} text={preview.text!} />
      : preview.type.startsWith('video/') ? <video src={preview.url} controls />
      : preview.type === 'application/pdf' ? <iframe src={preview.url} title={name} />
      : markdown && !source ? <article className="message-markdown" tabIndex={0}>
        <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
          a: ({ href, children }) => <ProjectFileLink href={href} project={project} language={language} parent={file}>{children}</ProjectFileLink>,
          img: ({ src, alt }) => <ProjectImage src={typeof src === 'string' ? src : undefined} alt={alt} project={project} language={language} parent={file} />,
        }}>{preview.text}</ReactMarkdown>
      </article>
      : preview.text !== undefined ? <pre>{preview.text}</pre>
      : <p>{zh ? '请下载文件查看' : 'Download the file to view it'}</p>}
  </dialog>, document.body)
}
