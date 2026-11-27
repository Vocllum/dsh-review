// The browser half (client.js) without a browser: the file is run the way the browser runs it (a global loader is handed
// the factory), React is replaced by a stub that builds a plain tree and keeps no state of its own, and the host's page
// contract is played by fakes. What is checked is what the page decides: what it offers, what it writes, and that it stays
// in step with the rest of the bundle; and what the slash-menu row does to the rows it is handed. That it renders and saves
// inside the real Plugins page, and that the row shows in the real slash menu, was checked by hand, in a throwaway
// `dsh web` (see docs/DETAIL.md, Settings and The slash menu).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DEFAULT_STEPS, MAX_STEPS, MIN_STEPS } from '../../host/budget.js'
import { DEFAULT_STALL_MINUTES, MAX_STALL_MINUTES, MIN_STALL_MINUTES } from '../../host/watchdog.js'

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const SOURCE = read('client.js')
const PACKAGE = JSON.parse(read('package.json'))

/** The page's `useState` calls, in the order client.js makes them. */
const STATE = { catalog: 0, draft: 1, invalid: 2, note: 3, pending: 4, stallDraft: 5, stallInvalid: 6 }

/** Let every promise the page started run to the end. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

/** Walk a tree of `{ type, props, children }` and `null`s, depth first. */
function* nodes(tree) {
  if (Array.isArray(tree)) { for (const child of tree) yield* nodes(child); return }
  if (tree === null || typeof tree !== 'object') return
  yield tree
  yield* nodes(tree.children)
}
const find = (tree, test) => [...nodes(tree)].find(test)
const byId = (tree, suffix) => find(tree, (node) => typeof node.props?.id === 'string' && node.props.id.endsWith(suffix))
const textOf = (tree) => [...nodes(tree)].flatMap((node) => node.children.filter((child) => typeof child === 'string')).join(' ')
const optionsOf = (select) => [...nodes(select)].filter((node) => node.type === 'option').map((node) => ({ value: node.props.value, label: node.children.join('') }))
const groupsOf = (select) => [...nodes(select)].filter((node) => node.type === 'optgroup').map((node) => node.props.label)

const PRIMITIVES = '@deepseek-ai/dsh-client-ui-primitives'
/** Stands for the host's `rankByName`: the items whose name or title contains the text, those that start with it first, otherwise in the order given. */
function rankByName(items, raw) {
  const query = raw.toLowerCase()
  if (query === '') return items
  const keys = (item) => (item.label === undefined ? [item.name] : [item.name, item.label]).map((key) => key.toLowerCase())
  return items
    .map((item, index) => ({ item, index, keys: keys(item) }))
    .filter((entry) => entry.keys.some((key) => key.includes(query)))
    .sort((a, b) => Number(b.keys.some((key) => key.startsWith(query))) - Number(a.keys.some((key) => key.startsWith(query))) || a.index - b.index)
    .map((entry) => entry.item)
}
const HOST_PRIMITIVES = () => ({ rankByName })

/**
 * Load client.js the way the browser does. `render(props, preset)` draws the page for `props` with some of its state
 * preset (by name, see STATE); `mount()` runs the effects the last render asked for and returns their cleanups; `sets`
 * records every state setter call the page made since the last render.
 *
 * The host's services are played as Cordis plays them: `ctx.inject(deps, callback)` runs the callback once every service
 * in `deps` has been `provide`d and disposes what it registered when one is `withdraw`n. `setLanguage` changes what
 * `ctx.locale.bind` translates into; `asked` lists the modules the factory asked the host for, and `warnings` what the
 * client wrote to its console. `primitives` is what the host's UI primitives module is, or an Error it throws.
 */
function loadClient(options = {}) {
  const { modelCatalog, language = 'zh', injectFails = false } = options
  // Taken literally, so that `undefined` and `null` can stand for a module that returns nothing.
  const primitives = 'primitives' in options ? options.primitives : HOST_PRIMITIVES()
  let module
  const preset = {}
  const effects = []
  const sets = []
  let calls = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: (initial) => {
      const index = calls
      calls += 1
      return [index in preset ? preset[index] : initial, (value) => { sets.push({ index, value }) }]
    },
    useEffect: (effect) => { effects.push(effect) },
    useId: () => 'id',
    useRef: (current) => ({ current }),
  }
  const warnings = []
  const asked = []
  new Function('window', 'console', SOURCE)({ __ModuleLoader__: { load: (loaded) => { module = loaded } } }, { warn: (...parts) => { warnings.push(parts.join(' ')) } })
  const instance = module.factory((name) => {
    asked.push(name)
    if (name === 'react') return react
    if (name === PRIMITIVES) { if (primitives instanceof Error) throw primitives; return primitives }
    throw new Error(`no module ${name}`)
  })

  const registered = []
  const dictionaries = []
  const injected = []
  const services = {}
  const injections = []
  let spoken = language
  const sync = () => {
    for (const entry of injections) {
      const ready = entry.deps.every((name) => services[name] !== undefined)
      if (ready && entry.scope === undefined) {
        const disposers = []
        entry.scope = {
          get: (name) => services[name],
          effect: (setup) => { disposers.push(setup()) },
          dispose: () => { for (const dispose of disposers.splice(0).reverse()) if (typeof dispose === 'function') dispose() },
        }
        entry.callback(entry.scope)
      } else if (!ready && entry.scope !== undefined) {
        entry.scope.dispose()
        entry.scope = undefined
      }
    }
  }
  const ctx = {
    effect: (setup) => { setup() },
    locale: {
      register: (ns, dictionary) => { dictionaries.push({ ns, dictionary }); return () => {} },
      bind: (ns) => (key) => {
        const text = dictionaries.find((entry) => entry.ns === ns)?.dictionary[spoken]?.[key]
        if (text === undefined) throw new Error(`no ${spoken} text for ${ns}.${key}`)
        return text
      },
    },
    slots: {
      inject: (name, make) => { injected.push({ name, make }) },
      register: (options, component) => { registered.push({ options, component }); return { dispose() {} } },
    },
    remote: { session: { modelCatalog: modelCatalog ?? (async () => ({ ok: true, value: { groups: [], failures: [] } })) } },
    inject: (deps, callback) => {
      if (injectFails) throw new Error('inject is broken')
      injections.push({ deps, callback })
      sync()
    },
  }
  instance.apply(ctx)
  for (const entry of injected) entry.make()
  return {
    instance, registered, dictionaries, injected, sets, warnings, asked,
    provide(name, service) { services[name] = service; sync() },
    withdraw(name) { delete services[name]; sync() },
    setLanguage(value) { spoken = value },
    render(props, named = {}) {
      calls = 0
      effects.length = 0
      sets.length = 0
      for (const key of Object.keys(preset)) delete preset[key]
      for (const [name, value] of Object.entries(named)) preset[STATE[name]] = value
      const outer = registered[0].component(props)
      return typeof outer?.type === 'function' ? outer.type(outer.props) : outer
    },
    mount: () => effects.map((effect) => effect()),
  }
}

