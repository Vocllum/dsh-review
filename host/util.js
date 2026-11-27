// Small, dependency-free helpers shared by the review modules.

/** `text.slice(0, end)`, one unit shorter when the cut would leave half of a surrogate pair (an emoji) at the end. */
function headOf(text, end) {
  const last = text.charCodeAt(end - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end)
}

/** The last `count` units of `text`, one fewer when the cut would start on the second half of a surrogate pair. */
function tailOf(text, count) {
  if (!(count > 0)) return ''
  const start = text.length - count
  const first = text.charCodeAt(start)
  return text.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start)
}

/**
 * Cut a long text down to `max` characters, keeping its head and its tail (the
 * two places that usually matter: what a message opens with and how it ends).
 * The middle is replaced by a marker that says how much was dropped. When `max`
 * is too small even for the marker, the start of the text is kept instead.
 */
export function clip(value, max) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  if (!(max > 0)) return ''
  if (text.length <= max) return text
  const limit = Math.floor(max)
  if (limit < 1) return ''
  const marker = (omitted) => `\n… [${omitted} chars omitted] …\n`
  const room = Math.max(0, limit - 36)
  const wantHead = Math.ceil(room * 0.65)
  const head = headOf(text, wantHead)
  const tail = tailOf(text, room - wantHead)
  const clipped = head + marker(text.length - head.length - tail.length) + tail
  return clipped.length <= limit ? clipped : `${headOf(text, limit - 1)}…`
}

/** Collapse whitespace and cut to one short line. */
export function oneLine(value, max = 160) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${headOf(text, Math.max(0, max - 1))}…` : text
}

/** The visible text of a content-block list, one block per line. */
export function blocksText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** Parse a tool-call argument string; anything that is not a JSON object yields `undefined`. */
export function parseJson(raw) {
  if (raw && typeof raw === 'object') return Array.isArray(raw) ? undefined : raw
  if (typeof raw !== 'string') return undefined
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

export const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`

/**
 * Wrap text in a Markdown code fence that cannot be closed by the text itself:
 * the fence is one backtick longer than the longest backtick run inside. The
 * language tag is cut down to one word with no backtick, so it cannot end the
 * opening line either.
 */
export function fence(text, lang = 'text') {
  const body = String(text ?? '')
  let longest = 2
  for (const run of body.match(/`+/g) ?? []) longest = Math.max(longest, run.length)
  const ticks = '`'.repeat(longest + 1)
  return `${ticks}${String(lang ?? '').replace(/[\s`]+/g, '')}\n${body}\n${ticks}`
}

/**
 * Which language a text is in, as far as picking the language of a reply needs: `true` for Chinese, `false` for a text that
 * is plainly something else, `undefined` when it says too little to tell ("ok", a bare path, a mix).
 */
export function chineseOrNot(text) {
  const value = String(text ?? '')
  const han = (value.match(/[\u3400-\u9fff]/g) ?? []).length
  const letters = (value.match(/[A-Za-z\u3400-\u9fff]/g) ?? []).length
  if (han >= 2 && han / letters >= 0.2) return true
  if (letters - han >= 8 && han / letters < 0.05) return false
  return undefined
}

/** `1m 05s`, `42s`, `1h 03m`. */
export function formatDuration(ms) {
  const seconds = Math.round(Number(ms) / 1000)
  const total = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`
  return `${s}s`
}

/** A configuration value that may be live (a `Volatile`, read with `.get()`) or plain: its value either way. */
export const plain = (field) => (field !== null && typeof field === 'object' && typeof field.get === 'function' ? field.get() : field)
