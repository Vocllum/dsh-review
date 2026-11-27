// The browser half of @vocllum/dsh-review. Two things, neither of which the other depends on:
//   - the settings page, in the Plugins page: which model reviews, how hard it thinks, how many steps it gets, and how
//     long a silent reviewer is left alone. It writes nothing but the four settings the plugin reads live (`.volatile()`
//     in index.js), so a change applies to the next review without restarting the plugin (which would stop a review
//     that is running);
//   - the icon, title and description of `/review` in the slash menu (see installMenuFace).
// Plain JavaScript on purpose (no build step): React and the menu's ranking come from the host's module table, the page takes
// its colours from the host's theme tokens and its words from the host's locale service.
window.__ModuleLoader__.load({
  id: '@vocllum/dsh-review',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useId, useRef, useState } = React

    const NS = 'vocllum-review'
    /** `<package>#<row id as cordis.patch.yml declares it>`: the row gains a Configure control that opens this page. */
    const ROW_KEY = '@vocllum/dsh-review#vocllum-review'
    const MODEL = 'model'
    const EFFORT = 'reasoningEffort'
    const STEPS = 'maxSteps'
    const STALL = 'stallMinutes'
    /** The command's name as index.js registers it (COMMAND_NAME there; a test compares them). */
    const COMMAND = 'review'
    /** A platform module every client can require. The menu's own ranking, which the title search is built on, comes from it. */
    const PRIMITIVES = '@deepseek-ai/dsh-client-ui-primitives'
    /** The function the menu itself ranks its rows by (name and title); without it the title is shown but not searched. */
    const RANK = 'rankByName'

    // Only the title search needs the module, so without it the row still gets its icon, title and description, and nothing else is affected.
    let rank
    try {
      const primitives = require(PRIMITIVES)
      rank = primitives === undefined || primitives === null ? undefined : primitives[RANK]
      if (typeof rank !== 'function') {
        rank = undefined
        console.warn('[dsh-review] the title of /review is shown in the slash menu but not searched: this DSH has no function called ' + RANK)
      }
    } catch (error) {
      console.warn('[dsh-review] the title of /review is shown in the slash menu but not searched: the ranking of the menu is not available (' + (error instanceof Error ? error.message : String(error)) + ')')
    }
    // The browser cannot import the host's modules, so these equal host/budget.js and host/watchdog.js; a test compares them.
    const MIN_STEPS = 8
    const MAX_STEPS = 1000
    const DEFAULT_STEPS = 256
    const MIN_STALL = 5
    const MAX_STALL = 240
    const DEFAULT_STALL = 10

    const en = {
      summary: 'Which model reviews, how hard it thinks, how many steps it gets, and when a silent reviewer is stopped.',
      loading: 'Loading…',
      unavailable: 'These settings are not available here.',
      readOnly: 'These settings cannot be changed here.',
      modelLabel: 'Reviewer model',
      sameModel: 'Same as the conversation (default)',
      sameHint: 'The reviewer uses the model, and the reasoning effort, of the conversation it reviews. To give it an effort of its own, pick a model here first.',
      modelHint: 'The reviewer runs on this model, whatever the conversation uses.',
      notListed: 'not in the model list',
      catalogLoading: 'Loading models…',
      catalogFailed: 'The model list could not be loaded. The current setting is kept.',
      catalogPartial: 'Some providers did not answer, so their models may be missing from this list.',
      effortLabel: 'Reasoning effort',
      effortDefault: 'Model default',
      effortDefaultNamed: 'Model default ({effort})',
      effortHint: 'A higher effort reads more carefully and takes longer.',
      stepsLabel: 'Step budget',
      stepsUnit: 'steps',
      stepsHint: 'A step is one request to the model. There is no time limit: this is only a safety net against a reviewer that never finishes, so the default is generous. At about three quarters of the steps it is asked to wrap up, and once they are used up it can only hand in its report.',
      stepsInvalid: 'Enter a whole number from {min} to {max}.',
      stallLabel: 'Stop a silent reviewer after',
      stallUnit: 'minutes (0 = never)',
      stallHint: 'If the reviewer shows no sign of life for this long (nothing from its model, no step or tool call starting or finishing), the review is stopped and reported as failed. While a command runs it gets up to ten minutes more. This is not a time limit: a reviewer that keeps working can take as long as it needs.',
      stallInvalid: 'Enter 0 to turn this off, or a whole number from {min} to {max}.',
      commandLabel: 'Review',
      commandDescription: 'Check recent work with an independent reviewer',
      saving: 'Saving…',
      saved: 'Saved. It applies from the next review.',
      saveFailed: 'Could not save. Reload the page and try again.',
    }

    const zh = {
      summary: '设置由哪个模型审查、思考多深、最多走多少步，以及多久没动静就停止审查员。',
      loading: '加载中…',
      unavailable: '这里暂时无法使用这些设置。',
      readOnly: '这些设置在这里不能修改。',
      modelLabel: '审查模型',
      sameModel: '与对话相同（默认）',
      sameHint: '审查员使用被审查对话的模型和推理强度。想单独指定推理强度，请先在这里选一个模型。',
      modelHint: '无论对话用什么模型，审查员都用这个模型。',
      notListed: '不在模型列表中',
      catalogLoading: '正在加载模型…',
      catalogFailed: '模型列表加载失败，当前设置保持不变。',
      catalogPartial: '有些服务商没有响应，它们的模型可能不在这个列表里。',
      effortLabel: '推理强度',
      effortDefault: '模型默认',
      effortDefaultNamed: '模型默认（{effort}）',
      effortHint: '强度越高，审查越仔细，也越慢。',
      stepsLabel: '步数上限',
      stepsUnit: '步',
      stepsHint: '一步 = 一次模型请求。没有时间限制，这只是防止审查员停不下来的保险，所以默认值给得很宽。走到约四分之三时会请它收尾，用完后它只能提交报告。',
      stepsInvalid: '请输入 {min} 到 {max} 之间的整数。',
      stallLabel: '审查员多久没动静就停止',
      stallUnit: '分钟（0 = 不停止）',
      stallHint: '审查员连续这么久毫无动静（模型没有输出，也没有步骤或工具调用开始或结束），就会停止审查并按失败报告。有命令在运行时最多再多给十分钟。这不是时间限制：一直在工作的审查员，要多久都可以。',
      stallInvalid: '填 0 表示不停止，或填 {min} 到 {max} 之间的整数。',
      commandLabel: '审查',
      commandDescription: '让独立审查员检查最近的工作',
      saving: '正在保存…',
      saved: '已保存，下次审查起生效。',
      saveFailed: '保存失败，请刷新页面后重试。',
    }

    // Host theme tokens only (the alias tokens, so light and dark follow the app); the select and number box copy the host's own.
    const CSS = [
      '.rv-set{display:flex;flex-direction:column;gap:24px;max-width:560px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}',
      '.rv-field{display:flex;flex-direction:column;gap:6px}',
      '.rv-label{font-weight:500}',
      '.rv-hint{margin:0;color:var(--dsw-alias-label-secondary)}',
      '.rv-note{margin:0;min-height:20px;color:var(--dsw-alias-label-secondary)}',
      '.rv-select,.rv-number{box-sizing:border-box;min-height:32px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);padding:0 8px;font:inherit}',
      '.rv-select{width:100%;max-width:480px}',
      '.rv-number{width:96px}',
      '.rv-number[aria-invalid=true]{border-color:var(--dsw-alias-label-primary);border-width:1px}',
      '.rv-select:disabled,.rv-number:disabled{opacity:.6}',
      '.rv-row{display:flex;align-items:center;gap:8px}',
    ].join('')

    const fill = (template, params) => String(template).replace(/\{(\w+)\}/g, (whole, key) => (params && key in params ? String(params[key]) : whole))

    /** `provider/model`, the way the reviewer's model setting spells a route. */
    const routeOf = (group, model) => `${group.id}/${model.id}`

    /** The catalogue entry a stored route names, or undefined (not listed, or the catalogue has not arrived). */
    function findModel(groups, route) {
      for (const group of groups) {
        for (const model of group.models || []) if (routeOf(group, model) === route) return { group, model }
      }
      return undefined
    }

    /** What to offer for the effort of a model, or undefined when there is nothing to choose and nothing set. */
    function effortChoices(found, current, t) {
      const reasoning = found && found.model.reasoning
      const efforts = reasoning && Array.isArray(reasoning.efforts) ? reasoning.efforts : []
      if (efforts.length === 0) {
        // Nothing to choose from; but an effort that is still set (by hand, or for a model that has since lost its efforts)
        // must not stay invisible, and the user can clear it.
        return current === '' ? undefined : [{ value: '', label: t('effortDefault') }, { value: current, label: current }]
      }
      const nameOf = (id) => { const hit = efforts.find((effort) => effort.id === id); return hit ? hit.name || hit.id : id }
      const options = [{ value: '', label: reasoning.defaultEffort ? t('effortDefaultNamed', { effort: nameOf(reasoning.defaultEffort) }) : t('effortDefault') }]
      for (const effort of efforts) options.push({ value: effort.id, label: effort.name || effort.id })
      if (current !== '' && !efforts.some((effort) => effort.id === current)) options.push({ value: current, label: current })
      return options
    }

    /** What was typed into a number box, if it is a whole number at all. */
    const wholeNumber = (typed) => (/^\s*\d+\s*$/.test(String(typed)) ? Number(typed) : undefined)

    /** A number of steps typed into the box: a whole number in range, else undefined. */
    function parseSteps(typed) {
      const steps = wholeNumber(typed)
      return steps !== undefined && steps >= MIN_STEPS && steps <= MAX_STEPS ? steps : undefined
    }

    /** Minutes of silence typed into the box: 0 (never stop it), or a whole number in range, else undefined. */
    function parseStall(typed) {
      const minutes = wholeNumber(typed)
      return minutes !== undefined && (minutes === 0 || (minutes >= MIN_STALL && minutes <= MAX_STALL)) ? minutes : undefined
    }

    /** The stored minutes as the box shows them: what is stored when the plugin would take it (a fraction too, written by hand), else the default. */
    const storedMinutes = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_STALL ? value : DEFAULT_STALL)

    const text = (value) => (typeof value === 'string' ? value : '')

    /** The page itself: the form the host hands over, the model catalogue `load()` fetches, and the settings. */
    function Page({ t, form, load }) {
      const id = useId()
      const [catalog, setCatalog] = useState({ status: 'loading', groups: [], partial: false })
      const [draft, setDraft] = useState(null) // what was typed into the steps box, until it is committed
      const [invalid, setInvalid] = useState(false)
      const [note, setNote] = useState('')
      const [pending, setPending] = useState(null) // what is being written: shown until the host has it, so nothing flickers back
      const [stallDraft, setStallDraft] = useState(null) // the same for the silence box
      const [stallInvalid, setStallInvalid] = useState(false)
      const alive = useRef(true)

      useEffect(() => {
        alive.current = true
        load().then(
          (loaded) => { if (alive.current) setCatalog({ status: 'ready', groups: loaded.groups, partial: loaded.partial }) },
          () => { if (alive.current) setCatalog({ status: 'error', groups: [], partial: false }) },
        )
        return () => { alive.current = false }
      }, [])

      const state = form && form.state
      if (!state || state.status === 'loading') return h('p', { className: 'rv-note' }, t('loading'))
      if (state.status === 'unavailable' || !state.value) return h('p', { className: 'rv-note' }, t('unavailable'))

      const stored = state.value
      const shown = (field, fallback) => (pending !== null && field in pending ? pending[field] : fallback)
      const model = shown(MODEL, text(stored[MODEL]))
      const effort = shown(EFFORT, text(stored[EFFORT]))
      const steps = shown(STEPS, Number.isInteger(stored[STEPS]) ? stored[STEPS] : DEFAULT_STEPS)
      const stall = shown(STALL, storedMinutes(stored[STALL]))
      const disabled = !state.writable || pending !== null

      /** Write `changes` ([field, value] pairs) in one go; the page shows them at once and the host's answer decides the note. */
      const write = async (changes) => {
        setPending(Object.fromEntries(changes))
        setNote('')
        let accepted = false
        try { accepted = await form.mutate(changes.map(([field, value]) => ({ op: 'set', path: [field], value })), state.revision) } catch { accepted = false }
        if (!alive.current) return
        setPending(null)
        setNote(accepted ? 'saved' : 'failed')
      }

      const chooseModel = (next) => {
        if (next === model) return
        // Another model has its own scale of efforts, so the one chosen for the last does not carry over to it.
        void write(effort === '' ? [[MODEL, next]] : [[MODEL, next], [EFFORT, '']])
      }
      const chooseEffort = (next) => { if (next !== effort) void write([[EFFORT, next]]) }

      const typed = draft === null ? String(steps) : draft
      const commitSteps = () => {
        const parsed = parseSteps(typed)
        if (parsed === undefined) { setInvalid(true); return }
        setInvalid(false)
        setDraft(null)
        if (parsed !== steps) void write([[STEPS, parsed]])
      }

      const typedStall = stallDraft === null ? String(stall) : stallDraft
      const commitStall = () => {
        // Nothing typed, nothing to commit: a stored value the box would not accept (a fraction written by hand) is left as it is.
        if (stallDraft === null) return
        const parsed = parseStall(stallDraft)
        if (parsed === undefined) { setStallInvalid(true); return }
        setStallInvalid(false)
        setStallDraft(null)
        if (parsed !== stall) void write([[STALL, parsed]])
      }

      const found = model === '' ? undefined : findModel(catalog.groups, model)
      const efforts = effortChoices(found, effort, t)

      const modelOptions = [h('option', { key: 'same', value: '' }, t('sameModel'))]
      for (const group of catalog.groups) {
        const items = (group.models || []).map((entry) => h('option', { key: routeOf(group, entry), value: routeOf(group, entry) }, entry.name || entry.id))
        if (items.length > 0) modelOptions.push(h('optgroup', { key: `group:${group.id}`, label: group.name || group.id }, items))
      }
      if (model !== '' && !found) {
        modelOptions.push(h('option', { key: 'custom', value: model }, catalog.status === 'ready' ? `${model} (${t('notListed')})` : model))
      }
      const catalogNote = catalog.status === 'loading' ? t('catalogLoading') : catalog.status === 'error' ? t('catalogFailed') : catalog.partial ? t('catalogPartial') : ''

      const field = (key, label, control, hint) => h('div', { className: 'rv-field', key },
        h('label', { className: 'rv-label', htmlFor: `${id}-${key}` }, label),
        control,
        hint ? h('p', { className: 'rv-hint' }, hint) : null)

      return h('div', { className: 'rv-set' },
        h('style', null, CSS),
        field('model', t('modelLabel'),
          h('select', { id: `${id}-model`, className: 'rv-select', value: model, disabled, onChange: (event) => chooseModel(event.target.value) }, modelOptions),
          [model === '' ? t('sameHint') : t('modelHint'), catalogNote].filter(Boolean).join(' ')),
        efforts === undefined ? null : field('effort', t('effortLabel'),
          h('select', { id: `${id}-effort`, className: 'rv-select', value: effort, disabled, onChange: (event) => chooseEffort(event.target.value) },
            efforts.map((option) => h('option', { key: option.value || 'default', value: option.value }, option.label))),
          t('effortHint')),
        field('steps', t('stepsLabel'),
          h('div', { className: 'rv-row' },
            h('input', {
              id: `${id}-steps`, className: 'rv-number', type: 'number', inputMode: 'numeric', min: MIN_STEPS, max: MAX_STEPS, step: 1,
              value: typed, disabled, 'aria-invalid': invalid ? 'true' : undefined,
              onChange: (event) => { setDraft(event.target.value); setInvalid(false); setNote('') },
              onBlur: commitSteps,
              onKeyDown: (event) => { if (event.key === 'Enter') commitSteps() },
            }),
            h('span', { className: 'rv-hint' }, t('stepsUnit'))),
          invalid ? t('stepsInvalid', { min: MIN_STEPS, max: MAX_STEPS }) : t('stepsHint')),
        field('stall', t('stallLabel'),
          h('div', { className: 'rv-row' },
            h('input', {
              id: `${id}-stall`, className: 'rv-number', type: 'number', inputMode: 'numeric', min: 0, max: MAX_STALL, step: 1,
              value: typedStall, disabled, 'aria-invalid': stallInvalid ? 'true' : undefined,
              onChange: (event) => { setStallDraft(event.target.value); setStallInvalid(false); setNote('') },
              onBlur: commitStall,
              onKeyDown: (event) => { if (event.key === 'Enter') commitStall() },
            }),
            h('span', { className: 'rv-hint' }, t('stallUnit'))),
          stallInvalid ? t('stallInvalid', { min: MIN_STALL, max: MAX_STALL }) : t('stallHint')),
        h('p', { className: 'rv-note', role: 'status' }, pending !== null ? t('saving') : note === 'saved' ? t('saved') : note === 'failed' ? t('saveFailed') : !state.writable ? t('readOnly') : ''))
    }

    // The glyph of the row in the slash menu: DSH's magnifying glass with a check mark in it. DSH's icon set has the magnifier and the check
    // but not the two together, so it is drawn here the way DSH draws its own icons: a 16 by 16 grid, no fill, one thin line (the weight of
    // its "regular" icons) in the colour of the text, so it follows the theme and the state of the row. The lens and the handle are the size
    // and the place of DSH's own magnifier; the check is the shape of DSH's own check, smaller.
    const GLYPH = {
      stroke: 1,
      lens: { cx: 6.59, cy: 6.49, r: 5.37 },
      handle: 'M10.3 10.39L14.78 14.87',
      check: 'M3.94 6.82L5.44 8.32C5.62 8.5 5.93 8.49 6.11 8.3L9.23 4.75',
    }
    /** What the menu draws at the start of the row, as it draws the icons of DSH: `<ReviewIcon size={14} />`. */
    function ReviewIcon(props) {
      const wanted = props === undefined || props === null ? undefined : props.size
      const size = Number.isFinite(wanted) && wanted > 0 ? wanted : 14
      const className = props === undefined || props === null ? undefined : props.className
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', strokeWidth: GLYPH.stroke, className, 'aria-hidden': 'true', 'data-icon': 'vocllum-review' },
        h('circle', { cx: GLYPH.lens.cx, cy: GLYPH.lens.cy, r: GLYPH.lens.r, stroke: 'currentColor' }),
        h('path', { d: GLYPH.handle, stroke: 'currentColor' }),
        h('path', { d: GLYPH.check, stroke: 'currentColor' }))
    }

    /**
     * Put `make(original, isLive)`'s function in place of `target[method]`, as a property of the object itself that shadows
     * the class's. Returns what undoes it, or undefined when there is no such method. Undoing puts the object back as it
     * was. A wrapper someone put on top afterwards keeps this one in its chain, so then undoing only switches this one
     * off: `isLive()` turns false and `make`'s function is to pass everything through.
     */
    function shadow(target, method, make) {
      const original = target === undefined || target === null ? undefined : target[method]
      if (typeof original !== 'function') return undefined
      let live = true
      const wrapped = make(original, () => live)
      target[method] = wrapped
      return () => {
        live = false
        if (target[method] !== wrapped) return
        // Back to the class's own method; or, when something had been put on the object before, to that.
        delete target[method]
        if (target[method] !== original) target[method] = original
      }
    }

    /**
     * Give one command the row DSH gives its own commands in the slash menu: an icon, a title, a description, and the title
     * as a way to find and to type the command. DSH does that only for its built-in commands and has no way for a plugin's
     * command to ask for it, so two of the menu's methods are wrapped, on the service and on its command directory (the
     * slash source and the composer look them up on those objects every time):
     *   - `candidates`, the rows of the menu: the one row is edited. DSH filters the rows by name and title before this
     *     sees them and knows no title for this command, so when the text typed matches the title but the filter has
     *     dropped the row, the row is taken from a second ask for the name and the lot is ranked again by DSH's own
     *     ranking;
     *   - `resolve`, which turns what was typed after the slash into a command: the title, in either language, names the
     *     command, as `/压缩` names `/compact`. What is sent to the host is still the command's own name.
     * A row that already has an icon is left alone, so an official way, if DSH adds one, wins. Whatever fails, the menu
     * and the lookup answer as they would have without this; an error of their own is not caught. The command is never
     * touched. Returns what undoes it all.
     */
    function installMenuFace(commandUi, face) {
      const dress = (row) => {
        if (row === null || typeof row !== 'object' || row.name !== face.name || row.icon !== undefined) return row
        return { ...row, label: face.label(), description: face.description(), icon: face.icon }
      }
      const undo = []
      const menu = shadow(commandUi, 'candidates', (original, isLive) => async function (session, request) {
        const rows = await original.call(commandUi, session, request)
        if (!isLive() || !Array.isArray(rows)) return rows
        try {
          const dressed = rows.map(dress)
          const query = request !== null && typeof request === 'object' && typeof request.query === 'string' ? request.query : ''
          if (query === '' || face.rank === undefined || dressed.some((row) => row !== null && typeof row === 'object' && row.name === face.name)) return dressed
          if (face.rank([{ name: face.name, label: face.label() }], query).length === 0) return dressed
          // The title matches and the menu left the row out: the row is as the menu makes it for the name, with the title.
          const named = await original.call(commandUi, session, { ...request, query: face.name })
          const mine = Array.isArray(named) ? named.find((row) => row !== null && typeof row === 'object' && row.name === face.name) : undefined
          return mine === undefined ? dressed : face.rank([...dressed, dress(mine)], query)
        } catch (error) {
          console.warn('[dsh-review] /review keeps a plain row in this slash menu: ' + (error instanceof Error ? error.message : String(error)))
          return rows
        }
      })
      if (menu === undefined) {
        console.warn('[dsh-review] /review keeps a plain row in the slash menu: the menu is not built the way this plugin expects (the command itself works)')
        return () => {}
      }
      undo.push(menu)
      const lookup = shadow(commandUi.directory, 'resolve', (original, isLive) => function (sessionId, name) {
        const found = original.call(this, sessionId, name)
        if (found !== undefined || !isLive() || typeof name !== 'string' || !face.spellings.includes(name)) return found
        return original.call(this, sessionId, face.name)
      })
      if (lookup === undefined) console.warn('[dsh-review] the title of /review finds the row but does not run it when typed: the menu is not built the way this plugin expects (/review itself works)')
      else undo.push(lookup)
      return () => { for (const dispose of undo.reverse()) dispose() }
    }

    /** Offer the menu row once the menu service exists; the settings page does not wait for it (that is what `ctx.inject` is for). */
    function offerMenuFace(ctx) {
      const translate = ctx.locale.bind(NS)
      ctx.inject(['commandUi'], (scope) => {
        const face = {
          name: COMMAND,
          icon: ReviewIcon,
          rank,
          label: () => translate('commandLabel'),
          description: () => translate('commandDescription'),
          // Both languages whatever the one in use, as DSH accepts both spellings of its own commands.
          spellings: [en.commandLabel, zh.commandLabel],
        }
        scope.effect(() => installMenuFace(scope.get('commandUi'), face), 'review: menu row')
      })
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.session'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'review: dictionaries')
        const load = async () => {
          const response = await ctx.remote.session.modelCatalog()
          if (!response || !response.ok) throw new Error('the model catalogue could not be read')
          const { groups, failures } = response.value
          return { groups: Array.isArray(groups) ? groups : [], partial: Array.isArray(failures) && failures.length > 0 }
        }
        function ReviewSettings(props) {
          const t = typeof props.t === 'function' ? props.t : (key, params) => fill(en[key] === undefined ? key : en[key], params)
          // The page asks for the one-liner when it has no description to show, and for the form on the row's own page.
          if (props.view !== 'page') return h('span', null, t('summary'))
          return h(Page, { t, form: props.form, load })
        }
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: ROW_KEY, locale: NS }, ReviewSettings))
        // Last, and on its own: whatever goes wrong with the menu row must not take the settings page with it.
        try { offerMenuFace(ctx) } catch (error) { console.warn('[dsh-review] /review keeps a plain row in the slash menu: ' + (error instanceof Error ? error.message : String(error))) }
      },
    }
  },
})
