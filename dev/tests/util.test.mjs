// The small string helpers every other review module leans on: clipping, one-line previews, fenced
// blocks, JSON parsing of tool arguments, durations. Pure functions, no host needed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blocksText, chineseOrNot, clip, fence, formatDuration, oneLine, parseJson, plain, plural } from '../../host/util.js'

// ------------------------------------------------------------------ clip

const MARKER = /\n… \[(\d+) chars omitted\] …\n/

/** Take a clipped text apart at its marker: what it kept at the head, what it kept at the tail, how many it dropped. */
function parts(clipped) {
  const match = MARKER.exec(clipped)
  assert.ok(match, `no omission marker in ${JSON.stringify(clipped)}`)
  return {
    head: clipped.slice(0, match.index),
    tail: clipped.slice(match.index + match[0].length),
    omitted: Number(match[1]),
  }
}

/** A text of `length` characters in which no two stretches of four are alike (`000 001 002 …`), so a cut in the wrong place shows. */
const distinct = (length) => Array.from({ length: Math.ceil(length / 4) }, (_, i) => `${i.toString(36).padStart(3, '0')} `).join('').slice(0, length)

test('a text that already fits is returned as it is', () => {
  assert.equal(clip('hello', 5), 'hello')
  assert.equal(clip('hello', 500), 'hello')
  assert.equal(clip('', 10), '')
  const exact = 'x'.repeat(100)
  assert.equal(clip(exact, 100), exact, 'a text of exactly the limit is not cut')
  assert.notEqual(clip(exact, 99), exact, 'one character over is')
})

test('a limit that is zero, negative or not a number leaves nothing', () => {
  assert.equal(clip('abc', 0), '')
  assert.equal(clip('abc', -1), '')
  assert.equal(clip('abc', Number.NaN), '')
})

test('a long text keeps its head and its tail, and says how much lies between them', () => {
  const text = 'A'.repeat(500) + 'B'.repeat(500)
  const clipped = clip(text, 200)
  const { head, tail, omitted } = parts(clipped)
  assert.match(head, /^A+$/, 'the head is the start of the text')
  assert.match(tail, /^B+$/, 'the tail is the end of the text')
  assert.ok(head.length > tail.length, 'the opening is kept in preference to the end')
  assert.ok(tail.length > 0)
  assert.equal(omitted, 1000 - head.length - tail.length, 'the count is of what was actually dropped')
  assert.ok(clipped.length <= 200)
})

test('the omitted count is exact and head and tail are real pieces of the text, for any length and limit', () => {
  for (const max of [40, 41, 50, 80, 200, 1000, 4000]) {
    for (const length of [max + 1, max + 2, max * 2, max * 10 + 7]) {
      const text = distinct(length)
      const clipped = clip(text, max)
      const { head, tail, omitted } = parts(clipped)
      assert.ok(text.startsWith(head), `head of ${length}/${max}`)
      assert.ok(text.endsWith(tail), `tail of ${length}/${max}`)
      assert.equal(head.length + omitted + tail.length, length, `accounting of ${length}/${max}`)
      assert.ok(clipped.length <= max, `${length}/${max} came out ${clipped.length} long`)
    }
  }
})

test('the result is never longer than the limit, even when the limit is too small for any marker', () => {
  const text = distinct(1000)
  for (let max = 1; max <= 150; max += 1) {
    const clipped = clip(text, max)
    assert.ok(clipped.length <= max, `max ${max} gave ${clipped.length} characters`)
    assert.ok(clipped.length > 0, `max ${max} gave nothing at all`)
    // either the usual head, marker and tail, or (when not even the marker fits) the start of the text, ellipsized
    if (!MARKER.test(clipped)) assert.ok(text.startsWith(clipped.replace(/…$/, '')), `max ${max}: without a marker it is the start of the text`)
  }
  assert.equal(clip('x'.repeat(100), 10).length, 10, 'a limit under the marker still gets as much of the text as fits')
})

test('clipping never cuts a surrogate pair in half', () => {
  const emoji = '😀'.repeat(400)
  const mixed = Array.from({ length: 300 }, (_, i) => (i % 3 === 0 ? '日本' : i % 3 === 1 ? '🚀' : 'ab')).join('')
  for (let max = 1; max <= 200; max += 1) {
    assert.ok(clip(emoji, max).isWellFormed(), `emoji, max ${max}`)
    assert.ok(clip(mixed, max).isWellFormed(), `mixed, max ${max}`)
  }
  // and the count still adds up when the cut moved off a pair
  const { head, tail, omitted } = parts(clip(emoji, 100))
  assert.equal(head.length + omitted + tail.length, emoji.length)
})

