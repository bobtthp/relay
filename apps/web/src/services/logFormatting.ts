import type { CSSProperties } from 'react'

// Decode only graphic rendition. Never interpret terminal links, titles or HTML.
const controls = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|(?:\x1b\[|\x9b)([0-9;]*)([ -/]*[A-Za-z~])|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g
const palette = [
  '#414958', '#ff8d93', '#87dbab', '#eec478', '#89afff', '#c7a1ff', '#74d5de', '#ced6e7',
  '#8793aa', '#ffacac', '#a6edc1', '#ffdc9b', '#a6c6ff', '#debeff', '#95edf4', '#f3f6ff',
]

function indexedColor(n: number) {
  if (n < 16) return palette[n]
  if (n > 255) return
  if (n >= 232) {
    const gray = 8 + 10 * (n - 232)
    return 'rgb(' + [gray, gray, gray].join(',') + ')'
  }
  const cube = [0, 95, 135, 175, 215, 255]
  return 'rgb(' + [36, 6, 1].map(step => cube[Math.floor((n - 16) / step) % 6]).join(',') + ')'
}

function rendition(current: CSSProperties, params: string) {
  let style = { ...current }
  const codes = params.split(';').map(Number)
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]
    if (code === 0) style = {}
    else if (code === 1) style.fontWeight = 700
    else if (code === 2) style.opacity = 0.7
    else if (code === 3) style.fontStyle = 'italic'
    else if (code === 4) style.textDecoration = 'underline'
    else if (code === 22) { delete style.fontWeight; delete style.opacity }
    else if (code === 23) delete style.fontStyle
    else if (code === 24) delete style.textDecoration
    else if (code === 39) delete style.color
    else if (code === 49) delete style.backgroundColor
    else if (code === 38 || code === 48) {
      const target = code === 38 ? 'color' : 'backgroundColor'
      const mode = codes[++i]
      if (mode === 5) style[target] = indexedColor(codes[++i])
      if (mode === 2) {
        const rgb = codes.slice(i + 1, i + 4)
        if (rgb.length === 3 && rgb.every(value => value <= 255)) style[target] = 'rgb(' + rgb.join(',') + ')'
        i += 3
      }
    } else if (code >= 30 && code <= 37) style.color = palette[code - 30]
    else if (code >= 40 && code <= 47) style.backgroundColor = palette[code - 40]
    else if (code >= 90 && code <= 97) style.color = palette[code - 90 + 8]
    else if (code >= 100 && code <= 107) style.backgroundColor = palette[code - 100 + 8]
  }
  return style
}

export const plainLog = (text: string) => text.replace(controls, '').replace(/\r\n?/g, '\n')

export function styledLog(text: string) {
  const spans: { text: string; style: CSSProperties }[] = []
  const normalized = text.replace(/\r\n?/g, '\n')
  let style: CSSProperties = {}
  let start = 0
  for (const match of normalized.matchAll(controls)) {
    if (start < match.index) spans.push({ text: normalized.slice(start, match.index), style })
    if (match[2] === 'm') style = rendition(style, match[1])
    start = match.index + match[0].length
  }
  if (start < normalized.length) spans.push({ text: normalized.slice(start), style })
  return spans
}

export function logParts(text: string) {
  const header = text.match(/^(Running|Finished) command: ([\s\S]*?)(?: \(exit (-?\d+)\))?(?:\r?\n\r?\n|$)/)
  return header
    ? { command: header[2], exit: header[3], running: header[1] === 'Running', output: text.slice(header[0].length) }
    : { output: text }
}