const GROUPS = [
  { id: 'fake', name: 'Fake', models: [
    { id: 'fake-1', name: 'Fake' },
    { id: 'fake-2', name: 'Fake Think', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } },
  ] },
  { id: 'gateway', name: 'Gateway', models: [{ id: 'pool/claude-sonnet-5', name: 'Claude Sonnet 5', reasoning: { efforts: [{ id: 'max', name: 'Max' }] } }] },
]
const READY = { status: 'ready', groups: GROUPS, partial: false }

/** A form as the Plugins page hands it over; `calls` records what was asked of `mutate`. */
function makeForm(value = {}, over = {}) {
  const calls = []
  const form = {
    state: { status: 'ready', value: { model: '', reasoningEffort: '', maxSteps: 60, ...value }, base: {}, user: {}, revision: 7, writable: true, ...over },
    mutate: async (ops, revision) => { calls.push({ ops, revision }); return true },
  }
  return { form, calls }
}
const t = (key, params) => `${key}${params ? JSON.stringify(params) : ''}`
const page = (client, form, named = { catalog: READY }) => client.render({ view: 'page', t, form }, named)
const setOp = (field, value) => ({ op: 'set', path: [field], value })

// ------------------------------------------------------------------ how it is registered

test('the page registers as the plugin\'s own configuration page, under the key the Plugins page derives from the package and the row', () => {
  const { registered, injected, instance } = loadClient()
  assert.equal(injected.length, 1)
  assert.equal(injected[0].name, 'plugins.row.config')
  assert.equal(registered.length, 1)
  const patchRow = /^\s*- id: (\S+)/m.exec(read('cordis.patch.yml'))?.[1]
  assert.ok(patchRow, 'the patch names the row')
  assert.equal(registered[0].options.key, `${PACKAGE.name}#${patchRow}`, 'the page reaches the row only by this key')
  assert.equal(registered[0].options.name, 'plugins.row.config')
  assert.equal(registered[0].options.locale, 'vocllum-review')
  assert.deepEqual(instance.inject, ['slots', 'locale', 'remote', 'remote.session'])
})

test('the module is registered under the package name, and the package ships and declares it as a web client', () => {
  assert.match(SOURCE, new RegExp(`id: '${PACKAGE.name.replace('/', '\\/')}'`))
  assert.equal(PACKAGE.exports['./client'], './client.js')
  assert.ok(PACKAGE.files.includes('client.js'))
  assert.equal(PACKAGE.dsh.client.platform, 'web')
  assert.equal(PACKAGE.dsh.client.immediately, true)
  for (const service of ['@deepseek-ai/dsh-api-remotes', '@deepseek-ai/dsh-client-locale', '@deepseek-ai/dsh-client-ui-plugin-manager']) {
    assert.ok(PACKAGE.dsh.client.inject.includes(service), `the page needs ${service} before it runs`)
  }
})

test('the page speaks English and Chinese with the same keys and placeholders, and its limits are the budget\'s own', () => {
  const { dictionaries } = loadClient()
  assert.equal(dictionaries.length, 1)
  assert.equal(dictionaries[0].ns, 'vocllum-review')
  const { en, zh } = dictionaries[0].dictionary
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
  for (const key of Object.keys(en)) {
    assert.ok(en[key].trim() !== '' && zh[key].trim() !== '', key)
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), `placeholders of ${key}`)
  }
  assert.match(zh.stepsHint, /没有时间限制/)
  assert.match(en.stepsHint, /no time limit/)
  assert.equal(Number(/const MIN_STEPS = (\d+)/.exec(SOURCE)[1]), MIN_STEPS)
  assert.equal(Number(/const MAX_STEPS = (\d+)/.exec(SOURCE)[1]), MAX_STEPS)
  assert.equal(Number(/const DEFAULT_STEPS = (\d+)/.exec(SOURCE)[1]), DEFAULT_STEPS)
  assert.equal(Number(/const MIN_STALL = (\d+)/.exec(SOURCE)[1]), MIN_STALL_MINUTES)
  assert.equal(Number(/const MAX_STALL = (\d+)/.exec(SOURCE)[1]), MAX_STALL_MINUTES)
  assert.equal(Number(/const DEFAULT_STALL = (\d+)/.exec(SOURCE)[1]), DEFAULT_STALL_MINUTES)
  assert.match(zh.stallHint, /不是时间限制/)
  assert.match(en.stallHint, /not a time limit/)
})

test('the four fields it writes are the ones the plugin reads live, so a change needs no restart', () => {
  const index = read('index.js')
  for (const [constant, field] of [['MODEL', 'model'], ['EFFORT', 'reasoningEffort'], ['STEPS', 'maxSteps'], ['STALL', 'stallMinutes']]) {
    assert.match(SOURCE, new RegExp(`const ${constant} = '${field}'`), field)
    assert.match(index, new RegExp(`${field}: z\\.[^\\n]*\\.volatile\\(\\)`), `${field} is volatile in index.js`)
  }
})

// ------------------------------------------------------------------ what it shows

test('as a summary the page is one line, and without the host\'s translator it falls back to English', () => {
  const client = loadClient()
  const summary = client.registered[0].component({ view: 'summary', t })
  assert.equal(summary.type, 'span')
  assert.equal(textOf(summary), 'summary')
  assert.equal(textOf(client.registered[0].component({ view: 'summary' })), 'Which model reviews, how hard it thinks, how many steps it gets, and when a silent reviewer is stopped.')
})

test('while the form is loading or not served the page says so and offers nothing to edit', () => {
  const client = loadClient()
  for (const [state, key] of [[{ status: 'loading', value: undefined }, 'loading'], [{ status: 'unavailable', value: undefined }, 'unavailable'], [{ status: 'ready', value: undefined }, 'unavailable']]) {
    const tree = page(client, { state: { writable: true, revision: 1, ...state }, mutate: async () => true })
    assert.equal(textOf(tree), key)
    assert.equal(find(tree, (node) => node.type === 'select' || node.type === 'input'), undefined)
  }
  assert.equal(textOf(page(client, undefined)), 'loading')
})

test('the model menu starts with "same as the conversation", then every model grouped by provider, and the stored one is selected', () => {
  const tree = page(loadClient(), makeForm({ model: 'fake/fake-2' }).form)
  const select = byId(tree, '-model')
  assert.equal(select.props.value, 'fake/fake-2')
  assert.deepEqual(optionsOf(select), [
    { value: '', label: 'sameModel' },
    { value: 'fake/fake-1', label: 'Fake' },
    { value: 'fake/fake-2', label: 'Fake Think' },
    { value: 'gateway/pool/claude-sonnet-5', label: 'Claude Sonnet 5' },
  ])
  assert.deepEqual(groupsOf(select), ['Fake', 'Gateway'])
  assert.ok(textOf(tree).includes('modelHint'), 'a chosen model says it is used whatever the conversation uses')
})

test('with the conversation\'s own model there is no effort menu, and the page says how to get one', () => {
  const tree = page(loadClient(), makeForm({ model: '' }).form)
  assert.equal(byId(tree, '-effort'), undefined)
  assert.ok(textOf(tree).includes('sameHint'))
  assert.equal(byId(tree, '-model').props.value, '')
})