test('what is not a string is turned into one first', () => {
  assert.equal(clip(null, 10), '')
  assert.equal(clip(undefined, 10), '')
  assert.equal(clip(12345, 10), '12345')
  assert.equal(clip({ toString: () => 'abc' }, 10), 'abc')
})

// ------------------------------------------------------------------ oneLine

test('oneLine folds every run of whitespace into a single space and trims the ends', () => {
  assert.equal(oneLine('  a\n\tb   c \r\n d  '), 'a b c d')
  assert.equal(oneLine(''), '')
  assert.equal(oneLine('   \n  '), '')
})

test('oneLine cuts at the limit with an ellipsis that counts toward it', () => {
  assert.equal(oneLine('abcdefghij', 5), 'abcd…')
  assert.equal(oneLine('abcdefghij', 5).length, 5)
  assert.equal(oneLine('abcde', 5), 'abcde', 'a text of exactly the limit is left alone')
  assert.equal(oneLine('abcdef', 5), 'abcd…')
  assert.equal(oneLine('abc', 1), '…')
})

test('oneLine counts the limit after folding whitespace, and defaults to 160', () => {
  assert.equal(oneLine('a    b    c', 5), 'a b c', 'folded, it fits')
  const long = oneLine('word '.repeat(100))
  assert.equal(long.length, 160)
  assert.ok(long.endsWith('…'))
})

test('oneLine treats null and undefined as nothing', () => {
  assert.equal(oneLine(null), '')
  assert.equal(oneLine(undefined), '')
  assert.equal(oneLine(42), '42')
})

test('oneLine never cuts a surrogate pair in half', () => {
  const emoji = '😀'.repeat(60)
  for (let max = 2; max <= 40; max += 1) {
    const line = oneLine(emoji, max)
    assert.ok(line.isWellFormed(), `max ${max}`)
    assert.ok(line.length <= max, `max ${max} gave ${line.length}`)
    assert.ok(line.endsWith('…'))
  }
})

// ------------------------------------------------------------------ blocksText

test('blocksText joins the text blocks, one per line, and nothing else', () => {
  const content = [
    { type: 'text', text: 'first' },
    { type: 'reasoning', text: 'SECRET THOUGHT' },
    { type: 'image', source: 'x.png' },
    { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
    { type: 'text', text: 'second' },
  ]
  assert.equal(blocksText(content), 'first\nsecond')
})

test('blocksText copes with whatever is not a well-formed block list', () => {
  assert.equal(blocksText(undefined), '')
  assert.equal(blocksText(null), '')
  assert.equal(blocksText('plain string'), '')
  assert.equal(blocksText({ type: 'text', text: 'not in a list' }), '')
  assert.equal(blocksText([]), '')
  assert.equal(blocksText([null, undefined, 3, 'x', { type: 'text' }, { type: 'text', text: 42 }, { text: 'untyped' }]), '')
  assert.equal(blocksText([{ type: 'text', text: '' }, { type: 'text', text: 'kept' }]), '\nkept', 'an empty text block still holds its line')
})

// ------------------------------------------------------------------ parseJson

test('parseJson reads a JSON object out of a string', () => {
  assert.deepEqual(parseJson('{"command":"npm test","n":3,"deep":{"a":[1,2]}}'), { command: 'npm test', n: 3, deep: { a: [1, 2] } })
  assert.deepEqual(parseJson('  {"a":1}\n'), { a: 1 })
  assert.deepEqual(parseJson('{}'), {})
})

test('parseJson hands an object that is already parsed straight back', () => {
  const args = { file_path: 'a.js' }
  assert.equal(parseJson(args), args)
})

test('parseJson yields undefined for anything that is not a JSON object', () => {
  for (const raw of ['[1,2]', '[]', '"text"', '42', 'true', 'null', '0', 'false']) {
    assert.equal(parseJson(raw), undefined, `string ${raw}`)
  }
  assert.equal(parseJson([1, 2]), undefined, 'an array is no more an object when it arrives already parsed')
  assert.equal(parseJson([]), undefined)
})

test('parseJson yields undefined for garbage and for what is not text at all', () => {
  for (const raw of ['', '   ', '{', '}', '{"a":', '{"a":1,}', "{'a':1}", '{"a":1} trailing', 'undefined', 'NaN', '{a:1}', '\u0000']) {
    assert.equal(parseJson(raw), undefined, JSON.stringify(raw))
  }
  for (const raw of [undefined, null, 42, true, () => ({})]) assert.equal(parseJson(raw), undefined, String(raw))
})

// ------------------------------------------------------------------ plural

test('plural writes the count with the singular for one and the plural for everything else', () => {
  assert.equal(plural(1, 'file'), '1 file')
  assert.equal(plural(0, 'file'), '0 files')
  assert.equal(plural(2, 'file'), '2 files')
  assert.equal(plural(1, 'child', 'children'), '1 child')
  assert.equal(plural(3, 'child', 'children'), '3 children')
  assert.equal(plural(0, 'child', 'children'), '0 children')
})

// ------------------------------------------------------------------ fence

/**
 * Where a CommonMark reader would end the code block that `fenced` opens: the first later line that is
 * at least as many backticks as the opening fence, indented by at most three spaces, and nothing else.
 */
function closingLine(fenced) {
  const lines = fenced.split(/\r\n|\n|\r/)
  const opening = /^`{3,}/.exec(lines[0])
  assert.ok(opening, `not opened by a backtick fence: ${JSON.stringify(lines[0])}`)
  const closer = new RegExp(`^ {0,3}\`{${opening[0].length},}[ \\t]*$`)
  for (let i = 1; i < lines.length; i += 1) if (closer.test(lines[i])) return { index: i, count: lines.length }
  return { index: -1, count: lines.length }
}

