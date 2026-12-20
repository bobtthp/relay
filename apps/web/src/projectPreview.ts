import { authenticatedFetch } from './services/auth'

export type FileProject = { id: string; path: string }

export function projectFilePath(href: string, root: string, parent = '') {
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

export const isHtml = (file: string) => /\.html?$/i.test(file)
export const isImage = (file: string) => /\.(png|apng|jpe?g|gif|webp|avif|bmp|ico|svg)$/i.test(file)

export async function readProjectFile(projectId: string, file: string, signal: AbortSignal, maxBytes = Infinity) {
  const query = new URLSearchParams({ path: file })
  const response = await authenticatedFetch('/api/projects/' + encodeURIComponent(projectId) + '/file-content?' + query, { signal })
  if (!response.ok || Number(response.headers.get('Content-Length')) > maxBytes) {
    await response.body?.cancel()
    throw new Error('Unable to read project file')
  }
  const blob = await response.blob()
  if (blob.size > maxBytes) throw new Error('File exceeds preview budget')
  return blob
}

// SVG is shown only as an image. Do not create a same-origin SVG document URL.
export function imageData(file: string, blob: Blob) {
  const image = /\.svg$/i.test(file) ? blob.slice(0, blob.size, 'image/svg+xml') : blob
  if (!image.type.startsWith('image/')) throw new Error('Invalid image type')
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(image)
  })
}

// Parse off-screen without a browsing context. Only Relay fetches assets, through
// the authenticated project endpoint. The resulting iframe has an opaque origin.
export async function staticHtml(project: FileProject, file: string, text: string, signal: AbortSignal) {
  const doc = document.implementation.createHTMLDocument()
  doc.documentElement.innerHTML = text
  doc.querySelectorAll('script,base,meta,iframe,object,embed,template,source,animate,set,animateTransform,animateMotion').forEach(node => node.remove())
  const policy = doc.createElement('meta')
  policy.httpEquiv = 'Content-Security-Policy'
  policy.content = "default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:; base-uri 'none'; form-action 'none'"
  doc.head.prepend(policy)

  let remaining = 16 * 1024 * 1024
  let slots = 40
  let incomplete = false
  async function asset(raw: string, parent: string, css = false): Promise<string | undefined> {
    if (!css && /^data:image\//i.test(raw)) return raw
    const path = projectFilePath(raw, project.path, parent)
    if (!path || !(css ? /\.css$/i.test(path) : isImage(path)) || slots-- <= 0) {
      incomplete = true
      return
    }
    try {
      const blob = await readProjectFile(project.id, path, signal, remaining)
      remaining -= blob.size
      if (!css) return await imageData(path, blob)
      const styles = await withImages(await blob.text(), path)
      return 'data:text/css;charset=utf-8,' + encodeURIComponent(styles)
    } catch {
      signal.throwIfAborted()
      incomplete = true
    }
  }

  async function withImages(styles: string, parent: string) {
    const parts: string[] = []
    let start = 0
    for (const match of styles.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")]*))\s*\)/gi)) {
      const raw = (match[1] ?? match[2] ?? match[3]).trim()
      if (raw.startsWith('#') || /^data:/i.test(raw)) continue
      const url = await asset(raw, parent)
      parts.push(styles.slice(start, match.index), url ? 'url("' + url + '")' : 'none')
      start = match.index + match[0].length
    }
    return parts.join('') + styles.slice(start)
  }

  for (const node of doc.querySelectorAll('*')) {
    const tag = node.localName
    const href = node.getAttribute('href') ?? node.getAttribute('xlink:href')
    const src = node.getAttribute('src')
    for (const { name } of Array.from(node.attributes)) {
      if (/^(on.*|src|srcset|ping|action|formaction|target|autofocus|href|xlink:href)$/i.test(name)) node.removeAttribute(name)
    }
    if (tag === 'link') {
      const url = href && node.getAttribute('rel')?.toLowerCase() === 'stylesheet' && await asset(href, file, true)
      if (!url) { node.remove(); continue }
      node.setAttribute('href', url)
    } else if (tag === 'img' && src) {
      const url = await asset(src, file)
      if (url) node.setAttribute('src', url)
    } else if (href?.startsWith('#')) node.setAttribute('href', href)
    if (tag === 'style') node.textContent = await withImages(node.textContent ?? '', file)
    if (node.hasAttribute('style')) node.setAttribute('style', await withImages(node.getAttribute('style')!, file))
  }
  return { html: '<!doctype html>' + doc.documentElement.outerHTML, incomplete }
}