test('a model that offers efforts brings an effort menu with the model\'s default named, and one that does not brings none', () => {
  const client = loadClient()
  const effort = byId(page(client, makeForm({ model: 'fake/fake-2', reasoningEffort: 'low' }).form), '-effort')
  assert.equal(effort.props.value, 'low')
  assert.deepEqual(optionsOf(effort), [
    { value: '', label: 'effortDefaultNamed{"effort":"High"}' },
    { value: 'low', label: 'Low' },
    { value: 'high', label: 'High' },
  ])
  assert.equal(byId(page(client, makeForm({ model: 'fake/fake-1' }).form), '-effort'), undefined, 'a model without efforts has nothing to choose')
  assert.deepEqual(optionsOf(byId(page(client, makeForm({ model: 'gateway/pool/claude-sonnet-5' }).form), '-effort')).map((option) => option.label), ['effortDefault', 'Max'])
  assert.deepEqual(optionsOf(byId(page(client, makeForm({ model: 'fake/fake-2', reasoningEffort: 'ultra' }).form), '-effort')).at(-1), { value: 'ultra', label: 'ultra' }, 'an effort set by hand stays in the menu')
})

test('an effort that is still set but that nothing offers (by hand, or for a model without efforts) stays visible and can be cleared', () => {
  const client = loadClient()
  for (const stale of [{ model: '', reasoningEffort: 'low' }, { model: 'fake/fake-1', reasoningEffort: 'low' }, { model: 'old/retired-model', reasoningEffort: 'low' }]) {
    const effort = byId(page(client, makeForm(stale).form), '-effort')
    assert.deepEqual(optionsOf(effort), [{ value: '', label: 'effortDefault' }, { value: 'low', label: 'low' }], JSON.stringify(stale))
    assert.equal(effort.props.value, 'low')
  }
})

test('a model that is not in the list is kept as it is, and said not to be listed only once the list has arrived', () => {
  const client = loadClient()
  const { form } = makeForm({ model: 'old/retired-model' })
  assert.deepEqual(optionsOf(byId(page(client, form), '-model')).at(-1), { value: 'old/retired-model', label: 'old/retired-model (notListed)' })
  const loading = { status: 'loading', groups: [], partial: false }
  assert.deepEqual(optionsOf(byId(page(client, form, { catalog: loading }), '-model')).at(-1), { value: 'old/retired-model', label: 'old/retired-model' })
  assert.ok(textOf(page(client, form, { catalog: loading })).includes('catalogLoading'))
  assert.ok(textOf(page(client, form, { catalog: { status: 'error', groups: [], partial: false } })).includes('catalogFailed'))
  assert.ok(textOf(page(client, form, { catalog: { ...READY, partial: true } })).includes('catalogPartial'))
})

test('the step budget shows the stored number, or the default when there is none, within the budget\'s own limits', () => {
  const client = loadClient()
  assert.equal(byId(page(client, makeForm({ maxSteps: 25 }).form), '-steps').props.value, '25')
  assert.equal(byId(page(client, makeForm({ maxSteps: undefined }).form), '-steps').props.value, String(DEFAULT_STEPS))
  assert.equal(byId(page(client, makeForm({ maxSteps: 'many' }).form), '-steps').props.value, String(DEFAULT_STEPS))
  const box = byId(page(client, makeForm({ maxSteps: 25 }).form), '-steps')
  assert.equal(box.props.min, MIN_STEPS)
  assert.equal(box.props.max, MAX_STEPS)
  assert.equal(box.props.type, 'number')
})

test('a form the host will not write to is shown disabled, with a note', () => {
  const client = loadClient()
  const locked = page(client, makeForm({ model: 'fake/fake-2' }, { writable: false }).form)
  for (const control of [byId(locked, '-model'), byId(locked, '-effort'), byId(locked, '-steps'), byId(locked, '-stall')]) assert.equal(control.props.disabled, true)
  assert.ok(textOf(locked).includes('readOnly'))
  const open = page(client, makeForm({ model: 'fake/fake-2' }).form)
  for (const control of [byId(open, '-model'), byId(open, '-effort'), byId(open, '-steps'), byId(open, '-stall')]) assert.equal(control.props.disabled, false)
  assert.ok(!textOf(open).includes('readOnly'))
})

test('while a change is being written the page shows it at once, and keeps the controls shut until the host has answered', () => {
  const client = loadClient()
  const during = page(client, makeForm({ model: '', reasoningEffort: '', maxSteps: 60 }).form, { catalog: READY, pending: { model: 'fake/fake-2', reasoningEffort: '' } })
  assert.equal(byId(during, '-model').props.value, 'fake/fake-2', 'the stored value has not arrived yet; what is being written is shown')
  assert.ok(byId(during, '-effort'), 'and what it brings with it')
  for (const control of [byId(during, '-model'), byId(during, '-effort'), byId(during, '-steps'), byId(during, '-stall')]) assert.equal(control.props.disabled, true)
  assert.ok(textOf(during).includes('saving'), 'a host that takes seconds to answer is not met with silence')
  assert.ok(!textOf(page(client, makeForm().form)).includes('saving'))
  const steps = page(client, makeForm({ maxSteps: 60 }).form, { catalog: READY, pending: { maxSteps: 30 } })
  assert.equal(byId(steps, '-steps').props.value, '30')
  const typing = page(client, makeForm({ maxSteps: 60 }).form, { catalog: READY, draft: '4' })
  assert.equal(byId(typing, '-steps').props.value, '4', 'what is being typed is not overwritten')
  const quiet = page(client, makeForm({ stallMinutes: 10 }).form, { catalog: READY, pending: { stallMinutes: 20 } })
  assert.equal(byId(quiet, '-stall').props.value, '20', 'the silence limit is shown as it is being written too')
})

// ------------------------------------------------------------------ what it writes

test('choosing a model writes the model alone, or clears the effort too when there was one, fenced by the revision it read', async () => {
  const client = loadClient()
  const fresh = makeForm({ model: '', reasoningEffort: '' })
  byId(page(client, fresh.form), '-model').props.onChange({ target: { value: 'fake/fake-2' } })
  assert.deepEqual(fresh.calls, [{ ops: [setOp('model', 'fake/fake-2')], revision: 7 }])

  const withEffort = makeForm({ model: 'fake/fake-2', reasoningEffort: 'low' })
  byId(page(client, withEffort.form), '-model').props.onChange({ target: { value: 'gateway/pool/claude-sonnet-5' } })
  assert.deepEqual(withEffort.calls, [{ ops: [setOp('model', 'gateway/pool/claude-sonnet-5'), setOp('reasoningEffort', '')], revision: 7 }],
    'another model has its own scale of efforts, so the old one is not carried over')

  const back = makeForm({ model: 'fake/fake-2', reasoningEffort: 'high' })
  byId(page(client, back.form), '-model').props.onChange({ target: { value: '' } })
  assert.deepEqual(back.calls[0].ops, [setOp('model', ''), setOp('reasoningEffort', '')])

  const same = makeForm({ model: 'fake/fake-2' })
  byId(page(client, same.form), '-model').props.onChange({ target: { value: 'fake/fake-2' } })
  assert.deepEqual(same.calls, [], 'choosing what is already chosen writes nothing')
  await settle()
})