/** The fence must not be closable by its own contents, and must hand the contents back untouched. */
function assertHolds(body, lang) {
  const fenced = lang === undefined ? fence(body) : fence(body, lang)
  const { index, count } = closingLine(fenced)
  assert.equal(index, count - 1, `a line of the text closed the fence early: ${JSON.stringify(fenced)}`)
  const open = fenced.slice(0, fenced.indexOf('\n'))
  const ticks = /^`+/.exec(open)[0]
  assert.equal(fenced.slice(open.length + 1, fenced.length - ticks.length - 1), body, 'the text comes out as it went in')
  assert.ok(fenced.endsWith(`\n${ticks}`))
}

test('fence wraps a text in three backticks and the language tag', () => {
  assert.equal(fence('hello'), '```text\nhello\n```')
  assert.equal(fence('a\nb', 'diff'), '```diff\na\nb\n```')
  assert.equal(fence('', 'json'), '```json\n\n```')
})

test('fence treats null and undefined as an empty text', () => {
  assert.equal(fence(null), '```text\n\n```')
  assert.equal(fence(undefined, 'js'), '```js\n\n```')
})

test('fence is one backtick longer than the longest run of backticks in the text', () => {
  assert.equal(fence('a ` b'), '```text\na ` b\n```', 'a run shorter than the fence changes nothing')
  assert.equal(fence('a `` b'), '```text\na `` b\n```')
  assert.equal(fence('a ``` b'), '````text\na ``` b\n````')
  assert.equal(fence('```js\ncode\n```'), '````text\n```js\ncode\n```\n````')
  assert.equal(fence('`````'), '``````text\n`````\n``````')
  assert.equal(fence('x ```` y ` z'), '`````text\nx ```` y ` z\n`````', 'the longest run counts, wherever it is')
})

test('no text can close its own fence', () => {
  const nasty = [
    '```',
    '````',
    '`````````',
    '```\nescaped\n```\nmore',
    '```text',
    '\n```\n',
    'ends with ticks ```',
    '```starts with ticks',
    '   ```',
    '    ```',
    '```   ',
    '````\n```\n````',
    '~~~\nnot ours\n~~~',
    'a\r\n```\r\nb',
    'a\r```\rb',
    '`\n``\n```\n````\n`````',
    '`',
    '``',
    '\t```',
  ]
  for (const body of nasty) assertHolds(body)
  for (const lang of ['text', 'diff', 'json', 'markdown']) assertHolds('```\nboth\n```', lang)
})

test('a thousand random texts built from backticks, tildes and line breaks cannot close their fence either', () => {
  let state = 20260115
  const random = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pieces = ['`', '``', '```', '````', '`````', '``````', '~~~', '\n', '\n', '\r\n', '\r', ' ', '   ', '\t', 'x', 'text', '```js', '\n```', '\n````\n', '[x](y)', '日本']
  for (let n = 0; n < 1000; n += 1) {
    const length = 1 + Math.floor(random() * 40)
    let body = ''
    for (let i = 0; i < length; i += 1) body += pieces[Math.floor(random() * pieces.length)]
    assertHolds(body)
  }
})

test('the language tag cannot break out of the opening line', () => {
  for (const lang of ['js`x', 'a\nb', 'ts\n```\nEVIL', 'x y', '`', '\r\n']) {
    const fenced = fence('body', lang)
    const [opening, ...rest] = fenced.split('\n')
    assert.match(opening, /^`{3,}[^\s`]*$/, `opening line for ${JSON.stringify(lang)}`)
    assert.equal(rest.at(-2), 'body')
    assert.equal(closingLine(fenced).index, fenced.split(/\r\n|\n|\r/).length - 1)
  }
  assert.equal(fence('x', 'c++'), '```c++\nx\n```', 'ordinary tags are left as they are')
})

