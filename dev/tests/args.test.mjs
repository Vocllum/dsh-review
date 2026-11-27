// What the user types after `/review`: a lone `stop` cancels, a lone `help` explains, anything else is what to look at.
// There are no flags: every dash, quote and slash in the text is the user's own word.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_FOCUS, parseArgs, usage } from '../../host/args.js'

const run = (focus = '') => ({ action: 'run', focus })

test('nothing after the command reviews the recent work', () => {
  for (const raw of ['', ' ', '   \t ', '\n', undefined, null]) assert.deepEqual(parseArgs(raw), run(), JSON.stringify(raw))
})

test('words after the command are what to look at, whitespace tidied', () => {
  assert.deepEqual(parseArgs('check the migration'), run('check the migration'))
  assert.deepEqual(parseArgs('  check   the\tmigration \n'), run('check the migration'))
  assert.deepEqual(parseArgs('重点看有没有漏掉错误处理'), run('重点看有没有漏掉错误处理'))
  assert.deepEqual(parseArgs('看看 src/parse.js 的边界情况，别的不用管'), run('看看 src/parse.js 的边界情况，别的不用管'))
})

test('stop, cancel and their Chinese words, alone, cancel the running review', () => {
  for (const raw of ['stop', 'STOP', 'Stop', ' stop ', 'cancel', 'Cancel', '停止', '取消', '终止']) {
    assert.deepEqual(parseArgs(raw), { action: 'stop', focus: '' }, raw)
  }
})

test('a closing full stop, question mark or exclamation mark does not hide the word', () => {
  for (const raw of ['stop.', 'stop!', 'cancel.', 'Stop!!', 'stop。', '取消！', '停止。', 'stop ?']) {
    assert.deepEqual(parseArgs(raw), { action: 'stop', focus: '' }, raw)
  }
})

test('help, status and their Chinese words, alone, explain the command and start nothing', () => {
  for (const raw of ['help', 'Help', 'HELP?', 'help.', 'status', 'Status?', '帮助', '状态', '?', '？', '??']) {
    assert.deepEqual(parseArgs(raw), { action: 'help', focus: '' }, raw)
  }
})

test('a stop or help word inside a longer sentence is the user\'s own focus', () => {
  for (const raw of ['stop the bleeding in the retry loop', 'cancel handling', 'look at help text', 'status codes of the API', '停止条件有没有写对', '帮助函数']) {
    assert.deepEqual(parseArgs(raw), run(raw), raw)
  }
})

test('nothing with a dash in it is a flag any more', () => {
  for (const raw of ['--deep', '--fix', '--turns 5', '-n 3', '--model acme/x', '--effort high', '-d', 'check the --force path', '--', '— deep']) {
    assert.deepEqual(parseArgs(raw), run(raw), raw)
  }
})

test('a pasted wall of text is cut to what a focus can reasonably be', () => {
  const long = parseArgs('x'.repeat(MAX_FOCUS * 3))
  assert.equal(long.action, 'run')
  assert.equal(long.focus.length, MAX_FOCUS)
  assert.equal(parseArgs('y'.repeat(MAX_FOCUS)).focus.length, MAX_FOCUS)
  assert.equal(MAX_FOCUS, 1000)
})

test('whatever is typed, the answer has an action and a string focus and never throws', () => {
  for (const raw of [undefined, null, 0, 42, true, {}, [], ['stop'], '\u0000', '\u202e stop', '\n\n--\n\n', 'stop\nstop', '`stop`', '"stop"']) {
    const result = parseArgs(raw)
    assert.ok(['run', 'stop', 'help'].includes(result.action), String(raw))
    assert.equal(typeof result.focus, 'string')
    assert.deepEqual(Object.keys(result).sort(), ['action', 'focus'])
  }
  assert.deepEqual(parseArgs(['stop']), { action: 'stop', focus: '' }, 'a one-item list reads as its text')
})

test('the usage is short, says how to look at something and how to cancel, in either language', () => {
  const en = usage(false)
  const zh = usage(true)
  assert.match(en, /^\/review \[focus\]/)
  assert.match(en, /\/review stop/)
  assert.match(zh, /^\/review \[重点\]/)
  assert.match(zh, /\/review stop/)
  assert.match(zh, /子智能体/)
  assert.ok(en.split('\n').length <= 4 && zh.split('\n').length <= 4, 'a help text, not a manual')
  for (const flag of ['--deep', '--fix', '--turns', '--model', '--effort']) {
    assert.ok(!en.includes(flag) && !zh.includes(flag), `${flag} is gone`)
  }
  assert.equal(usage(), en, 'English is the default')
})