test('choosing an effort writes the effort alone', async () => {
  const client = loadClient()
  const { form, calls } = makeForm({ model: 'fake/fake-2', reasoningEffort: '' })
  byId(page(client, form), '-effort').props.onChange({ target: { value: 'high' } })
  assert.deepEqual(calls, [{ ops: [setOp('reasoningEffort', 'high')], revision: 7 }])
  byId(page(client, form), '-effort').props.onChange({ target: { value: '' } })
  assert.equal(calls.length, 1, 'the effort it already has is not written again')
  await settle()
})

test('a number of steps is written when it is a whole number in range, and nothing is written otherwise', async () => {
  const client = loadClient()
  for (const [typed, written] of [['12', 12], [' 40 ', 40], [String(MIN_STEPS), MIN_STEPS], [String(MAX_STEPS), MAX_STEPS]]) {
    const { form, calls } = makeForm({ maxSteps: 60 })
    byId(page(client, form, { catalog: READY, draft: typed }), '-steps').props.onBlur()
    assert.deepEqual(calls, [{ ops: [setOp('maxSteps', written)], revision: 7 }], typed)
  }
  for (const typed of ['', 'abc', '5', '7', String(MAX_STEPS + 1), '12.5', '-20', '1e2', '0x10']) {
    const { form, calls } = makeForm({ maxSteps: 60 })
    const tree = page(client, form, { catalog: READY, draft: typed })
    byId(tree, '-steps').props.onBlur()
    assert.deepEqual(calls, [], `${JSON.stringify(typed)} is not a number of steps`)
    assert.deepEqual(client.sets.filter((entry) => entry.index === STATE.invalid), [{ index: STATE.invalid, value: true }], 'and the box says so')
  }
  const same = makeForm({ maxSteps: 60 })
  byId(page(client, same.form, { catalog: READY, draft: '60' }), '-steps').props.onBlur()
  assert.deepEqual(same.calls, [], 'the number it already has is not written again')
  const untouched = makeForm({ maxSteps: 60 })
  byId(page(client, untouched.form), '-steps').props.onBlur()
  assert.deepEqual(untouched.calls, [], 'leaving the box without typing writes nothing')
  const enter = makeForm({ maxSteps: 60 })
  byId(page(client, enter.form, { catalog: READY, draft: '30' }), '-steps').props.onKeyDown({ key: 'Enter' })
  assert.equal(enter.calls.length, 1, 'Enter commits like leaving the box')
  const other = makeForm({ maxSteps: 60 })
  byId(page(client, other.form, { catalog: READY, draft: '30' }), '-steps').props.onKeyDown({ key: 'a' })
  assert.deepEqual(other.calls, [])
  await settle()
})

test('typing in the box keeps the text, and clears the complaint about the last one and the note about the last save', () => {
  const client = loadClient()
  byId(page(client, makeForm().form, { catalog: READY, invalid: true, draft: 'abc' }), '-steps').props.onChange({ target: { value: '1' } })
  assert.deepEqual(client.sets.map((entry) => [entry.index, entry.value]), [[STATE.draft, '1'], [STATE.invalid, false], [STATE.note, '']])
  const complaining = page(client, makeForm().form, { catalog: READY, invalid: true, draft: 'abc' })
  assert.equal(byId(complaining, '-steps').props['aria-invalid'], 'true')
  assert.ok(textOf(complaining).includes(`stepsInvalid{"min":${MIN_STEPS},"max":${MAX_STEPS}}`))
  assert.equal(byId(page(client, makeForm().form), '-steps').props['aria-invalid'], undefined)
})

test('an accepted write is reported as saved, a refused one or one that failed in transport as failed, and the controls open again either way', async () => {
  const client = loadClient()
  for (const [mutate, outcome] of [[async () => true, 'saved'], [async () => false, 'failed'], [async () => { throw new Error('transport') }, 'failed']]) {
    const { form } = makeForm({ model: '' })
    form.mutate = mutate
    byId(page(client, form), '-model').props.onChange({ target: { value: 'fake/fake-1' } })
    await settle()
    assert.deepEqual(client.sets.filter((entry) => entry.index === STATE.pending).map((entry) => entry.value), [{ model: 'fake/fake-1' }, null], 'shown while it is written, then handed back to the stored value')
    assert.deepEqual(client.sets.filter((entry) => entry.index === STATE.note).map((entry) => entry.value), ['', outcome])
  }
})

// ------------------------------------------------------------------ the silence limit

test('the silence limit shows the stored number, the default when there is none, and a number the plugin would take even if written by hand', () => {
  const client = loadClient()
  const box = (value) => byId(page(client, makeForm({ stallMinutes: value }).form), '-stall')
  assert.equal(box(25).props.value, '25')
  assert.equal(box(0).props.value, '0', 'off is a number too')
  assert.equal(box(undefined).props.value, String(DEFAULT_STALL_MINUTES))
  for (const bad of ['soon', null, -1, MAX_STALL_MINUTES + 1, NaN, Infinity]) assert.equal(box(bad).props.value, String(DEFAULT_STALL_MINUTES), String(bad))
  assert.equal(box(0.25).props.value, '0.25', 'a fraction the plugin takes is shown, not hidden')
  assert.equal(box(25).props.type, 'number')
  assert.equal(box(25).props.min, 0)
  assert.equal(box(25).props.max, MAX_STALL_MINUTES)
})

test('a silence limit is written when it is 0 or a whole number in range, and nothing is written otherwise', async () => {
  const client = loadClient()
  const complaints = () => client.sets.filter((entry) => entry.index === STATE.stallInvalid)
  for (const [typed, written] of [['0', 0], [' 15 ', 15], [String(MIN_STALL_MINUTES), MIN_STALL_MINUTES], [String(MAX_STALL_MINUTES), MAX_STALL_MINUTES]]) {
    const { form, calls } = makeForm({ stallMinutes: 30 })
    byId(page(client, form, { catalog: READY, stallDraft: typed }), '-stall').props.onBlur()
    assert.deepEqual(calls, [{ ops: [setOp('stallMinutes', written)], revision: 7 }], typed)
    assert.deepEqual(client.sets.filter((entry) => entry.index === STATE.stallDraft), [{ index: STATE.stallDraft, value: null }], 'and the box goes back to the stored value')
  }
  for (const typed of ['', 'abc', '1', String(MIN_STALL_MINUTES - 1), String(MAX_STALL_MINUTES + 1), '7.5', '-5', '1e2', '0x10']) {
    const { form, calls } = makeForm({ stallMinutes: 30 })
    byId(page(client, form, { catalog: READY, stallDraft: typed }), '-stall').props.onBlur()
    assert.deepEqual(calls, [], `${JSON.stringify(typed)} is not 0 and not a number of minutes in range`)
    assert.deepEqual(complaints(), [{ index: STATE.stallInvalid, value: true }], 'and the box says so')
  }
  const same = makeForm({ stallMinutes: 30 })
  byId(page(client, same.form, { catalog: READY, stallDraft: '30' }), '-stall').props.onBlur()
  assert.deepEqual(same.calls, [], 'the number it already has is not written again')
  const byDefault = makeForm({})
  byId(page(client, byDefault.form, { catalog: READY, stallDraft: String(DEFAULT_STALL_MINUTES) }), '-stall').props.onBlur()
  assert.deepEqual(byDefault.calls, [], 'nor is the default, when nothing is stored')
  const untouched = makeForm({ stallMinutes: 0.25 })
  byId(page(client, untouched.form), '-stall').props.onBlur()
  assert.deepEqual(untouched.calls, [], 'leaving the box without typing writes nothing')
  assert.deepEqual(complaints(), [], 'and a value written by hand that the box would not take is not complained about')
  const enter = makeForm({ stallMinutes: 30 })
  byId(page(client, enter.form, { catalog: READY, stallDraft: '45' }), '-stall').props.onKeyDown({ key: 'Enter' })
  assert.equal(enter.calls.length, 1, 'Enter commits like leaving the box')
  const other = makeForm({ stallMinutes: 30 })
  byId(page(client, other.form, { catalog: READY, stallDraft: '45' }), '-stall').props.onKeyDown({ key: 'a' })
  assert.deepEqual(other.calls, [])
  await settle()
})

