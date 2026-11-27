// What ships with the bundle besides the code: the locale files the Plugins page reads, the documents they point to, and
// the package manifest that has to name all of it. A locale file that no longer parses silently drops the plugin's title
// and description from the page, so that is worth a test of its own.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { DEFAULT_STEPS, MAX_STEPS, MIN_STEPS } from '../../host/budget.js'
import { DEFAULT_STALL_MINUTES, MAX_STALL_MINUTES, MIN_STALL_MINUTES } from '../../host/watchdog.js'

const path = (file) => new URL(`../../${file}`, import.meta.url)
const json = (file) => JSON.parse(readFileSync(path(file), 'utf8'))
const PACKAGE = json('package.json')

test('both locale files parse, carry the same keys, and point to a document that ships', () => {
  const en = json('locale/en.json')
  const zh = json('locale/zh.json')
  const keys = (value, prefix = '') => Object.entries(value).flatMap(([key, child]) => (typeof child === 'object' ? keys(child, `${prefix}${key}.`) : [`${prefix}${key}`]))
  assert.deepEqual(keys(zh).sort(), keys(en).sort())
  for (const locale of [en, zh]) {
    for (const key of ['title', 'description', 'detail']) assert.equal(typeof locale.meta[key], 'string', key)
    assert.ok(locale.meta.title.trim() !== '' && locale.meta.description.trim() !== '')
    assert.ok(existsSync(path(locale.meta.detail)), `${locale.meta.detail} exists`)
    assert.ok(PACKAGE.files.some((entry) => entry === locale.meta.detail.split('/')[0]), `${locale.meta.detail} is in the package files`)
  }
  assert.notEqual(en.meta.detail, zh.meta.detail, 'each language has its own document')
})

test('the page description is short enough to sit above a settings form, and says what the settings are', () => {
  const en = json('locale/en.json').meta.description
  const zh = json('locale/zh.json').meta.description
  assert.ok(en.length <= 1000, `English description is ${en.length} characters`)
  assert.ok(zh.length <= 450, `Chinese description is ${zh.length} characters`)
  assert.match(en, /\/review stop/)
  assert.match(zh, /\/review stop/)
  assert.match(en, /no time limit/)
  assert.match(zh, /没有时间限制/)
  assert.match(en, /model, reasoning effort and budget/)
  assert.match(zh, /审查模型、推理强度和步数上限/)
  assert.match(en, /no sign of life for ten minutes/, 'what stops a reviewer is said')
  assert.match(zh, /连续十分钟（默认）毫无动静/)
  assert.equal(DEFAULT_STALL_MINUTES, 10, 'the descriptions say ten')
  assert.match(en, /sends the evidence, the diff included, to the reviewer's model/, 'the cost to the user\'s data is stated')
  assert.match(zh, /把证据（含 diff）发给审查员所用的模型/)
  assert.match(en, /limits files, not the network/, 'what the sandbox does not cover is stated')
  assert.match(zh, /沙箱只管文件，不管网络/)
})

test('the documents describe the settings that exist, and none that were removed', () => {
  for (const file of ['docs/DETAIL.md', 'docs/DETAIL.zh.md']) {
    const text = readFileSync(path(file), 'utf8')
    for (const word of ['maxTurns', 'requireSandbox', 'extraTools', 'extraInstructions']) assert.ok(text.includes(word), `${file} names ${word}`)
    assert.ok(!text.includes('timeoutMinutes'), `${file} no longer mentions the removed time limit setting`)
    assert.ok(text.includes(String(MIN_STEPS)) && text.includes(String(MAX_STEPS)), `${file} gives the step range`)
    const zh = file.endsWith('.zh.md')
    assert.ok(text.includes(zh ? `默认 ${DEFAULT_STEPS}，` : `${DEFAULT_STEPS} by default`), `${file} gives the default number of steps`)
    assert.ok(text.includes(zh ? `${MIN_STALL_MINUTES} 到 ${MAX_STALL_MINUTES}` : `${MIN_STALL_MINUTES} to ${MAX_STALL_MINUTES}`), `${file} gives the range of the silence limit`)
    assert.ok(text.includes(zh ? `默认 ${DEFAULT_STALL_MINUTES} 分钟` : `${DEFAULT_STALL_MINUTES} minutes by default`), `${file} gives its default`)
  }
})

test('the package exports what it ships: the client page, the locale files, the icon, and declares the client for the web app', () => {
  assert.equal(PACKAGE.type, 'module')
  for (const entry of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg']) {
    assert.ok(PACKAGE.files.includes(entry), `${entry} is in the package files`)
    assert.ok(existsSync(path(entry)), `${entry} exists`)
  }
  assert.ok(PACKAGE.files.includes('locale/*.json'))
  for (const key of ['.', './client', './locale/*.json', './icon']) assert.ok(key in PACKAGE.exports, key)
})