// ------------------------------------------------------------------ chineseOrNot
//
// It picks the language a reply is written in, so it answers `undefined` for a text that does not say.

test('chineseOrNot is true for Chinese text and false for English', () => {
  assert.equal(chineseOrNot('请检查一下这次迁移的改动'), true)
  assert.equal(chineseOrNot('给 src/a.js 加一个 b 常量，并保持和 a 同步'), true)
  assert.equal(chineseOrNot('please check the migration changes'), false)
  assert.equal(chineseOrNot('Please add a b constant and keep it in sync with a'), false)
})

test('chineseOrNot does not guess from a text that says too little', () => {
  for (const text of ['', null, undefined, 'ok', 'yes', '好', '12345 !?  --- ...', '，。！？', 'src/a.js', '/review', 'abcd中', 'see 常量 here with many english words around it ok']) {
    assert.equal(chineseOrNot(text), undefined, JSON.stringify(text))
  }
})

test('chineseOrNot tolerates a good deal of English in Chinese text, up to one Han character in five letters', () => {
  assert.equal(chineseOrNot('请 review src/foo.js 的改动'), true, 'a typical mixed request')
  assert.equal(chineseOrNot('中中中中 and some words'), true, '4 of 16')
  assert.equal(chineseOrNot('中中中 and some English words'), undefined, 'a few Han characters in a sentence of English do not decide it (3 of 22)')
})

test('chineseOrNot counts only Han characters, not kana or Hangul', () => {
  assert.equal(chineseOrNot('こんにちは'), undefined)
  assert.equal(chineseOrNot('안녕하세요'), undefined)
  assert.equal(chineseOrNot('漢字漢字'), true)
  assert.equal(chineseOrNot('\u3400\u4dbf\u3400'), true, 'CJK extension A is Han too')
})

// ------------------------------------------------------------------ formatDuration

test('formatDuration shows seconds, then minutes and seconds, then hours and minutes', () => {
  assert.equal(formatDuration(0), '0s')
  assert.equal(formatDuration(42_000), '42s')
  assert.equal(formatDuration(59_000), '59s')
  assert.equal(formatDuration(60_000), '1m 00s')
  assert.equal(formatDuration(65_000), '1m 05s')
  assert.equal(formatDuration(125_000), '2m 05s')
  assert.equal(formatDuration(3_599_000), '59m 59s')
  assert.equal(formatDuration(3_600_000), '1h 00m')
  assert.equal(formatDuration(3_780_000), '1h 03m')
  assert.equal(formatDuration(36_000_000), '10h 00m')
  assert.equal(formatDuration(100 * 3_600_000 + 5 * 60_000), '100h 05m')
})

test('formatDuration rounds to the nearest second before it splits, so it never shows 60s or 60m', () => {
  assert.equal(formatDuration(499), '0s')
  assert.equal(formatDuration(500), '1s')
  assert.equal(formatDuration(999), '1s')
  assert.equal(formatDuration(59_499), '59s')
  assert.equal(formatDuration(59_500), '1m 00s')
  assert.equal(formatDuration(3_599_499), '59m 59s')
  assert.equal(formatDuration(3_599_500), '1h 00m')
})

test('formatDuration shows a negative, missing or non-numeric duration as 0s, never as NaN', () => {
  assert.equal(formatDuration(-5), '0s')
  assert.equal(formatDuration(-3_600_000), '0s')
  for (const bad of [Number.NaN, undefined, null, 'soon', {}]) {
    const text = formatDuration(bad)
    assert.equal(text, '0s', `for ${String(bad)}`)
  }
  assert.doesNotMatch(formatDuration(Number.POSITIVE_INFINITY), /NaN|Infinity/)
})

test('formatDuration accepts a number written as a string', () => {
  assert.equal(formatDuration('65000'), '1m 05s')
})

// ------------------------------------------------------------------ plain

test('plain reads a live setting (something with .get()) or takes a plain value as it is', () => {
  assert.equal(plain('x'), 'x')
  assert.equal(plain(0), 0)
  assert.equal(plain(undefined), undefined)
  assert.equal(plain(null), null)
  assert.deepEqual(plain(['a']), ['a'])
  let value = 'first'
  const live = { get: () => value }
  assert.equal(plain(live), 'first')
  value = 'second'
  assert.equal(plain(live), 'second', 'read again each time, so a change applies at once')
  assert.deepEqual(plain({ get: 'not a function' }), { get: 'not a function' })
})