test('typing in the silence box keeps the text and clears its complaint and the note about the last save, and does not accuse the steps box', () => {
  const client = loadClient()
  byId(page(client, makeForm().form, { catalog: READY, stallInvalid: true, stallDraft: 'abc' }), '-stall').props.onChange({ target: { value: '1' } })
  assert.deepEqual(client.sets.map((entry) => [entry.index, entry.value]), [[STATE.stallDraft, '1'], [STATE.stallInvalid, false], [STATE.note, '']])
  const complaining = page(client, makeForm().form, { catalog: READY, stallInvalid: true, stallDraft: 'abc' })
  assert.equal(byId(complaining, '-stall').props['aria-invalid'], 'true')
  assert.equal(byId(complaining, '-steps').props['aria-invalid'], undefined)
  assert.ok(textOf(complaining).includes(`stallInvalid{"min":${MIN_STALL_MINUTES},"max":${MAX_STALL_MINUTES}}`))
  assert.ok(!textOf(complaining).includes('stepsInvalid'))
  assert.equal(byId(page(client, makeForm().form), '-stall').props['aria-invalid'], undefined)
  assert.ok(textOf(page(client, makeForm().form)).includes('stallHint'), 'with nothing wrong it explains itself')
})

test('the page asks the host for the model catalogue when it mounts, and keeps the groups and whether some providers failed', async () => {
  const cases = [
    [async () => ({ ok: true, value: { groups: GROUPS, failures: [] } }), { status: 'ready', groups: GROUPS, partial: false }],
    [async () => ({ ok: true, value: { groups: GROUPS, failures: [{ provider: 'down' }] } }), { status: 'ready', groups: GROUPS, partial: true }],
    [async () => ({ ok: true, value: {} }), { status: 'ready', groups: [], partial: false }],
    [async () => ({ ok: false, error: 'nope' }), { status: 'error', groups: [], partial: false }],
    [async () => undefined, { status: 'error', groups: [], partial: false }],
    [async () => { throw new Error('boom') }, { status: 'error', groups: [], partial: false }],
  ]
  for (const [modelCatalog, expected] of cases) {
    const client = loadClient({ modelCatalog })
    page(client, makeForm().form, {})
    client.mount()
    await settle()
    assert.deepEqual(client.sets.find((entry) => entry.index === STATE.catalog)?.value, expected)
  }
})

test('an answer that arrives after the page has gone is dropped, and a page that is not ready asks for nothing it cannot use', async () => {
  const client = loadClient()
  page(client, makeForm().form, {})
  const cleanups = client.mount()
  for (const cleanup of cleanups) cleanup?.()
  await settle()
  assert.deepEqual(client.sets.filter((entry) => entry.index === STATE.catalog), [], 'nothing is set once the page is unmounted')
  const gone = makeForm()
  gone.form.mutate = async () => { await settle(); return true }
  const tree = page(client, gone.form)
  byId(tree, '-model').props.onChange({ target: { value: 'fake/fake-1' } })
  client.mount().forEach((cleanup) => cleanup?.())
  await settle()
  await settle()
  assert.deepEqual(client.sets.filter((entry) => entry.index === STATE.pending).map((entry) => entry.value), [{ model: 'fake/fake-1' }], 'a write that finishes after the page has gone sets no state')
})

// ------------------------------------------------------------------ the row in the slash menu

/** The slash source asks the service for its rows each time the menu opens, by calling the method on the service itself. */
class Directory {
  constructor(rows) { this.rows = rows }
  /** The host's lookup: exactly the name of a command in the catalog. */
  resolve(sessionId, name) { return this.rows.find((row) => row.name === name) }
}
class Menu {
  /**
   * Plays what the host's menu does that matters here: an empty query gives the rows as they are (the real menu adds a section to
   * each), a typed one filters by name and title, without sections, and a row with an input hint shows only where a command may lead.
   */
  constructor(rows) { this.rows = rows; this.calls = []; this.directory = new Directory(rows) }
  async candidates(session, request) {
    this.calls.push({ session, request })
    if (request.query === '') return this.rows
    const visible = this.rows.filter((row) => request.position === 'leading' || row.hint === undefined).map(({ section, ...row }) => row)
    return rankByName(visible, request.query)
  }
}
const openMenu = (menu) => menu.candidates({ sessionId: 's' }, { query: '', position: 'leading', signal: new AbortController().signal })
const typeInMenu = (menu, query, position = 'leading') => menu.candidates({ sessionId: 's' }, { query, position, signal: new AbortController().signal })
const GOAL = () => null
const HOST_TEXT = '让独立审查员检查最近的工作 · Independent review'
const HINT = '[重点 focus]  ·  stop 取消'
const menuRows = () => [
  { name: 'compact', label: '压缩', description: '压缩以上对话内容', icon: GOAL, section: '指令' },
  { name: 'review', description: HOST_TEXT, hint: HINT, section: '指令' },
  { name: 'dsh-doc', description: 'Use when a task needs facts about DeepSeek Harness', section: '技能' },
]
/** A client with the menu service provided, and the menu it was provided with. */
function withMenu(options, rows = menuRows()) {
  const client = loadClient(options)
  const menu = new Menu(rows)
  client.provide('commandUi', menu)
  return { client, menu, rows }
}

test('the client asks the host for React and for its UI primitives (the menu\'s ranking), and for nothing else', () => {
  assert.deepEqual(loadClient().asked, ['react', PRIMITIVES])
  assert.match(SOURCE, /const PRIMITIVES = '@deepseek-ai\/dsh-client-ui-primitives'/)
  assert.equal(PRIMITIVES, '@deepseek-ai/dsh-client-ui-primitives')
})

test('the /review row gets an icon, a title and a description in the language in use, and keeps what else it carried', async () => {
  const { client, menu, rows } = withMenu()
  const { zh, en } = client.dictionaries[0].dictionary
  const [compact, review, skill] = await openMenu(menu)
  assert.equal(typeof review.icon, 'function', 'the icon is a component the menu draws')
  assert.deepEqual(review, { name: 'review', label: zh.commandLabel, description: zh.commandDescription, icon: review.icon, hint: HINT, section: '指令' })
  assert.notEqual(review.description, HOST_TEXT, 'the English tail the host\'s own text carries is not shown beside a title of the same language')
  assert.equal(compact, rows[0], 'a row that is not /review is the very same object')
  assert.equal(skill, rows[2])
  assert.notEqual(en.commandLabel, zh.commandLabel)
})

test('the title and the description are read each time the menu opens, so a change of language reaches the next opening', async () => {
  const { client, menu } = withMenu()
  const { zh, en } = client.dictionaries[0].dictionary
  assert.equal((await openMenu(menu))[1].label, zh.commandLabel)
  client.setLanguage('en')
  const english = (await openMenu(menu))[1]
  assert.equal(english.label, en.commandLabel)
  assert.equal(english.description, en.commandDescription)
  client.setLanguage('zh')
  assert.equal((await openMenu(menu))[1].label, zh.commandLabel)
})

test('the row is found by the name index.js registers the command under, and the plugin shares that name by a constant', async () => {
  const index = read('index.js')
  const name = /export const COMMAND_NAME = '([a-z][a-z0-9_-]*)'/.exec(index)?.[1]
  assert.ok(name, 'index.js names the command in one place')
  assert.match(index, /commands\.register\(\{\s*name: COMMAND_NAME,/, 'and registers it by that constant')
  assert.equal(/const COMMAND = '([^']+)'/.exec(SOURCE)?.[1], name, 'client.js looks for the same name')
  const { menu } = withMenu({}, [{ name, description: 'x' }, { name: `${name}-2`, description: 'y' }, { name: 'xreview', description: 'z' }])
  const [first, second, third] = await openMenu(menu)
  assert.equal(typeof first.icon, 'function')
  assert.equal(second.icon, undefined, 'a name that merely contains it is another command')
  assert.equal(third.icon, undefined)
})

test('a row that already has an icon is left alone, so an official way to give one would win', async () => {
  const given = { name: 'review', label: 'Theirs', description: 'theirs', icon: GOAL }
  const { menu } = withMenu({}, [given])
  const [row] = await openMenu(menu)
  assert.equal(row, given)
})

test('it asks the menu with the menu as `this` and hands on what it was asked', async () => {
  const seen = []
  class Spy extends Menu {
    async candidates(session, request) { seen.push({ self: this, session, request }); return super.candidates(session, request) }
  }
  const client = loadClient()
  const menu = new Spy(menuRows())
  client.provide('commandUi', menu)
  const session = { sessionId: 's1' }
  const request = { query: 'rev', position: 'leading' }
  await menu.candidates(session, request)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].self, menu)
  assert.equal(seen[0].session, session)
  assert.equal(seen[0].request, request)
})

test('when the menu service goes away the menu is as DSH made it: the prototype\'s method again, and no row is edited', async () => {
  const { client, menu } = withMenu()
  assert.ok(Object.prototype.hasOwnProperty.call(menu, 'candidates'), 'while the row is offered the method is wrapped on the service')
  assert.ok(Object.prototype.hasOwnProperty.call(menu.directory, 'resolve'), 'and so is the lookup')
  client.withdraw('commandUi')
  assert.equal(Object.prototype.hasOwnProperty.call(menu, 'candidates'), false)
  assert.equal(menu.candidates, Menu.prototype.candidates)
  assert.equal(Object.prototype.hasOwnProperty.call(menu.directory, 'resolve'), false)
  assert.equal(menu.directory.resolve, Directory.prototype.resolve)
  assert.equal((await openMenu(menu))[1].icon, undefined)
  client.provide('commandUi', menu)
  assert.equal(typeof (await openMenu(menu))[1].icon, 'function', 'and a service that comes back gets the row again')
})

test('a wrapper someone put on top is not removed when this one is undone, and this one then only passes rows through', async () => {
  const { client, menu } = withMenu()
  const below = menu.candidates
  const tag = async function (...args) { return (await below.apply(this, args)).map((row) => ({ ...row, tagged: true })) }
  menu.candidates = tag
  client.withdraw('commandUi')
  assert.equal(menu.candidates, tag, 'the later wrapper stays')
  const [, review] = await openMenu(menu)
  assert.equal(review.tagged, true)
  assert.equal(review.icon, undefined, 'and the row is no longer edited')
  assert.equal(review.description, HOST_TEXT)
})

test('a method somebody else had put on the service before is the one that comes back', async () => {
  const menu = new Menu(menuRows())
  const theirs = async function () { return [{ name: 'review', description: 'theirs' }] }
  menu.candidates = theirs
  const client = loadClient()
  client.provide('commandUi', menu)
  assert.equal(typeof (await openMenu(menu))[0].icon, 'function')
  client.withdraw('commandUi')
  assert.equal(menu.candidates, theirs)
})

test('if the row cannot be edited the menu still opens with its rows as the menu made them, and the client says why once per opening', async () => {
  const { client, menu, rows } = withMenu()
  client.dictionaries[0].dictionary.zh.commandLabel = undefined
  const result = await openMenu(menu)
  assert.equal(result, rows, 'the very rows the menu made')
  assert.equal(client.warnings.length, 1)
  assert.match(client.warnings[0], /\/review keeps a plain row/)
})

test('an error from the menu itself is not caught, and rows that are not a list pass through', async () => {
  const broken = new Menu([])
  broken.candidates = async () => { throw new Error('the menu failed') }
  const client = loadClient()
  client.provide('commandUi', broken)
  await assert.rejects(openMenu(broken), /the menu failed/)
  const odd = new Menu(undefined)
  const other = loadClient()
  other.provide('commandUi', odd)
  assert.equal(await openMenu(odd), undefined)
  assert.deepEqual(client.warnings, [])
})

test('a menu that is not built the way the client expects leaves a plain row, says so, and breaks nothing', () => {
  const noMethod = loadClient()
  noMethod.provide('commandUi', {})
  assert.equal(noMethod.warnings.length, 1)
  assert.match(noMethod.warnings[0], /\/review keeps a plain row/)
  assert.equal(noMethod.registered.length, 1, 'the settings page is registered all the same')
})

test('without the host\'s ranking (no module, an empty one, one that fails to load) the row still gets its icon, title and description, the title is not searched, and the client says so once', async () => {
  const cases = [['an empty module', {}], ['a ranking that is not a function', { rankByName: 'x' }], ['no module', undefined], ['a null module', null], ['a module that fails to load', new Error('no such module')]]
  for (const [what, primitives] of cases) {
    const { client, menu } = withMenu({ primitives })
    assert.equal(client.warnings.length, 1, `it says so once for ${what}`)
    assert.match(client.warnings[0], /not searched/)
    const [, review] = await openMenu(menu)
    assert.equal(typeof review.icon, 'function', `the row is dressed all the same for ${what}`)
    assert.equal(review.label, client.dictionaries[0].dictionary.zh.commandLabel)
    assert.equal(client.registered.length, 1, 'and the settings page is registered all the same')
    assert.equal(client.injected[0].name, 'plugins.row.config')
  }
  assert.match(loadClient({ primitives: new Error('no such module') }).warnings[0], /no such module/, 'a module that fails to load says why')
})

test('the row waits for the menu service and the settings page does not, and what goes wrong with the row does not reach the page', () => {
  const client = loadClient()
  assert.equal(client.registered.length, 1, 'the page is there before the menu service is')
  assert.equal(client.injected[0].name, 'plugins.row.config')
  const menu = new Menu(menuRows())
  assert.equal(Object.prototype.hasOwnProperty.call(menu, 'candidates'), false)
  client.provide('commandUi', menu)
  assert.equal(Object.prototype.hasOwnProperty.call(menu, 'candidates'), true)

  const broken = loadClient({ injectFails: true })
  assert.equal(broken.registered.length, 1, 'ctx.inject failing does not take the page down')
  assert.equal(broken.warnings.length, 1)
  assert.match(broken.warnings[0], /\/review keeps a plain row/)
})

test('the title and the description are in both languages, the Chinese ones carry no English tail, and the English ones no Chinese', () => {
  const { zh, en } = loadClient().dictionaries[0].dictionary
  assert.match(zh.commandLabel, /[\u4e00-\u9fff]/)
  assert.doesNotMatch(zh.commandDescription, /[A-Za-z]{3,}/, 'the host\'s own text has the English tail; the menu row is in one language, as the built-in rows are')
  assert.match(zh.commandDescription, /[\u4e00-\u9fff]/)
  assert.doesNotMatch(en.commandLabel, /[\u4e00-\u9fff]/)
  assert.doesNotMatch(en.commandDescription, /[\u4e00-\u9fff]/)
  assert.ok(zh.commandLabel.length <= 4 && en.commandLabel.length <= 12, 'a title as short as the built-in ones')
})

// ------------------------------------------------------------------ the title as a way to find and to type the command

test('the title finds the row the menu left out, by asking the menu a second time for the name, and the row comes back as for the name, with the title', async () => {
  const { client, menu } = withMenu()
  const { zh } = client.dictionaries[0].dictionary
  const signal = new AbortController().signal
  const request = { query: zh.commandLabel, position: 'leading', signal }
  const result = await menu.candidates({ sessionId: 's' }, request)
  assert.equal(typeof result[0]?.icon, 'function')
  assert.deepEqual(result, [{ name: 'review', label: zh.commandLabel, description: zh.commandDescription, icon: result[0].icon, hint: HINT }], 'no section: a typed menu has none')
  assert.equal(menu.calls.length, 2)
  assert.equal(menu.calls[0].request, request)
  assert.deepEqual(menu.calls[1].request, { ...request, query: 'review' }, 'the same request, for the name')
  assert.equal(menu.calls[1].request.signal, signal)
  assert.equal((await typeInMenu(menu, zh.commandLabel.slice(0, 1))).length, 1, 'a start of the title is enough')
})

test('what is typed for the name, or matches something else, or nothing, costs the menu no second ask', async () => {
  const { client, menu } = withMenu()
  for (const [query, names] of [['rev', ['review']], ['review', ['review']], ['zzz', []], ['compact', ['compact']], ['压', ['compact']]]) {
    menu.calls.length = 0
    assert.deepEqual((await typeInMenu(menu, query)).map((row) => row.name), names, query)
    assert.equal(menu.calls.length, 1, `one ask for ${JSON.stringify(query)}`)
  }
  assert.equal(client.warnings.length, 0)
})

test('the found row is ranked among the others by the menu\'s own ranking', async () => {
  const rows = [...menuRows(), { name: 'audit', label: '代审', description: 'x' }]
  const { menu } = withMenu({}, rows)
  const result = await typeInMenu(menu, '审')
  assert.deepEqual(result.map((row) => row.name), ['review', 'audit'], 'a title that starts with the text comes before one that only contains it')
  assert.deepEqual(result[1], { name: 'audit', label: '代审', description: 'x' }, 'and the row that was there is as the menu made it')
})

test('where the menu does not show a command (a mid-line slash, or a session whose catalog lacks it) the title does not make it show', async () => {
  const { client, menu } = withMenu()
  const { zh } = client.dictionaries[0].dictionary
  assert.deepEqual(await typeInMenu(menu, zh.commandLabel, 'inline'), [], 'the menu hides a row with an input hint away from the start of a line')
  const without = withMenu({}, menuRows().filter((row) => row.name !== 'review'))
  assert.deepEqual(await typeInMenu(without.menu, zh.commandLabel), [])
  assert.equal(without.menu.calls.length, 2, 'it asked, and the menu had no such command')
  assert.deepEqual([...client.warnings, ...without.client.warnings], [], 'and nothing went wrong on the way')
})

test('without the menu\'s ranking the title is shown but not searched, and nothing else changes', async () => {
  const { client, menu } = withMenu({ primitives: {} })
  const { zh } = client.dictionaries[0].dictionary
  assert.deepEqual(await typeInMenu(menu, zh.commandLabel), [])
  assert.equal(menu.calls.length, 1)
  assert.equal(typeof (await typeInMenu(menu, 'rev'))[0].icon, 'function', 'found by its name, the row is still dressed')
  assert.equal(client.warnings.length, 1, 'and the one thing that is missing was said once, when the client loaded')
})

test('the title, in either language, names the command to the menu\'s lookup, and every other name is looked up as it was', () => {
  const { client, menu } = withMenu()
  const { zh, en } = client.dictionaries[0].dictionary
  const { resolve } = Directory.prototype
  const review = resolve.call(menu.directory, 's', 'review')
  assert.ok(review)
  assert.equal(menu.directory.resolve('s', 'review'), review)
  assert.equal(menu.directory.resolve('s', zh.commandLabel), review)
  assert.equal(menu.directory.resolve('s', en.commandLabel), review, 'whichever language is in use')
  client.setLanguage('en')
  assert.equal(menu.directory.resolve('s', zh.commandLabel), review)
  assert.equal(menu.directory.resolve('s', 'compact')?.name, 'compact')
  for (const name of ['压缩', 'nonsense', '', undefined, null, 7, 'Revie']) assert.equal(menu.directory.resolve('s', name), undefined, String(name))
})

test('the title names no command the menu\'s catalog lacks, and an error of the menu\'s own lookup is not caught', () => {
  const { client, menu } = withMenu({}, menuRows().filter((row) => row.name !== 'review'))
  const { zh } = client.dictionaries[0].dictionary
  assert.equal(menu.directory.resolve('s', zh.commandLabel), undefined)
  menu.directory.rows = null
  assert.throws(() => menu.directory.resolve('s', 'review'), TypeError)
  assert.throws(() => menu.directory.resolve('s', zh.commandLabel), TypeError)
})

test('a menu with no directory still gets its row, and the client says the title will not run the command', async () => {
  const client = loadClient()
  const menu = { candidates: async () => [{ name: 'review', description: HOST_TEXT }] }
  client.provide('commandUi', menu)
  assert.equal(typeof (await menu.candidates({}, { query: '', position: 'leading' }))[0].icon, 'function')
  assert.equal(client.warnings.length, 1)
  assert.match(client.warnings[0], /does not run it when typed/)
})

test('a lookup wrapper someone put on top stays when this one is undone, and then the title no longer names the command', () => {
  const { client, menu } = withMenu()
  const { zh } = client.dictionaries[0].dictionary
  const below = menu.directory.resolve
  const mine = function (...args) { return below.apply(this, args) }
  menu.directory.resolve = mine
  assert.ok(menu.directory.resolve('s', zh.commandLabel))
  client.withdraw('commandUi')
  assert.equal(menu.directory.resolve, mine)
  assert.equal(menu.directory.resolve('s', zh.commandLabel), undefined)
  assert.ok(menu.directory.resolve('s', 'review'))
})

test('both languages\' titles are what the lookup accepts, and they are the dictionaries\' own', () => {
  assert.match(SOURCE, /spellings: \[en\.commandLabel, zh\.commandLabel\]/)
  assert.match(SOURCE, /const RANK = 'rankByName'/)
})

test('the documents name the row\'s title as the client writes it, say how it is done, and own up to what it relies on', () => {
  const { zh, en } = loadClient().dictionaries[0].dictionary
  const chinese = read('docs/DETAIL.zh.md')
  const english = read('docs/DETAIL.md')
  assert.ok(chinese.includes(`「${zh.commandLabel}」`), 'the Chinese document names the Chinese title')
  assert.ok(chinese.includes(`/${zh.commandLabel} `), 'and shows it typed')
  assert.ok(english.includes(`"${en.commandLabel}"`), 'the English document names the English title')
  assert.ok(english.includes(`/${zh.commandLabel} `), 'and shows it typed')
  assert.match(english, /two methods of DSH's slash menu/)
  assert.match(chinese, /两个方法/)
  assert.match(english, /not a public interface/)
  assert.match(chinese, /并非公开接口/)
  assert.match(english, /Refresh the page|refresh the page/)
  assert.match(chinese, /刷新页面/)
})

// ------------------------------------------------------------------ the icon of the row: a magnifier with a check mark, drawn here

/** The icon the /review row carries, as the menu gets it. */
async function iconOfRow(options) {
  const { menu } = withMenu(options)
  const [, review] = await openMenu(menu)
  return review.icon
}
const numbersOf = (path) => (path.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)

test('the icon is a magnifying glass with a check mark in it, drawn the way DSH draws its own: a 16 by 16 grid, no fill, a thin line in the colour of the text', async () => {
  const svg = (await iconOfRow())({ size: 14 })
  assert.equal(svg.type, 'svg')
  assert.equal(svg.props.width, 14)
  assert.equal(svg.props.height, 14)
  assert.equal(svg.props.viewBox, '0 0 16 16')
  assert.equal(svg.props.fill, 'none')
  assert.equal(svg.props.strokeWidth, 1, 'the weight of the "regular" icons of DSH')
  assert.equal(svg.props['aria-hidden'], 'true', 'it is decoration: the title of the row says what it is')
  assert.deepEqual(svg.children.map((part) => part.type), ['circle', 'path', 'path'], 'the lens, the handle and the check')
  for (const part of svg.children) {
    assert.equal(part.props.stroke, 'currentColor', 'the colour is the text\'s, in every state of the row and in either theme')
    assert.equal(part.props.fill, undefined, 'nothing is filled')
  }
})

test('the icon is drawn at the size it is asked for, and at 14 when it is not asked or asked for nonsense', async () => {
  const icon = await iconOfRow()
  for (const [props, size] of [[{ size: 20 }, 20], [{ size: 16 }, 16], [{}, 14], [undefined, 14], [null, 14], [{ size: null }, 14], [{ size: 'big' }, 14], [{ size: NaN }, 14], [{ size: 0 }, 14], [{ size: -3 }, 14], [{ size: Infinity }, 14]]) {
    const svg = icon(props)
    assert.equal(svg.props.width, size, JSON.stringify(props))
    assert.equal(svg.props.height, size, JSON.stringify(props))
  }
  assert.equal(icon({ className: 'x' }).props.className, 'x', 'a class from the menu is kept')
})

test('the check lies well inside the lens, the handle starts on its rim at 45 degrees, and the whole drawing stays on the grid', async () => {
  const svg = (await iconOfRow())({ size: 14 })
  const [lens, handle, check] = svg.children
  const { cx, cy, r } = lens.props
  const half = svg.props.strokeWidth / 2
  const away = (x, y) => Math.hypot(x - cx, y - cy)
  const values = numbersOf(check.props.d)
  assert.ok(values.length >= 8 && values.length % 2 === 0, 'the check is a few points')
  const spots = []
  for (let i = 0; i < values.length; i += 2) spots.push([values[i], values[i + 1]])
  // every point of the check, control points included (which only makes this stricter), with half a stroke on each side
  // and a gap of at least one unit (about a pixel at 14 px) before the ring
  const farthest = Math.max(...spots.map(([x, y]) => away(x, y)))
  assert.ok(farthest + half + 1 <= r - half, `the check reaches ${farthest.toFixed(2)} from the centre, and the ring begins at ${(r - half).toFixed(2)}`)
  const xs = spots.map(([x]) => x)
  const ys = spots.map(([, y]) => y)
  assert.ok(Math.abs((Math.min(...xs) + Math.max(...xs)) / 2 - cx) <= 0.5, 'centred across')
  assert.ok(Math.abs((Math.min(...ys) + Math.max(...ys)) / 2 - cy) <= 0.5, 'and down')
  const [x1, y1, x2, y2] = numbersOf(handle.props.d)
  assert.ok(Math.abs(away(x1, y1) - r) <= 0.15, 'the handle starts on the rim')
  assert.ok(away(x2, y2) > r + 3, 'and runs out of the lens')
  assert.ok(Math.abs((y2 - y1) - (x2 - x1)) <= 0.05, 'at 45 degrees, like the magnifier of DSH')
  assert.ok(Math.max(x2, y2) + half <= 16 && Math.min(cx - r, cy - r) - half >= 0, 'all of it on the grid')
})

test('the icon is the plugin\'s own: no icon of DSH is named, so a DSH with other icon names, or none, still shows it', async () => {
  assert.doesNotMatch(SOURCE, /Icon[A-Z][A-Za-z]*OutlineRegular/)
  assert.equal((await iconOfRow({ primitives: undefined }))({ size: 14 }).type, 'svg')
})

test('the documents describe the icon as it is: a magnifier with a check mark that the plugin draws, and none of the icons it replaced', () => {
  const chinese = read('docs/DETAIL.zh.md')
  const english = read('docs/DETAIL.md')
  assert.match(english, /magnifying glass with a check mark in it/)
  assert.match(chinese, /放大镜里画着对勾/)
  assert.match(english, /drawn by the plugin/)
  assert.match(chinese, /本插件自己画/)
  assert.match(english, /does not find it/, 'what is lost without the menu\'s ranking is said')
  assert.match(chinese, /找不到它/)
  for (const [name, text] of [['English', english], ['Chinese', chinese]]) {
    assert.doesNotMatch(text, /checklist|eye icon|清单图标|眼睛/i, `the ${name} document names no icon it no longer uses`)
  }
})
