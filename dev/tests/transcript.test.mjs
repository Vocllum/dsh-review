// Turning the author's history into what a reviewer needs: the requests, the author's closing words, and a
// ledger of what it did. The messages here have the shape `session.deriveMessages()` gives (frozen, in model
// order), so a module that mutated its input, or leaned on a field that is not there, fails these tests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  REVIEW_SOURCE_KIND, analyze, claimedText, deriveFacts, isVerifyCommand, parseExit, renderLedger, selectWindow, summarizeRound,
} from '../../host/transcript.js'

// ------------------------------------------------------------------ fixtures

let serial = 0
const nextId = (prefix) => `${prefix}-${(serial += 1)}`

const text = (value) => ({ type: 'text', text: value })
const thought = (value) => ({ type: 'reasoning', text: value })
const toolCall = (name, args, id = nextId('call')) => ({
  type: 'tool-call', id, name, arguments: typeof args === 'string' ? args : JSON.stringify(args),
})

/** A message the human typed. */
const human = (value, extra = []) => ({ id: nextId('msg'), role: 'user', content: [text(value), ...extra], source: { kind: 'user' } })
/** A user-role message some producer other than the human put into the history. */
const injected = (source, value = 'injected context') => ({ id: nextId('msg'), role: 'user', content: [text(value)], source })
const system = (value, role = 'system') => ({ id: nextId('msg'), role, content: [text(value)], source: { kind: 'system-prompt' } })
const model = (...content) => ({ id: nextId('msg'), role: 'assistant', content, source: { kind: 'model', provider: 'p', model: 'm' } })
const answer = (call, value, isError = false) => ({
  id: nextId('msg'),
  role: 'tool',
  toolCallId: call.id,
  content: [text(value)],
  source: { kind: 'tool', callId: call.id },
  ...(isError ? { isError: true } : {}),
})
const notice = (summary, extra = {}, value = 'The independent review found these problems: ...') =>
  injected({ kind: REVIEW_SOURCE_KIND, form: 'notice', summary, ...extra }, value)

/**
 * One tool call by the author and, unless `reply` is undefined, the tool's answer; the messages come back
 * in history order, ready to spread into `history()`.
 */
function act(name, args, reply, { isError = false, before = [] } = {}) {
  const call = toolCall(name, args)
  return reply === undefined ? [model(...before, call)] : [model(...before, call), answer(call, reply, isError)]
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const inner of Object.values(value)) deepFreeze(inner)
  }
  return value
}
const history = (...messages) => deepFreeze(messages.flat())

/** The one round of a history that starts with a human prompt. */
const roundOf = (...messages) => analyze(history(human('go'), ...messages)).rounds[0]
const summaryOf = (...messages) => summarizeRound(roundOf(...messages))

const PASSED = 'ℹ tests 3\nℹ pass 3\nℹ fail 0'
const failed = (code = 1) => `not ok 1 - the thing\n  expected 1, got 2\n[exit code: ${code}]`

// ------------------------------------------------------------------ rounds

test('the notice kind is the one this plugin delivers', () => {
  assert.equal(REVIEW_SOURCE_KIND, 'dsh-review')
})

test('a round starts at each human prompt and holds what the author said and did until the next one', () => {
  const analysis = analyze(history(
    human('first request'),
    model(text('looking around')),
    ...act('bash', { command: 'ls' }, 'a.js\nb.js'),
    model(text('first one is done')),
    human('second request'),
    model(text('on it')),
  ))
  assert.equal(analysis.rounds.length, 2)
  const [first, second] = analysis.rounds
  assert.deepEqual([first.index, first.kind, first.request, first.attachments], [1, 'request', 'first request', []])
  assert.deepEqual([second.index, second.kind, second.request], [2, 'request', 'second request'])
  assert.deepEqual(first.steps.map((step) => step.type), ['say', 'call', 'say'])
  assert.equal(first.steps[0].text, 'looking around')
  assert.equal(first.steps[1].name, 'bash')
  assert.deepEqual(first.steps[1].args, { command: 'ls' })
  assert.deepEqual(first.steps[1].result, { isError: false, text: 'a.js\nb.js' })
  assert.equal(first.steps[2].text, 'first one is done')
  assert.deepEqual(second.steps.map((step) => step.text), ['on it'])
})

test('tool results, assistant text and tool calls never start a round', () => {
  const analysis = analyze(history(
    human('only request'),
    ...act('read', { file_path: 'a.js' }, 'text'),
    ...act('bash', { command: 'ls' }, 'x'),
    model(text('one'), text('two')),
    model(text('three')),
  ))
  assert.equal(analysis.rounds.length, 1)
  assert.equal(analysis.rounds[0].steps.length, 5)
})

test('what the harness injects as a user message is not a human request and starts no round', () => {
  const kinds = [
    { kind: 'compact-checkpoint' },
    { kind: 'skill-invocation', name: 'some-skill' },
    { kind: 'skill-invocation' },
    { kind: 'subagent-settled' },
    { kind: 'working-directory' },
    { kind: 'user-approval' },
    { kind: 'repeat-tool-reminder' },
    { kind: 'goal' },
    { kind: 'team-message' },
    { kind: 'webhook' },
    { kind: 'agent-message' },
    { kind: 'something-new-and-unknown' },
    {},
    undefined,
  ]
  for (const source of kinds) {
    const label = JSON.stringify(source)
    const sentinel = `INJECTED-${label}`
    const during = analyze(history(human('real request'), injected(source, sentinel), model(text('carrying on'))))
    assert.equal(during.rounds.length, 1, `after a request: ${label}`)
    assert.equal(during.rounds[0].request, 'real request', label)
    assert.ok(!JSON.stringify(during.rounds).includes('INJECTED-'), `${label} does not leak into the round`)
    assert.deepEqual(during.rounds[0].steps.map((step) => step.text), ['carrying on'], `the author's words stay in the round: ${label}`)

    const before = analyze(history(injected(source, sentinel), model(text('hmm'))))
    // A compaction checkpoint is the one injected message that something can legitimately follow: the work of a
    // compacted session (see the carried-round tests below).
    assert.equal(before.rounds.length, source?.kind === 'compact-checkpoint' ? 1 : 0, `before any request: ${label}`)
    assert.ok(before.rounds.every((round) => round.kind === 'carried'), `nothing but carried work: ${label}`)
  }
})

test('system and developer messages are ignored wherever they stand', () => {
  const plain = [
    human('request one'),
    ...act('bash', { command: 'ls' }, 'out'),
    model(text('done')),
    human('request two'),
    model(text('also done')),
  ]
  const noisy = [
    system('SYSTEM-SENTINEL you are an agent'),
    human('request one'),
    system('SYSTEM-SENTINEL again', 'developer'),
    ...act('bash', { command: 'ls' }, 'out'),
    system('SYSTEM-SENTINEL tools changed', 'developer'),
    model(text('done')),
    system('SYSTEM-SENTINEL', 'developer'),
    human('request two'),
    model(text('also done')),
    system('SYSTEM-SENTINEL last', 'system'),
  ]
  const expected = analyze(history(plain))
  const actual = analyze(history(noisy))
  assert.deepEqual(actual.rounds.map((round) => round.request), ['request one', 'request two'])
  assert.deepEqual(actual.rounds.map((round) => round.steps.length), expected.rounds.map((round) => round.steps.length))
  assert.ok(!JSON.stringify(actual).includes('SYSTEM-SENTINEL'))
})

test('whatever comes before the first human prompt belongs to no round', () => {
  const analysis = analyze(history(
    model(text('stray words')),
    ...act('bash', { command: 'ls' }, 'stray output'),
    human('the request'),
    model(text('real work')),
  ))
  assert.equal(analysis.rounds.length, 1)
  assert.equal(analysis.rounds[0].request, 'the request')
  assert.deepEqual(analysis.rounds[0].steps.map((step) => step.text), ['real work'])
  assert.ok(!JSON.stringify(analysis).includes('stray'))
})

test('the text blocks of a prompt are joined by line, and images and files are listed beside it', () => {
  const prompt = {
    id: nextId('msg'),
    role: 'user',
    source: { kind: 'user' },
    content: [text('look at this'), { type: 'image', url: 'x.png' }, text('and this'), { type: 'file', name: 'a.txt' }, { type: 'image', url: 'y.png' }],
  }
  const [round] = analyze(history(prompt)).rounds
  assert.equal(round.request, 'look at this\nand this')
  assert.deepEqual(round.attachments, ['image', 'file', 'image'])
})

test('a prompt that is only an image still starts a round, with an empty request', () => {
  const prompt = { id: nextId('msg'), role: 'user', source: { kind: 'user' }, content: [{ type: 'image', url: 'x.png' }] }
  const { rounds } = analyze(history(prompt, model(text('I see it'))))
  assert.equal(rounds.length, 1)
  assert.equal(rounds[0].request, '')
  assert.deepEqual(rounds[0].attachments, ['image'])
})

test('rounds are numbered from 1 in the order they happened', () => {
  const { rounds } = analyze(history(human('a'), human('b'), human('c')))
  assert.deepEqual(rounds.map((round) => round.index), [1, 2, 3])
  assert.deepEqual(rounds.map((round) => round.steps), [[], [], []])
})

test('a history that is not a list is an empty analysis, not an error', () => {
  const empty = { rounds: [], skills: [], previousReview: undefined, compacted: false, priorContext: '' }
  for (const input of [undefined, null, 'text', 42, {}, []]) assert.deepEqual(analyze(input), empty, JSON.stringify(input))
})

// ------------------------------------------------------------------ earlier reviews

test('a delivered review starts a round of its own, so that the response to it can be reviewed', () => {
  const review = { verdict: 'changes', findings: [{ title: 'off by one' }] }
  const analysis = analyze(history(
    human('add the feature'),
    ...act('write', { file_path: 'a.js', content: 'x' }, 'ok'),
    model(text('feature added')),
    notice('2 findings: off by one, missing test', { review }, 'FULL-REVIEW-TEXT-SENTINEL'),
    ...act('edit', { file_path: 'a.js', old_string: 'x', new_string: 'y' }, 'ok'),
    model(text('fixed both')),
  ))
  assert.equal(analysis.rounds.length, 2)
  const [work, followup] = analysis.rounds
  assert.equal(work.kind, 'request')
  assert.equal(followup.kind, 'review-followup')
  assert.equal(followup.index, 2)
  assert.equal(followup.request, '2 findings: off by one, missing test')
  assert.deepEqual(followup.attachments, [])
  assert.deepEqual(followup.steps.map((step) => step.type), ['call', 'say'], 'the author\'s response belongs to the follow-up round')
  assert.deepEqual(work.steps.map((step) => step.type), ['call', 'say'], 'and what came before stays in the first')
  assert.deepEqual(analysis.previousReview, { summary: '2 findings: off by one, missing test', review })
  assert.ok(!JSON.stringify(analysis).includes('FULL-REVIEW-TEXT-SENTINEL'), 'only the summary travels, not the notice text')
})

test('the latest review is the previous one', () => {
  const { previousReview, rounds } = analyze(history(
    human('work'),
    notice('first review', { review: { n: 1 } }),
    model(text('response')),
    notice('second review', { review: { n: 2 } }),
  ))
  assert.deepEqual(previousReview, { summary: 'second review', review: { n: 2 } })
  assert.deepEqual(rounds.map((round) => round.kind), ['request', 'review-followup', 'review-followup'])
  assert.deepEqual(rounds.map((round) => round.request), ['work', 'first review', 'second review'])
})

test('without a delivered review there is no previous review', () => {
  assert.equal(analyze(history(human('work'), model(text('done')))).previousReview, undefined)
})

test('a notice without a summary gets a default request, and a review that is not an object is dropped', () => {
  const bare = analyze(history(human('work'), injected({ kind: REVIEW_SOURCE_KIND, form: 'notice' })))
  assert.equal(bare.rounds[1].request, 'Independent review delivered')
  assert.deepEqual(bare.previousReview, { summary: '', review: undefined })

  for (const review of ['a string', 42, null, undefined]) {
    const odd = analyze(history(human('work'), notice('summary', { review })))
    assert.equal(odd.previousReview.review, undefined, JSON.stringify(review))
    assert.equal(odd.previousReview.summary, 'summary')
  }
})

test('a review notice that is not a user message starts nothing', () => {
  const asDeveloper = { id: nextId('msg'), role: 'developer', content: [text('x')], source: { kind: REVIEW_SOURCE_KIND, summary: 's' } }
  const analysis = analyze(history(human('work'), asDeveloper))
  assert.equal(analysis.rounds.length, 1)
  assert.equal(analysis.previousReview, undefined)
})

// ------------------------------------------------------------------ compaction and skills

test('a compaction checkpoint is remembered, and starts no round', () => {
  const analysis = analyze(history(
    injected({ kind: 'compact-checkpoint' }, 'Summary of earlier work: the user wanted a parser.'),
    human('now add tests'),
    model(text('adding')),
  ))
  assert.equal(analysis.compacted, true)
  assert.equal(analysis.priorContext, 'Summary of earlier work: the user wanted a parser.')
  assert.equal(analysis.rounds.length, 1)
  assert.equal(analysis.rounds[0].request, 'now add tests')
})

test('with a compaction in the middle, the later checkpoint is the context that counts, and the round carries on', () => {
  const analysis = analyze(history(
    human('first'),
    model(text('one')),
    injected({ kind: 'compact-checkpoint' }, 'older summary'),
    model(text('two')),
    injected({ kind: 'compaction-summary' }, 'newer summary'),
  ))
  assert.equal(analysis.compacted, true)
  assert.equal(analysis.priorContext, 'newer summary')
  assert.equal(analysis.rounds.length, 1, 'a compaction is no new request')
  assert.deepEqual(analysis.rounds[0].steps.map((step) => step.text), ['one', 'two'])
})

// ------------------------------------------------------------------ compacted sessions
//
// Compaction folds the older history, the user's own messages included, into one checkpoint message. What the author
// does after it has no user message in front of it any more, and that is the work a review is about.

/** A checkpoint as the runtime writes it into the derived history: a user-role message whose source carries the compaction id. */
const checkpoint = (summary = 'Primary Request and Intent: the user wanted a parser.') =>
  injected({ kind: 'compact-checkpoint', compactionId: 'cmp-1' }, summary)

test('work after a checkpoint, with no user message in front of it, is a carried round', () => {
  const [edit, patched] = [toolCall('edit', { file_path: 'src/a.js' }), toolCall('bash', { command: 'npm test' })]
  const analysis = analyze(history(
    checkpoint(),
    model(text('Adding the parser.'), edit),
    answer(edit, 'ok'),
    model(patched),
    answer(patched, 'all green'),
    model(text('Done: parser added, tests pass.')),
  ))
  assert.equal(analysis.compacted, true)
  assert.equal(analysis.rounds.length, 1)
  const [round] = analysis.rounds
  assert.equal(round.kind, 'carried')
  assert.equal(round.index, 1)
  assert.equal(round.request, '', 'the user\'s words are gone: nothing is invented in their place')
  assert.deepEqual(round.steps.map((step) => step.type), ['say', 'call', 'call', 'say'])
  const summary = summarizeRound(round)
  assert.deepEqual(summary.edits.map((entry) => entry.path), ['src/a.js'])
  assert.equal(summary.shell.length, 1)
  assert.equal(summary.finalText, 'Done: parser added, tests pass.')
})

test('a checkpoint that nothing followed, or that a real request followed at once, leaves no carried round', () => {
  assert.deepEqual(analyze(history(checkpoint())).rounds, [])
  const answered = analyze(history(checkpoint(), human('now add tests'), model(text('adding'))))
  assert.deepEqual(answered.rounds.map((round) => round.kind), ['request'])
  assert.equal(answered.rounds[0].index, 1, 'the empty carried round does not take a number')
})

test('a request after carried work is the next round, numbered in order', () => {
  const analysis = analyze(history(
    checkpoint(),
    model(text('still working on the parser')),
    human('and now the docs'),
    model(text('writing docs')),
  ))
  assert.deepEqual(analysis.rounds.map((round) => [round.index, round.kind]), [[1, 'carried'], [2, 'request']])
})

test('a review delivered into a compacted session starts its own round after the carried one', () => {
  const analysis = analyze(history(
    checkpoint(),
    model(text('the parser is in')),
    notice('Review: changes requested — 1 high', { review: { verdict: 'changes-requested' } }),
    model(text('fixing the finding')),
  ))
  assert.deepEqual(analysis.rounds.map((round) => round.kind), ['carried', 'review-followup'])
  assert.equal(analysis.previousReview.summary, 'Review: changes requested — 1 high')
})

test('a second checkpoint in the middle of carried work continues that round and replaces the context', () => {
  const analysis = analyze(history(
    checkpoint('older summary'),
    model(text('one')),
    injected({ kind: 'compact-checkpoint', compactionId: 'cmp-2' }, 'newer summary'),
    model(text('two')),
  ))
  assert.equal(analysis.priorContext, 'newer summary')
  assert.equal(analysis.rounds.length, 1)
  assert.deepEqual(analysis.rounds[0].steps.map((step) => step.text), ['one', 'two'])
})

test('selectWindow keeps a carried round like any other', () => {
  const analysis = analyze(history(checkpoint(), model(text('a')), human('next'), model(text('b'))))
  assert.deepEqual(selectWindow(analysis.rounds, 1).rounds.map((round) => round.kind), ['request'])
  assert.deepEqual(selectWindow(analysis.rounds, 2).rounds.map((round) => round.kind), ['carried', 'request'])
})

test('without a compaction nothing is marked compacted', () => {
  const analysis = analyze(history(human('x')))
  assert.equal(analysis.compacted, false)
  assert.equal(analysis.priorContext, '')
})

test('skills are collected from skill invocations and from calls to the skill tool, once each', () => {
  const analysis = analyze(history(
    injected({ kind: 'skill-invocation', name: 'alpha', form: 'instructions' }, 'alpha instructions'),
    human('use skills'),
    ...act('skill', { name: 'beta' }, 'loaded'),
    ...act('skill', { name: 'alpha' }, 'loaded again'),
    injected({ kind: 'skill-invocation', name: 'beta' }, 'beta instructions'),
    injected({ kind: 'skill-invocation', name: 'gamma' }, 'gamma instructions'),
    ...act('skill', { name: 42 }, 'bad name'),
    ...act('skill', {}, 'no name'),
    ...act('skill', '{broken', 'unparseable'),
  ))
  assert.deepEqual(analysis.skills, ['alpha', 'beta', 'gamma'])
  assert.equal(analysis.rounds.length, 1)
  assert.ok(!JSON.stringify(analysis.rounds).includes('instructions'), 'the instructions are not part of any round')
})

// ------------------------------------------------------------------ calls and their results

test('a result is matched to its call by id, whatever order they come back in', () => {
  const first = toolCall('bash', { command: 'one' }, 'call-one')
  const second = toolCall('bash', { command: 'two' }, 'call-two')
  const third = toolCall('read', { file_path: 'three.js' }, 'call-three')
  const { rounds } = analyze(history(
    human('go'),
    model(first, second, third),
    answer(third, 'third result'),
    answer(first, 'first result'),
    answer(second, 'second result', true),
  ))
  const calls = rounds[0].steps
  assert.deepEqual(calls.map((call) => call.id), ['call-one', 'call-two', 'call-three'])
  assert.deepEqual(calls.map((call) => call.result), [
    { isError: false, text: 'first result' },
    { isError: true, text: 'second result' },
    { isError: false, text: 'third result' },
  ])
})

test('a call whose result never arrived keeps an empty result', () => {
  const { rounds } = analyze(history(human('go'), ...act('bash', { command: 'sleep 100' }, undefined)))
  const [call] = rounds[0].steps
  assert.equal(call.type, 'call')
  assert.equal(call.result, undefined)
  assert.deepEqual(call.args, { command: 'sleep 100' })
})

test('a result for a call nobody made is ignored', () => {
  const stranger = toolCall('bash', { command: 'x' }, 'nobody')
  const { rounds } = analyze(history(human('go'), ...act('read', { file_path: 'a' }, 'ok'), answer(stranger, 'orphan')))
  assert.equal(rounds[0].steps.length, 1)
  assert.ok(!JSON.stringify(rounds).includes('orphan'))
})

test('a result is the text blocks of the tool message, joined by line, and nothing else', () => {
  const call = toolCall('bash', { command: 'x' })
  const multi = { id: nextId('msg'), role: 'tool', toolCallId: call.id, source: { kind: 'tool', callId: call.id }, content: [text('part one'), { type: 'image', url: 'x' }, text('part two')] }
  const { rounds } = analyze(history(human('go'), model(call), multi))
  assert.deepEqual(rounds[0].steps[0].result, { isError: false, text: 'part one\npart two' })
})

test('only isError set to true marks a result as an error', () => {
  const call = toolCall('bash', { command: 'x' })
  const lax = { id: nextId('msg'), role: 'tool', toolCallId: call.id, source: { kind: 'tool', callId: call.id }, content: [text('r')], isError: 'yes' }
  assert.equal(analyze(history(human('go'), model(call), lax)).rounds[0].steps[0].result.isError, false)
})

test('a result belongs to its call even when it arrives after the next prompt', () => {
  const call = toolCall('bash', { command: 'slow' }, 'slow-call')
  const { rounds } = analyze(history(human('first'), model(call), human('second'), answer(call, 'finally')))
  assert.equal(rounds[0].steps[0].result.text, 'finally')
  assert.equal(rounds[1].steps.length, 0)
})

test('the same call id used again later pairs each result with the call just before it', () => {
  const one = toolCall('bash', { command: 'one' }, 'call_0')
  const two = toolCall('bash', { command: 'two' }, 'call_0')
  const { rounds } = analyze(history(human('go'), model(one), answer(one, 'first'), model(two), answer(two, 'second')))
  assert.deepEqual(rounds[0].steps.map((step) => step.result.text), ['first', 'second'])
})

test('tool-call arguments that are not a JSON object come out as an empty object, and nothing breaks', () => {
  for (const raw of ['', '   ', '{', '{"command":', '{bad json}', 'null', '[1,2]', '"text"', '42', 'true', undefined, null]) {
    const call = { type: 'tool-call', id: nextId('call'), name: 'bash', arguments: raw }
    const { rounds } = analyze(history(human('go'), model(call), answer(call, 'out')))
    const [step] = rounds[0].steps
    assert.deepEqual(step.args, {}, `arguments ${JSON.stringify(raw)}`)
    assert.equal(step.name, 'bash')
    assert.equal(step.result.text, 'out')
    const summary = summarizeRound(rounds[0])
    assert.equal(summary.shell[0].command, '', 'a command that cannot be read is an empty one')
    assert.ok(Array.isArray(renderLedger(rounds[0])))
    assert.equal(deriveFacts(rounds).commandCount, 1)
  }
})

test('tool-call arguments that arrive already as an object are used as they are', () => {
  const call = { type: 'tool-call', id: nextId('call'), name: 'bash', arguments: { command: 'ls' } }
  const { rounds } = analyze(history(human('go'), model(call)))
  assert.deepEqual(rounds[0].steps[0].args, { command: 'ls' })
})

test('a call whose arguments are broken still shows in the ledger, with what is known of it', () => {
  const round = roundOf(...act('edit', '{ "file_path": "a.js", oops', 'ok'), ...act('bash', '', 'fine'))
  const lines = renderLedger(round)
  assert.equal(lines.length, 2)
  assert.match(lines[0], /^1\. edit \(path unknown\) ✓$/)
  assert.match(lines[1], /^2\. \$ {2}→ exit 0$/)
})

// ------------------------------------------------------------------ the author's words

test('the author\'s text and tool calls keep their order, and blank text is skipped', () => {
  const { rounds } = analyze(history(
    human('go'),
    model(text('before'), toolCall('read', { file_path: 'a' }), text('   \n '), text(''), text('after')),
  ))
  assert.deepEqual(rounds[0].steps.map((step) => step.type === 'say' ? step.text : step.name), ['before', 'read', 'after'])
})

test('a text block with no text, or other malformed blocks, do not break the analysis', () => {
  const messages = history(
    human('go'),
    model({ type: 'text' }, { type: 'text', text: null }, { type: 'text', text: 42 }, null, undefined, 'stray', { type: 'mystery' }, text('still here')),
  )
  const { rounds } = analyze(messages)
  assert.deepEqual(rounds[0].steps.map((step) => step.text), ['still here'])
})

test('a message without content is skipped without a fuss', () => {
  const bare = { id: nextId('msg'), role: 'assistant', source: { kind: 'model' } }
  const prompt = { id: nextId('msg'), role: 'user', source: { kind: 'user' } }
  const { rounds } = analyze(history(prompt, bare, model(text('ok'))))
  assert.equal(rounds.length, 1)
  assert.equal(rounds[0].request, '')
  assert.deepEqual(rounds[0].steps.map((step) => step.text), ['ok'])
})

test('reasoning never shows up in anything derived from the history', () => {
  const SECRET = 'PRIVATE-REASONING-SENTINEL'
  const messages = history(
    human('add the feature'),
    model(thought(`${SECRET} first thoughts`), text('I will start'), thought(`${SECRET} more`)),
    ...act('write', { file_path: 'a.js', content: 'x' }, 'ok', { before: [thought(`${SECRET} before the call`)] }),
    ...act('bash', { command: 'node --test' }, failed(1), { before: [thought(`${SECRET} planning the test`)] }),
    model(thought(`${SECRET} checking`), text('All done, tests pass.'), thought(`${SECRET} after the closing words`)),
    notice('review summary'),
    model(thought(`${SECRET} on the review`), text('Fixed.'), thought(SECRET)),
  )
  const analysis = analyze(messages)
  const selected = selectWindow(analysis.rounds, 5)
  const facts = deriveFacts(selected.rounds)
  const everything = JSON.stringify({
    analysis,
    selected,
    facts,
    summaries: selected.rounds.map((round) => summarizeRound(round)),
    ledgers: selected.rounds.map((round) => renderLedger(round)),
    claims: selected.rounds.map((round) => claimedText(summarizeRound(round), 5000)),
  })
  assert.ok(everything.includes('All done, tests pass.'), 'sanity: the visible words are there')
  assert.ok(!everything.includes(SECRET), 'the reasoning is not')
  assert.equal(claimedText(summarizeRound(analysis.rounds[0]), 5000), 'All done, tests pass.', 'reasoning after the closing words is not part of them')
  assert.equal(claimedText(summarizeRound(analysis.rounds[1]), 5000), 'Fixed.')
})

// ------------------------------------------------------------------ selectWindow

const requests = (n) => Array.from({ length: n }, (_, i) => ({ index: i + 1, kind: 'request' }))

test('the window is the newest rounds, as many as asked for, and says how many it left out', () => {
  const rounds = requests(5)
  const two = selectWindow(rounds, 2)
  assert.deepEqual(two.rounds.map((round) => round.index), [4, 5])
  assert.equal(two.omitted, 3)
  const one = selectWindow(rounds, 1)
  assert.deepEqual(one.rounds.map((round) => round.index), [5])
  assert.equal(one.omitted, 4)
  assert.equal(two.rounds[0], rounds[3], 'the rounds themselves, not copies')
})

test('asking for as many rounds as there are, or more, gives all of them', () => {
  const rounds = requests(3)
  for (const turns of [3, 4, 10, 1000, Number.POSITIVE_INFINITY]) {
    const window = selectWindow(rounds, turns)
    assert.equal(window.rounds.length, 3, `turns ${turns}`)
    assert.equal(window.omitted, 0, `turns ${turns}`)
  }
})

test('the newest round is in the window whatever the turn count says', () => {
  const rounds = requests(4)
  for (const turns of [0, -1, -100, 0.4, Number.NaN, undefined, null, 'x']) {
    const window = selectWindow(rounds, turns)
    assert.equal(window.rounds.at(-1), rounds[3], `turns ${String(turns)}`)
    assert.equal(window.rounds.length, 1, `turns ${String(turns)}`)
    assert.equal(window.omitted, 3, `turns ${String(turns)}`)
  }
})

test('a fractional turn count is a whole number of rounds', () => {
  const rounds = requests(6)
  const window = selectWindow(rounds, 2.5)
  assert.deepEqual(window.rounds.map((round) => round.index), [5, 6])
  assert.equal(window.omitted, 4)
})

test('with no rounds at all the window is empty and nothing is omitted', () => {
  assert.deepEqual(selectWindow([], 2), { rounds: [], omitted: 0 })
  assert.deepEqual(selectWindow([], 0), { rounds: [], omitted: 0 })
  assert.deepEqual(selectWindow([], undefined), { rounds: [], omitted: 0 })
})

test('with one round, that round is the window', () => {
  const rounds = requests(1)
  assert.deepEqual(selectWindow(rounds, 5), { rounds, omitted: 0 })
})

test('a window that would open on a review follow-up reaches back to the work it follows', () => {
  const rounds = [
    { index: 1, kind: 'request' },
    { index: 2, kind: 'request' },
    { index: 3, kind: 'review-followup' },
    { index: 4, kind: 'request' },
  ]
  const window = selectWindow(rounds, 2)
  assert.deepEqual(window.rounds.map((round) => round.index), [2, 3, 4], 'two rounds would open on follow-up 3, so request 2 comes too')
  assert.equal(window.omitted, 1)
})

test('turns count follow-up rounds as rounds, and the newest follow-up brings its request along', () => {
  const rounds = [
    { index: 1, kind: 'request' },
    { index: 2, kind: 'review-followup' },
    { index: 3, kind: 'request' },
    { index: 4, kind: 'review-followup' },
  ]
  const one = selectWindow(rounds, 1)
  assert.deepEqual(one.rounds.map((round) => round.index), [3, 4], 'the request that the follow-up follows')
  assert.equal(one.omitted, 2)
  const two = selectWindow(rounds, 2)
  assert.deepEqual(two.rounds.map((round) => round.index), [3, 4])
  const three = selectWindow(rounds, 3)
  assert.deepEqual(three.rounds.map((round) => round.index), [1, 2, 3, 4], 'starting on follow-up 2 reaches back to request 1')
  assert.equal(three.omitted, 0)
})

test('a run of follow-ups reaches back past all of them', () => {
  const rounds = [
    { index: 1, kind: 'request' },
    { index: 2, kind: 'request' },
    { index: 3, kind: 'review-followup' },
    { index: 4, kind: 'review-followup' },
    { index: 5, kind: 'review-followup' },
  ]
  const window = selectWindow(rounds, 1)
  assert.deepEqual(window.rounds.map((round) => round.index), [2, 3, 4, 5])
  assert.equal(window.omitted, 1)
})

test('a history that opens on follow-ups cannot reach back any further than its start', () => {
  const rounds = [
    { index: 1, kind: 'review-followup' },
    { index: 2, kind: 'review-followup' },
  ]
  const window = selectWindow(rounds, 1)
  assert.deepEqual(window.rounds.map((round) => round.index), [1, 2])
  assert.equal(window.omitted, 0)
})

test('selectWindow leaves the rounds it is given alone', () => {
  const rounds = deepFreeze(requests(4))
  assert.doesNotThrow(() => selectWindow(rounds, 2))
})

// ------------------------------------------------------------------ parseExit

const exitOf = (value) => {
  const { exitCode, signal, timedOut, background } = parseExit(value)
  return { exitCode, signal, timedOut, background }
}

test('a result with no marker is a clean exit', () => {
  assert.deepEqual(exitOf('all good\n'), { exitCode: 0, signal: undefined, timedOut: false, background: false })
  assert.deepEqual(exitOf(''), { exitCode: 0, signal: undefined, timedOut: false, background: false })
  assert.deepEqual(exitOf('(no output)'), { exitCode: 0, signal: undefined, timedOut: false, background: false })
})

test('a missing result reads as a clean exit too', () => {
  assert.equal(parseExit(undefined).exitCode, 0)
  assert.equal(parseExit(null).exitCode, 0)
  assert.equal(parseExit(undefined).timedOut, false)
})

test('an exit code marker gives the exit code', () => {
  for (const code of [1, 2, 7, 127, 130, 255, 1000]) {
    assert.deepEqual(exitOf(`output\n[exit code: ${code}]`), { exitCode: code, signal: undefined, timedOut: false, background: false }, `code ${code}`)
  }
})

test('an exit code marker after a stderr section is found, and so is one with nothing before it', () => {
  assert.equal(parseExit('out\n[stderr]\nboom: file missing\n[exit code: 2]').exitCode, 2)
  assert.equal(parseExit('[exit code: 9]').exitCode, 9)
  assert.equal(parseExit('out\n[exit code: 4]\n').exitCode, 4, 'a newline after the marker does not hide it')
  assert.equal(parseExit('out\r\n[exit code: 3]\r\n').exitCode, 3)
})

test('a signal marker gives the signal and no exit code', () => {
  assert.deepEqual(exitOf('partial\n[killed by signal: SIGKILL]'), { exitCode: null, signal: 'SIGKILL', timedOut: false, background: false })
  assert.deepEqual(exitOf('[killed by signal: SIGTERM]'), { exitCode: null, signal: 'SIGTERM', timedOut: false, background: false })
  assert.equal(parseExit('x\n[killed by signal: SIGSEGV]\n').signal, 'SIGSEGV')
})

test('a timeout marker is reported, with the exit status that came after it', () => {
  assert.equal(exitOf('so far\n[timed out after 5000ms]').timedOut, true)
  assert.equal(exitOf('so far\n[timed out after 5000ms]').exitCode, 0, 'a command that traps the signal and exits 0 still timed out')
  assert.deepEqual(exitOf('so far\n[timed out after 30000ms]\n[killed by signal: SIGTERM]'), { exitCode: null, signal: 'SIGTERM', timedOut: true, background: false })
  assert.deepEqual(exitOf('so far\n[timed out after 30000ms]\n[exit code: 124]'), { exitCode: 124, signal: undefined, timedOut: true, background: false })
})

test('a call moved to the background is reported as such, and is not a failure by itself', () => {
  const moved = exitOf('building...\n[still running after 10000ms; moved to background job job-42]')
  assert.deepEqual(moved, { exitCode: 0, signal: undefined, timedOut: false, background: true })
  assert.equal(exitOf('[still running after 5ms; moved to background job x]').background, true)
})

test('marker-like text in the output, away from the end, is just output', () => {
  assert.equal(parseExit('the docs say [exit code: 3] means failure\nbut this run was fine').exitCode, 0)
  assert.equal(parseExit('[exit code: 3] was printed first\nthen more output').exitCode, 0)
  assert.equal(parseExit('see [killed by signal: SIGKILL] in the manual\nok').signal, undefined)
  assert.equal(parseExit('see [killed by signal: SIGKILL] in the manual\nok').exitCode, 0)
  assert.equal(parseExit('result [exit code: 1]').exitCode, 0, 'a marker is on a line of its own')
})

test('a timeout or background marker inside a line of the output is just output too', () => {
  const grepped = [
    'grep -n marker dev/tests/transcript.test.mjs',
    `    ...act('bash', { command: 'sleep 99' }, 'tick\\n[timed out after 5000ms]'),`,
    `    ...act('bash', { command: 'serve' }, 'up\\n[still running after 10000ms; moved to background job j1]'),`,
    '',
  ].join('\n')
  assert.deepEqual(exitOf(grepped), { exitCode: 0, signal: undefined, timedOut: false, background: false })
  assert.equal(exitOf('the log says [timed out after 5000ms] twice [timed out after 5ms]\nfine').timedOut, false)
  assert.equal(exitOf('[timed out after 5000ms] first on its line, then more').timedOut, false)
  assert.equal(exitOf('so far\r\n[timed out after 5000ms]\r\n[exit code: 124]\r\n').timedOut, true, 'a real marker on its own line, whatever the line ends')
  assert.equal(exitOf('[timed out after 5000ms]').timedOut, true, 'and one that is the whole result')
})

test('a real marker at the end wins over marker-like text before it', () => {
  assert.equal(parseExit('[exit code: 5] was printed by the script\nmore\n[exit code: 1]').exitCode, 1)
  assert.equal(parseExit('[exit code: 5]\n[killed by signal: SIGINT]').signal, 'SIGINT')
})

test('the marker is found at the end of a very long result', () => {
  const long = `${'line of output\n'.repeat(20000)}[exit code: 17]`
  assert.equal(parseExit(long).exitCode, 17)
  assert.equal(parseExit('x'.repeat(100000)).exitCode, 0)
})

// ------------------------------------------------------------------ isVerifyCommand

test('test, type-check, lint and build runs are verification commands', () => {
  const verifying = [
    'npm test', 'npm run test', 'npm run test:unit', 'pnpm test', 'pnpm run test', 'yarn test', 'bun test',
    'npm run lint', 'npm run build', 'pnpm build', 'yarn lint', 'npm run typecheck', 'npm run type-check', 'npm run check',
    'npm run ci', 'npm run e2e', 'npm run coverage', 'npm run verify',
    'node --test', 'node --test dev/tests/', 'node --experimental-vm-modules --test', 'node --test-reporter=spec --test',
    'pytest', 'pytest -x tests/', 'python -m pytest', 'python3 -m pytest -q', 'python -m unittest discover', 'python3 -m mypy src', 'py.test', 'tox', 'nox -s tests',
    'cargo test', 'cargo test --release', 'cargo check', 'cargo clippy', 'cargo build',
    'go test ./...', 'go vet ./...', 'go build ./...',
    'make test', 'make check', 'make lint', 'make build', 'make all', 'just test', 'task build',
    'tsc', 'tsc --noEmit', 'npx tsc -p .', 'eslint .', 'npx eslint src', 'oxlint', 'biome check .', 'ruff check .', 'mypy .', 'pyright', 'flake8', 'pylint x', 'shellcheck a.sh', 'stylelint "**/*.css"',
    'vitest run', 'npx vitest', 'jest', 'npx jest --ci', 'mocha', 'playwright test', 'cypress run', 'karma start',
    'dotnet test', 'dotnet build', 'gradle test', './gradlew test', 'mvn test', 'mvn -q test', 'mvn verify', 'sbt test',
    'rspec', 'bundle exec rspec', 'phpunit', 'rake test', 'deno test', 'deno check x.ts', 'deno lint', 'swift test',
  ]
  for (const command of verifying) assert.equal(isVerifyCommand(command), true, command)
})

test('a verification command is recognised inside a longer command line', () => {
  for (const command of [
    'cd app && npm test', 'FOO=1 pytest -x', 'cd x; cargo test', 'npm test 2>&1 | tail -20', 'timeout 60 pytest',
    'sh -c "npm test"', 'git stash && node --test && git stash pop', 'source .venv/bin/activate && python -m pytest',
    'echo start\nnpm run build\necho end', 'NODE_ENV=test node --test dev/tests/',
  ]) assert.equal(isVerifyCommand(command), true, command)
})

test('everyday commands are not verification', () => {
  const ordinary = [
    'git status', 'git diff', 'git log --oneline', 'git add -A', 'git commit -m "wip"', 'ls', 'ls -la', 'cat package.json', 'echo hello', 'pwd',
    'cd dev', 'mkdir -p x', 'rm -rf build', 'cp a b', 'mv a b', 'touch f',
    'node script.js', 'node -e "console.log(1)"', 'node --version', 'node dev/run.mjs',
    'python script.py', 'python3 -c "print(1)"', 'pip install requests',
    'grep -rn foo src', 'sed -n 1,20p x', 'head -5 f', 'tail -f log', 'wc -l x', 'find . -name "*.js"', 'which node', 'whoami', 'date',
    'cargo run', 'cargo fmt', 'go run main.go', 'go mod tidy', 'make', 'make clean', 'docker ps', 'curl https://example.com',
    'java -version', 'javac Foo.java',
  ]
  for (const command of ordinary) assert.equal(isVerifyCommand(command), false, command)
})

test('installing, starting or publishing is not verification', () => {
  for (const command of ['npm install', 'npm i', 'pnpm install', 'yarn install', 'yarn', 'bun install', 'npm ci', 'npm run dev', 'npm start', 'npm run format', 'npm publish']) {
    assert.equal(isVerifyCommand(command), false, command)
  }
})

test('npm ci installs, but a script called ci is a check wherever it is started that way', () => {
  assert.equal(isVerifyCommand('npm ci'), false)
  assert.equal(isVerifyCommand('npm ci --ignore-scripts'), false)
  assert.equal(isVerifyCommand('cd app && npm ci && npm run build'), true, 'the build after it is what counts')
  for (const command of ['npm run ci', 'pnpm run ci', 'yarn run ci', 'bun run ci', 'yarn ci']) assert.equal(isVerifyCommand(command), true, command)
})

test('a missing or odd command is not verification, and does not throw', () => {
  for (const command of [undefined, null, '', '   ', 42, {}, []]) assert.equal(isVerifyCommand(command), false, JSON.stringify(command))
})

// ------------------------------------------------------------------ summarizeRound

test('a round is summarised into its edits, commands, reads, searches, errors and closing words', () => {
  const round = roundOf(
    model(text('starting')),
    ...act('read', { file_path: '/repo/src/a.js' }, 'a'),
    ...act('read', { path: '/repo/src/b.js' }, 'b'),
    ...act('read', { file_path: 42 }, 'not a path'),
    ...act('grep', { pattern: 'foo' }, 'a.js:1:foo'),
    ...act('glob', { pattern: '**/*.js' }, 'a.js'),
    ...act('edit', { file_path: 'src/a.js', old_string: 'a', new_string: 'b' }, 'edited'),
    ...act('write', { file_path: 'src/new.js', content: 'x' }, 'written'),
    ...act('bash', { command: 'node --test' }, PASSED),
    ...act('bash', { command: 'npm run lint' }, `bad style\n[exit code: 2]`),
    model(text('All set.')),
  )
  const summary = summarizeRound(round, 10)
  assert.deepEqual(summary.reads, ['/repo/src/a.js', '/repo/src/b.js'])
  assert.equal(summary.searches, 2)
  assert.deepEqual(summary.edits, [
    { order: 16, tool: 'edit', path: 'src/a.js', ok: true },
    { order: 17, tool: 'write', path: 'src/new.js', ok: true },
  ])
  assert.equal(summary.shell.length, 2)
  assert.deepEqual(summary.shell[0], {
    order: 18, command: 'node --test', ok: true, exitCode: 0, signal: undefined, timedOut: false, background: false, verify: true, tail: '', recorded: true,
  })
  assert.deepEqual(summary.shell[1], {
    order: 19, command: 'npm run lint', ok: false, exitCode: 2, signal: undefined, timedOut: false, background: false, verify: true, tail: 'bad style', recorded: true,
  })
  assert.equal(summary.errors, 0, 'a command that exits non-zero is reported, not errored')
  assert.equal(summary.nextOrder, 19)
  assert.equal(summary.finalText, 'All set.')
})

test('the order of the calls starts where the caller says, and defaults to 0', () => {
  const round = roundOf(...act('bash', { command: 'a' }, ''), ...act('bash', { command: 'b' }, ''))
  assert.deepEqual(summarizeRound(round).shell.map((entry) => entry.order), [1, 2])
  assert.equal(summarizeRound(round).nextOrder, 2)
  assert.deepEqual(summarizeRound(round, 100).shell.map((entry) => entry.order), [101, 102])
  assert.equal(summarizeRound(round, 100).nextOrder, 102)
})

test('an empty round has nothing to summarise', () => {
  assert.deepEqual(summarizeRound(roundOf()), { edits: [], shell: [], reads: [], searches: 0, errors: 0, finalText: '', nextOrder: 0 })
})

test('edits are made with write, edit or apply_patch, and with str_replace_editor when it writes', () => {
  const summary = summaryOf(
    ...act('write', { file_path: 'w.js', content: '' }, 'ok'),
    ...act('edit', { file_path: 'e.js', old_string: 'a', new_string: 'b' }, 'ok'),
    ...act('write', { path: 'p.js', content: '' }, 'ok'),
    ...act('str_replace_editor', { command: 'create', path: 'c.js', file_text: 'x' }, 'ok'),
    ...act('str_replace_editor', { command: 'str_replace', path: 's.js', old_str: 'a', new_str: 'b' }, 'ok'),
    ...act('str_replace_editor', { command: 'insert', path: 'i.js', insert_line: 1, new_str: 'x' }, 'ok'),
    ...act('str_replace_editor', { command: 'undo_edit', path: 'u.js' }, 'ok'),
    ...act('str_replace_editor', { command: 'view', path: 'v.js' }, 'ok'),
  )
  assert.deepEqual(summary.edits.map((edit) => [edit.tool, edit.path]), [
    ['write', 'w.js'], ['edit', 'e.js'], ['write', 'p.js'],
    ['str_replace_editor', 'c.js'], ['str_replace_editor', 's.js'], ['str_replace_editor', 'i.js'], ['str_replace_editor', 'u.js'],
  ])
})

test('an edit that names no path is not an edit', () => {
  const summary = summaryOf(
    ...act('write', { content: 'x' }, 'ok'),
    ...act('edit', { file_path: 42 }, 'ok'),
    ...act('write', {}, 'ok'),
    ...act('str_replace_editor', { path: 'x.js' }, 'ok'),
  )
  assert.deepEqual(summary.edits, [])
})

test('an edit counts as done only when its result came back and was not an error', () => {
  const summary = summaryOf(
    ...act('edit', { file_path: 'good.js' }, 'ok'),
    ...act('edit', { file_path: 'refused.js' }, 'no match for old_string', { isError: true }),
    ...act('write', { file_path: 'silent.js' }, undefined),
  )
  assert.deepEqual(summary.edits.map((edit) => [edit.path, edit.ok]), [['good.js', true], ['refused.js', false], ['silent.js', false]])
  assert.equal(summary.errors, 1)
})

test('apply_patch edits every file its patch names', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: src/new.js',
    '+export const x = 1',
    '*** Update File: src/old.js',
    '@@',
    '-a',
    '+b',
    '*** Update File: src/moved.js',
    '*** Move to: src/renamed.js',
    '@@',
    '-c',
    '+d',
    '*** Delete File: src/gone.js',
    '*** End Patch',
  ].join('\n')
  const summary = summaryOf(...act('apply_patch', { input: patch }, 'applied'))
  assert.deepEqual(summary.edits.map((edit) => edit.path), ['src/new.js', 'src/old.js', 'src/moved.js', 'src/gone.js', 'src/renamed.js'])
  assert.ok(summary.edits.every((edit) => edit.tool === 'apply_patch' && edit.ok && edit.order === 1))
})

test('apply_patch names each file once, reads headers only at line starts, and copes with Windows line ends', () => {
  const patch = [
    '*** Begin Patch',
    '*** Update File: a.js',
    '@@',
    '+*** Update File: not-a-header.js',
    ' *** Update File: indented.js',
    '*** Update File: a.js',
    '@@',
    '*** End Patch',
  ].join('\r\n')
  const summary = summaryOf(...act('apply_patch', { input: patch }, 'applied'))
  assert.deepEqual(summary.edits.map((edit) => edit.path), ['a.js'])
})

test('an apply_patch with no file header, or no arguments, names nothing', () => {
  assert.deepEqual(summaryOf(...act('apply_patch', { input: '*** Begin Patch\n*** End Patch' }, 'ok')).edits, [])
  assert.deepEqual(summaryOf(...act('apply_patch', {}, 'ok')).edits, [])
  assert.deepEqual(summaryOf(...act('apply_patch', '{broken', 'ok')).edits, [])
})

test('a failed apply_patch edits nothing', () => {
  const summary = summaryOf(...act('apply_patch', { input: '*** Update File: a.js' }, 'patch rejected', { isError: true }))
  assert.deepEqual(summary.edits.map((edit) => edit.ok), [false])
})

test('commands are told apart by how they ended', () => {
  const summary = summaryOf(
    ...act('bash', { command: 'true' }, 'fine'),
    ...act('bash', { command: 'false' }, 'nope\n[exit code: 1]'),
    ...act('bash', { command: 'sleep 99' }, 'tick\n[timed out after 5000ms]'),
    ...act('bash', { command: 'loop' }, 'spin\n[timed out after 30000ms]\n[killed by signal: SIGTERM]'),
    ...act('bash', { command: 'crash' }, 'oops\n[killed by signal: SIGSEGV]'),
    ...act('bash', { command: 'npm run dev' }, 'ready\n[still running after 10000ms; moved to background job job-1]'),
    ...act('bash', { command: 'never answered' }, undefined),
    ...act('bash', { command: 'spawn failure' }, 'spawn ENOENT', { isError: true }),
  )
  const byCommand = Object.fromEntries(summary.shell.map((entry) => [entry.command, entry]))
  assert.deepEqual([byCommand.true.ok, byCommand.true.exitCode, byCommand.true.recorded], [true, 0, true])
  assert.deepEqual([byCommand.false.ok, byCommand.false.exitCode], [false, 1])
  assert.deepEqual([byCommand['sleep 99'].ok, byCommand['sleep 99'].timedOut], [false, true])
  assert.deepEqual([byCommand.loop.ok, byCommand.loop.timedOut, byCommand.loop.signal, byCommand.loop.exitCode], [false, true, 'SIGTERM', null])
  assert.deepEqual([byCommand.crash.ok, byCommand.crash.signal], [false, 'SIGSEGV'])
  assert.deepEqual([byCommand['npm run dev'].background, byCommand['npm run dev'].recorded], [true, true])
  assert.deepEqual([byCommand['never answered'].ok, byCommand['never answered'].recorded, byCommand['never answered'].tail], [false, false, ''])
  assert.deepEqual([byCommand['spawn failure'].ok, byCommand['spawn failure'].recorded], [false, true])
  assert.equal(summary.errors, 1, 'only the spawn failure is a tool error')
})

test('pwsh commands are commands like any other', () => {
  const summary = summaryOf(...act('pwsh', { command: 'dotnet test' }, `fail\n[exit code: 1]`))
  assert.equal(summary.shell.length, 1)
  assert.deepEqual([summary.shell[0].command, summary.shell[0].ok, summary.shell[0].verify], ['dotnet test', false, true])
})

test('a failed command keeps the last lines of what it said, without the markers', () => {
  const summary = summaryOf(
    ...act('bash', { command: 'a' }, 'one\ntwo\nthree\nfour\nfive\n[exit code: 1]'),
    ...act('bash', { command: 'b' }, 'out line\n[stderr]\nboom\n[exit code: 2]'),
    ...act('bash', { command: 'c' }, '\n\n  \n[exit code: 3]'),
    ...act('bash', { command: 'd' }, 'tick\n[timed out after 5000ms]'),
    ...act('bash', { command: 'e' }, `${'x'.repeat(500)}\n[exit code: 1]`),
    ...act('bash', { command: 'f' }, 'spin\n[timed out after 30000ms]\n[killed by signal: SIGTERM]'),
    ...act('bash', { command: 'g' }, 'spin\n[timed out after 30000ms]\n[exit code: 124]\n'),
  )
  const tails = Object.fromEntries(summary.shell.map((entry) => [entry.command, entry.tail]))
  assert.equal(tails.a, 'three ⏎ four ⏎ five')
  assert.equal(tails.b, 'out line ⏎ boom')
  assert.equal(tails.c, '')
  assert.equal(tails.d, 'tick')
  assert.equal(tails.e.length, 220, 'one line of at most 220 characters')
  assert.ok(tails.e.endsWith('…'))
  assert.equal(tails.f, 'spin', 'a timeout and the signal that ended it are both markers, and both are left out')
  assert.equal(tails.g, 'spin')
})

test('marker-like words inside what a command said stay in its tail; only the closing markers are dropped', () => {
  const summary = summaryOf(
    ...act('bash', { command: 'a' }, 'the docs say [exit code: 3] is bad\nreal failure\n[exit code: 1]'),
    ...act('bash', { command: 'b' }, 'waiting\n[stopped: user pressed stop]\n[killed by signal: SIGTERM]'),
  )
  assert.equal(summary.shell[0].tail, 'the docs say [exit code: 3] is bad ⏎ real failure')
  assert.equal(summary.shell[1].tail, 'waiting ⏎ [stopped: user pressed stop]', 'the reason for a stop is not an exit marker, and is worth keeping')
})

test('verification commands are marked, whether or not they passed', () => {
  const summary = summaryOf(
    ...act('bash', { command: 'git status' }, 'clean'),
    ...act('bash', { command: 'npm test' }, failed(1)),
    ...act('bash', { command: 'npm test' }, PASSED),
  )
  assert.deepEqual(summary.shell.map((entry) => entry.verify), [false, true, true])
})

test('the closing words are what the author said after its last call', () => {
  assert.equal(summaryOf(model(text('plan')), ...act('bash', { command: 'x' }, ''), model(text('result'))).finalText, 'result')
  assert.equal(summaryOf(model(text('only words'))).finalText, 'only words')
})

test('when the round ends on a call, the closing words are the last thing said', () => {
  const summary = summaryOf(model(text('first thought')), ...act('bash', { command: 'x' }, ''), model(text('second thought')), ...act('bash', { command: 'y' }, ''))
  assert.equal(summary.finalText, 'second thought')
})

test('earlier statements do not leak into the closing words when something was said last', () => {
  const summary = summaryOf(model(text('I will run the tests')), ...act('bash', { command: 'node --test' }, PASSED), model(text('All tests pass.')))
  assert.equal(summary.finalText, 'All tests pass.')
})

test('a round with no words has no closing words', () => {
  assert.equal(summaryOf(...act('bash', { command: 'x' }, '')).finalText, '')
})

test('reads and searches are counted and listed, and other tools only count in the order', () => {
  const summary = summaryOf(
    ...act('read', { file_path: 'a' }, ''),
    ...act('read_image', { file_path: 'shot.png' }, ''),
    ...act('grep', { pattern: 'x' }, ''),
    ...act('web_fetch', { url: 'https://example.com' }, 'page'),
    ...act('subagent', { prompt: 'p' }, 'r'),
  )
  assert.deepEqual(summary.reads, ['a', 'shot.png'])
  assert.equal(summary.searches, 1)
  assert.equal(summary.nextOrder, 5)
  assert.deepEqual([summary.edits.length, summary.shell.length], [0, 0])
})

// ------------------------------------------------------------------ deriveFacts

test('with nothing done there are no facts to speak of', () => {
  assert.deepEqual(deriveFacts([]), {
    files: [],
    editCount: 0,
    commandCount: 0,
    verify: { ran: false, last: undefined, stale: false, missing: false, editsAfter: 0 },
    failing: [],
    toolErrors: 0,
    rows: [],
  })
})

test('files edited are listed once each, in the order they were first changed, with every edit counted', () => {
  const rounds = analyze(history(
    human('go'),
    ...act('edit', { file_path: 'a.js' }, 'ok'),
    ...act('write', { file_path: 'b.js' }, 'ok'),
    ...act('edit', { file_path: 'a.js' }, 'ok'),
    human('and again'),
    ...act('edit', { file_path: 'c.js' }, 'ok'),
    ...act('edit', { file_path: 'b.js' }, 'ok'),
  )).rounds
  const facts = deriveFacts(rounds)
  assert.deepEqual(facts.files, ['a.js', 'b.js', 'c.js'])
  assert.equal(facts.editCount, 5)
  assert.equal(facts.rows.length, 2)
})

test('an apply_patch counts one edit for each file it changes', () => {
  const patch = '*** Begin Patch\n*** Update File: a.js\n@@\n*** Add File: b.js\n+x\n*** End Patch'
  const facts = deriveFacts([roundOf(...act('apply_patch', { input: patch }, 'ok'))])
  assert.deepEqual(facts.files, ['a.js', 'b.js'])
  assert.equal(facts.editCount, 2)
})

test('edits that failed, or never reported back, are not counted', () => {
  const facts = deriveFacts([roundOf(
    ...act('edit', { file_path: 'a.js' }, 'no match', { isError: true }),
    ...act('write', { file_path: 'b.js' }, undefined),
    ...act('edit', { file_path: 'c.js' }, 'ok'),
  )])
  assert.deepEqual(facts.files, ['c.js'])
  assert.equal(facts.editCount, 1)
  assert.equal(facts.toolErrors, 1)
})

test('commands are counted, whatever they were', () => {
  const facts = deriveFacts([roundOf(
    ...act('bash', { command: 'ls' }, ''),
    ...act('bash', { command: 'npm test' }, PASSED),
    ...act('pwsh', { command: 'dir' }, ''),
    ...act('read', { file_path: 'a' }, ''),
    ...act('bash', { command: 'never answered' }, undefined),
  )])
  assert.equal(facts.commandCount, 4)
})

test('edits with no verification afterwards, or before, are unverified', () => {
  const none = deriveFacts([roundOf(...act('edit', { file_path: 'a.js' }, 'ok'), ...act('bash', { command: 'git status' }, 'clean'))])
  assert.deepEqual(none.verify, { ran: false, last: undefined, stale: false, missing: true, editsAfter: 0 })
})

test('a verification run after the last edit leaves nothing stale or missing', () => {
  const facts = deriveFacts([roundOf(
    ...act('edit', { file_path: 'a.js' }, 'ok'),
    ...act('write', { file_path: 'b.js' }, 'ok'),
    ...act('bash', { command: 'node --test' }, PASSED),
  )])
  assert.equal(facts.verify.ran, true)
  assert.equal(facts.verify.missing, false)
  assert.equal(facts.verify.stale, false)
  assert.equal(facts.verify.editsAfter, 0)
  assert.equal(facts.verify.last.command, 'node --test')
  assert.equal(facts.verify.last.ok, true)
  assert.equal(facts.verify.last.order, 3)
})

test('edits made after the last verification make it stale, and are counted', () => {
  const facts = deriveFacts([roundOf(
    ...act('edit', { file_path: 'a.js' }, 'ok'),
    ...act('bash', { command: 'node --test' }, PASSED),
    ...act('edit', { file_path: 'a.js' }, 'ok'),
    ...act('write', { file_path: 'b.js' }, 'ok'),
  )])
  assert.equal(facts.verify.ran, true)
  assert.equal(facts.verify.stale, true)
  assert.equal(facts.verify.missing, false)
  assert.equal(facts.verify.editsAfter, 2)
  assert.equal(facts.editCount, 3)
})

test('a verification run before every edit is stale too', () => {
  const facts = deriveFacts([roundOf(...act('bash', { command: 'npm test' }, PASSED), ...act('edit', { file_path: 'a.js' }, 'ok'))])
  assert.deepEqual([facts.verify.ran, facts.verify.stale, facts.verify.missing, facts.verify.editsAfter], [true, true, false, 1])
})

test('staleness is judged over the whole window, not round by round', () => {
  const rounds = analyze(history(
    human('first'),
    ...act('edit', { file_path: 'a.js' }, 'ok'),
    ...act('bash', { command: 'npm test' }, PASSED),
    human('second'),
    ...act('edit', { file_path: 'a.js' }, 'ok'),
  )).rounds
  assert.equal(deriveFacts(rounds).verify.stale, true)
  assert.equal(deriveFacts(rounds.slice(0, 1)).verify.stale, false)
  assert.equal(deriveFacts(rounds.slice(1)).verify.missing, true, 'the second round alone shows an edit and no check')
  const swapped = analyze(history(
    human('first'),
    ...act('edit', { file_path: 'a.js' }, 'ok'),
    human('second'),
    ...act('bash', { command: 'npm test' }, PASSED),
  )).rounds
  assert.equal(deriveFacts(swapped).verify.stale, false)
  assert.equal(deriveFacts(swapped).verify.missing, false)
})

test('without edits there is nothing to be stale or missing, verified or not', () => {
  const unverified = deriveFacts([roundOf(...act('bash', { command: 'git status' }, 'clean'))])
  assert.deepEqual([unverified.verify.ran, unverified.verify.stale, unverified.verify.missing], [false, false, false])
  const verified = deriveFacts([roundOf(...act('bash', { command: 'npm test' }, PASSED))])
  assert.deepEqual([verified.verify.ran, verified.verify.stale, verified.verify.missing], [true, false, false])
})

test('a verification that failed still counts as having run, and shows among the failing commands', () => {
  const facts = deriveFacts([roundOf(
    ...act('edit', { file_path: 'a.js' }, 'ok'),
    ...act('bash', { command: 'npm test' }, failed(1)),
  )])
  assert.equal(facts.verify.ran, true)
  assert.equal(facts.verify.last.ok, false)
  assert.equal(facts.verify.stale, false)
  assert.deepEqual(facts.failing.map((entry) => entry.command), ['npm test'])
})

test('a verification still running in the background, or without a result, has not verified anything', () => {
  const background = deriveFacts([roundOf(
    ...act('edit', { file_path: 'a.js' }, 'ok'),
    ...act('bash', { command: 'npm test' }, 'running\n[still running after 10000ms; moved to background job j1]'),
  )])
  assert.deepEqual([background.verify.ran, background.verify.missing], [false, true])
  const silent = deriveFacts([roundOf(...act('edit', { file_path: 'a.js' }, 'ok'), ...act('bash', { command: 'npm test' }, undefined))])
  assert.deepEqual([silent.verify.ran, silent.verify.missing], [false, true])
  assert.deepEqual(silent.failing, [], 'and a command that never answered is not a failure either')
})

test('the last verification is the last one run, not the best one', () => {
  const facts = deriveFacts([roundOf(
    ...act('bash', { command: 'npm test' }, PASSED),
    ...act('bash', { command: 'npm run lint' }, 'style\n[exit code: 1]'),
  )])
  assert.equal(facts.verify.last.command, 'npm run lint')
})

test('a command that failed shows as failing, and no longer once it has been run again and passed', () => {
  const stillFailing = deriveFacts([roundOf(...act('bash', { command: 'npm test' }, failed(1)), ...act('bash', { command: 'git status' }, 'ok'))])
  assert.deepEqual(stillFailing.failing.map((entry) => [entry.command, entry.exitCode]), [['npm test', 1]])

  const fixed = deriveFacts([roundOf(...act('bash', { command: 'npm test' }, failed(1)), ...act('bash', { command: 'npm test' }, PASSED))])
  assert.deepEqual(fixed.failing, [])

  const broken = deriveFacts([roundOf(...act('bash', { command: 'npm test' }, PASSED), ...act('bash', { command: 'npm test' }, failed(1)))])
  assert.equal(broken.failing.length, 1, 'passed first, failed last: failing')

  const spaced = deriveFacts([roundOf(...act('bash', { command: 'npm test ' }, failed(1)), ...act('bash', { command: 'npm test' }, PASSED))])
  assert.deepEqual(spaced.failing, [], 'the same command with different spacing is the same command')
})

test('timeouts and kills are failures; background and unanswered commands are not', () => {
  const facts = deriveFacts([roundOf(
    ...act('bash', { command: 'slow' }, 'tick\n[timed out after 5000ms]'),
    ...act('bash', { command: 'killed' }, 'x\n[killed by signal: SIGKILL]'),
    ...act('bash', { command: 'server' }, 'up\n[still running after 10000ms; moved to background job j]'),
    ...act('bash', { command: 'silent' }, undefined),
    ...act('bash', { command: 'fine' }, 'ok'),
  )])
  assert.deepEqual(facts.failing.map((entry) => entry.command), ['slow', 'killed'])
})

test('failing keeps at most the five most recent failing commands, newest last', () => {
  const calls = []
  for (let i = 1; i <= 7; i += 1) calls.push(...act('bash', { command: `cmd${i}` }, `bad ${i}\n[exit code: ${i}]`))
  calls.push(...act('bash', { command: 'cmd1' }, 'bad again\n[exit code: 9]'))
  const facts = deriveFacts([roundOf(...calls)])
  assert.deepEqual(facts.failing.map((entry) => entry.command), ['cmd4', 'cmd5', 'cmd6', 'cmd7', 'cmd1'])
  assert.equal(facts.failing.at(-1).exitCode, 9, 'and it is the latest run of the command that is kept')
})

test('tool errors are counted across the window, and a non-zero exit is not one', () => {
  const rounds = analyze(history(
    human('first'),
    ...act('edit', { file_path: 'a.js' }, 'no match', { isError: true }),
    ...act('bash', { command: 'false' }, 'x\n[exit code: 1]'),
    human('second'),
    ...act('read', { file_path: 'missing.js' }, 'ENOENT', { isError: true }),
    ...act('bash', { command: 'spawn failure' }, 'spawn ENOENT', { isError: true }),
    ...act('web_fetch', { url: 'u' }, 'fine'),
  )).rounds
  assert.equal(deriveFacts(rounds).toolErrors, 3)
})

test('the facts keep one row of summary for each round, in order', () => {
  const rounds = analyze(history(human('a'), ...act('bash', { command: 'x' }, ''), human('b'), model(text('words')))).rounds
  const facts = deriveFacts(rounds)
  assert.equal(facts.rows.length, 2)
  assert.equal(facts.rows[0].shell.length, 1)
  assert.equal(facts.rows[1].finalText, 'words')
})

test('deriveFacts leaves the rounds it is given alone', () => {
  const rounds = analyze(history(human('a'), ...act('edit', { file_path: 'x' }, 'ok'))).rounds
  deepFreeze(rounds)
  assert.doesNotThrow(() => deriveFacts(rounds))
})

// ------------------------------------------------------------------ renderLedger

test('the ledger has one numbered line for each action, in order', () => {
  const lines = renderLedger(roundOf(
    ...act('edit', { file_path: 'src/a.js', old_string: 'a', new_string: 'b' }, 'ok'),
    ...act('write', { file_path: 'src/new.js', content: 'x' }, 'ok'),
    ...act('bash', { command: 'ls' }, 'a.js'),
  ))
  assert.deepEqual(lines, ['1. edit src/a.js ✓', '2. write src/new.js ✓', '3. $ ls → exit 0'])
})

test('an empty round has an empty ledger, and words alone are no actions', () => {
  assert.deepEqual(renderLedger(roundOf()), [])
  assert.deepEqual(renderLedger(roundOf(model(text('just talking')))), [])
})

test('an edit shows how it went: done, refused, or never answered', () => {
  const lines = renderLedger(roundOf(
    ...act('edit', { file_path: 'ok.js' }, 'ok'),
    ...act('edit', { file_path: 'bad.js' }, 'no match', { isError: true }),
    ...act('write', { file_path: 'lost.js' }, undefined),
  ))
  assert.deepEqual(lines, ['1. edit ok.js ✓', '2. edit bad.js ✗ error', '3. write lost.js (no result recorded)'])
})

test('a patch lists every file it touches, and a patch with none says so', () => {
  const lines = renderLedger(roundOf(
    ...act('apply_patch', { input: '*** Begin Patch\n*** Update File: a.js\n@@\n*** Add File: b.js\n+x\n*** End Patch' }, 'ok'),
    ...act('apply_patch', { input: 'nonsense' }, 'ok'),
  ))
  assert.deepEqual(lines, ['1. apply_patch a.js, b.js ✓', '2. apply_patch (path unknown) ✓'])
})

test('a command shows its exit status, and the last lines of what it said when it did not succeed', () => {
  const lines = renderLedger(roundOf(
    ...act('bash', { command: 'ls' }, 'a.js'),
    ...act('bash', { command: 'false' }, 'one\ntwo\n[exit code: 1]'),
    ...act('bash', { command: 'tool' }, 'out\n[stderr]\nwarning: oops\n[exit code: 3]'),
  ))
  assert.deepEqual(lines, ['1. $ ls → exit 0', '2. $ false → exit 1 ✗ | one ⏎ two', '3. $ tool → exit 3 ✗ | out ⏎ warning: oops'])
})

test('a command that timed out, was killed, went to the background or never answered says so', () => {
  const lines = renderLedger(roundOf(
    ...act('bash', { command: 'sleep 99' }, 'tick\n[timed out after 5000ms]'),
    ...act('bash', { command: 'crash' }, 'oops\n[killed by signal: SIGSEGV]'),
    ...act('bash', { command: 'serve' }, 'listening\n[still running after 10000ms; moved to background job j1]'),
    ...act('bash', { command: 'hang' }, undefined),
  ))
  assert.match(lines[0], /^1\. \$ sleep 99 → timed out ✗ \| tick$/)
  assert.match(lines[1], /^2\. \$ crash → killed by SIGSEGV ✗ \| oops$/)
  assert.equal(lines[2], '3. $ serve → moved to background')
  assert.equal(lines[3], '4. $ hang (no result recorded)')
})

test('a command that failed for a reason of the tool does not claim an exit status', () => {
  const [line] = renderLedger(roundOf(...act('bash', { command: 'weird' }, 'spawn ENOENT: bash not found', { isError: true })))
  assert.match(line, /✗/)
  assert.doesNotMatch(line, /exit 0/)
  assert.match(line, /spawn ENOENT/)
})

test('verification commands carry a tag', () => {
  const lines = renderLedger(roundOf(
    ...act('bash', { command: 'node --test' }, PASSED),
    ...act('bash', { command: 'npm run lint' }, 'style\n[exit code: 2]'),
    ...act('bash', { command: 'npm test' }, undefined),
    ...act('bash', { command: 'git status' }, 'clean'),
  ))
  assert.deepEqual(lines, [
    '1. $ node --test → exit 0 [verify]',
    '2. $ npm run lint → exit 2 ✗ [verify] | style',
    '3. $ npm test (no result recorded) [verify]',
    '4. $ git status → exit 0',
  ])
})

test('a long command is folded to one line and cut at 150 characters', () => {
  const [line] = renderLedger(roundOf(...act('bash', { command: `echo ${'word '.repeat(80)}\nsecond line` }, 'ok')))
  assert.ok(!line.includes('\n'))
  const command = /^1\. \$ (.*) → exit 0$/.exec(line)[1]
  assert.equal(command.length, 150)
  assert.ok(command.endsWith('…'))
})

test('consecutive reads are folded into one line that names the first few files', () => {
  const lines = renderLedger(roundOf(
    ...act('read', { file_path: '/repo/src/a.js' }, ''),
    ...act('read', { path: '/repo/lib/b.js' }, ''),
    ...act('read_image', { file_path: 'shot.png' }, ''),
    ...act('read', { file_path: '/repo/c.js' }, ''),
    ...act('read', { file_path: '/repo/d.js' }, ''),
    ...act('edit', { file_path: 'a.js' }, 'ok'),
    ...act('read', {}, ''),
  ))
  assert.deepEqual(lines.slice(0, 2), ['1. read ×5 (src/a.js, lib/b.js, shot.png, +2 more)', '2. edit a.js ✓'])
  assert.match(lines[2], /^3\. read ×1 \(.*unknown.*\)$/, 'a read with no path is still a read')
})

test('files read on Windows are shortened to their last two segments, like any other', () => {
  const [line] = renderLedger(roundOf(
    ...act('read', { file_path: 'C:\\Users\\me\\repo\\src\\a.js' }, ''),
    ...act('read', { file_path: 'D:\\x\\b.js' }, ''),
    ...act('read', { file_path: 'C:/mixed\\slashes/c.js' }, ''),
  ))
  assert.equal(line, '1. read ×3 (src/a.js, x/b.js, slashes/c.js)')
})

test('consecutive searches are folded into one line that names the first few patterns', () => {
  const lines = renderLedger(roundOf(
    ...act('grep', { pattern: 'foo' }, ''),
    ...act('glob', { pattern: '**/*.js' }, ''),
    ...act('grep', { pattern: 'bar\nbaz' }, ''),
    ...act('grep', { pattern: 'x'.repeat(100) }, ''),
    ...act('bash', { command: 'ls' }, ''),
  ))
  assert.equal(lines.length, 2)
  assert.equal(lines[0], `1. search ×4 (grep foo; glob **/*.js; grep bar baz; …)`)
  assert.equal(lines[1], '2. $ ls → exit 0')
})

test('a search shows the pattern cut to 40 characters', () => {
  const [line] = renderLedger(roundOf(...act('grep', { pattern: 'y'.repeat(100) }, '')))
  assert.equal(line, `1. search ×1 (grep ${'y'.repeat(39)}…)`)
})

test('reads and searches that are interleaved are folded together when nothing else comes between them', () => {
  const lines = renderLedger(roundOf(
    ...act('read', { file_path: 'a.js' }, ''),
    ...act('grep', { pattern: 'x' }, ''),
    ...act('read', { file_path: 'b.js' }, ''),
  ))
  assert.deepEqual(lines, ['1. read ×2 (a.js, b.js)', '2. search ×1 (grep x)'])
})

test('a skill call shows the skill, and any other tool shows its first text argument', () => {
  const lines = renderLedger(roundOf(
    ...act('skill', { name: 'frontend-design' }, 'loaded'),
    ...act('web_fetch', { retries: 3, url: 'https://example.com/page' }, 'page'),
    ...act('subagent', { prompt: 'x'.repeat(200) }, 'done'),
    ...act('todo_write', { todos: [] }, 'ok'),
    ...act('web_fetch', { url: 'https://x' }, 'bad', { isError: true }),
    ...act('workbench_list', {}, undefined),
  ))
  assert.equal(lines[0], '1. skill frontend-design')
  assert.equal(lines[1], '2. web_fetch(https://example.com/page) ✓')
  assert.equal(lines[2], `3. subagent(${'x'.repeat(69)}…) ✓`)
  assert.equal(lines[3], '4. todo_write() ✓')
  assert.equal(lines[4], '5. web_fetch(https://x) ✗ error')
  assert.equal(lines[5], '6. workbench_list() (no result recorded)')
})

test('a ledger that fits in maxLines is given whole', () => {
  const round = roundOf(...Array.from({ length: 40 }, (_, i) => act('write', { file_path: `f${i}` }, 'ok')).flat())
  assert.equal(renderLedger(round).length, 40, 'the default is 40 lines')
  assert.equal(renderLedger(round, { maxLines: 40 }).length, 40)
  assert.equal(renderLedger(round, { maxLines: 100 }).length, 40)
  assert.ok(!renderLedger(round).some((line) => line.includes('omitted')))
})

test('a ledger that is too long keeps its first lines and its last lines, and counts what it left out', () => {
  const round = roundOf(...Array.from({ length: 100 }, (_, i) => act('write', { file_path: `f${i}` }, 'ok')).flat())
  const lines = renderLedger(round)
  assert.equal(lines.length, 40)
  assert.equal(lines[0], '1. write f0 ✓')
  assert.equal(lines[9], '10. write f9 ✓')
  assert.equal(lines[10], '… 61 actions omitted …')
  assert.equal(lines[11], '72. write f71 ✓', 'the numbers are those of the actions, not of the lines')
  assert.equal(lines.at(-1), '100. write f99 ✓')
})

test('a ledger one action over the limit still comes out within it', () => {
  const round = roundOf(...Array.from({ length: 41 }, (_, i) => act('write', { file_path: `f${i}` }, 'ok')).flat())
  const lines = renderLedger(round)
  assert.equal(lines.length, 40)
  assert.equal(lines[10], '… 2 actions omitted …')
})

test('maxLines sets the size of the ledger, with a few lines of head, a marker, and the rest as the tail', () => {
  const round = roundOf(...Array.from({ length: 50 }, (_, i) => act('write', { file_path: `f${i}` }, 'ok')).flat())
  const lines = renderLedger(round, { maxLines: 12 })
  assert.equal(lines.length, 12)
  assert.deepEqual(lines.slice(0, 4), ['1. write f0 ✓', '2. write f1 ✓', '3. write f2 ✓', '4. write f3 ✓'])
  assert.equal(lines[4], '… 39 actions omitted …')
  assert.equal(lines[5], '44. write f43 ✓')
  assert.equal(lines.at(-1), '50. write f49 ✓')
})

test('whatever maxLines is, the ledger never has more lines than that and accounts for every action', () => {
  const count = 30
  const round = roundOf(...Array.from({ length: count }, (_, i) => act('write', { file_path: `f${i}` }, 'ok')).flat())
  for (let maxLines = 1; maxLines <= 35; maxLines += 1) {
    const lines = renderLedger(round, { maxLines })
    assert.ok(lines.length <= maxLines, `maxLines ${maxLines} gave ${lines.length} lines`)
    const numbers = lines.filter((line) => /^\d+\. /.test(line)).map((line) => Number(/^(\d+)\./.exec(line)[1]))
    const marker = lines.find((line) => line.startsWith('…'))
    if (count <= maxLines) {
      assert.equal(marker, undefined, `maxLines ${maxLines}`)
      assert.equal(numbers.length, count)
    } else {
      assert.ok(marker, `maxLines ${maxLines} should mention what it left out`)
      const omitted = Number(/^… (\d+) actions omitted …$/.exec(marker)[1])
      assert.equal(numbers.length + omitted, count, `maxLines ${maxLines}: shown and omitted add up`)
      assert.deepEqual(numbers, [...numbers].sort((a, b) => a - b), 'in order')
      assert.equal(numbers.at(-1) === count || numbers.length === 0, true, `maxLines ${maxLines}: the end of the ledger is kept`)
    }
  }
})

test('a ledger cut down to one line is just the count of what was left out', () => {
  const round = roundOf(...Array.from({ length: 5 }, (_, i) => act('write', { file_path: `f${i}` }, 'ok')).flat())
  assert.deepEqual(renderLedger(round, { maxLines: 1 }), ['… 5 actions omitted …'])
  assert.deepEqual(renderLedger(round, { maxLines: 2 }), ['… 4 actions omitted …', '5. write f4 ✓'])
  assert.deepEqual(renderLedger(round, { maxLines: 3 }), ['1. write f0 ✓', '… 3 actions omitted …', '5. write f4 ✓'])
})

// ------------------------------------------------------------------ claimedText

test('the claimed text is what the author said last, trimmed', () => {
  const summary = summaryOf(...act('bash', { command: 'x' }, ''), model(text('\n  All tests pass.  \n')))
  assert.equal(claimedText(summary, 1000), 'All tests pass.')
})

test('the claimed text of a round with no words is empty', () => {
  assert.equal(claimedText(summaryOf(...act('bash', { command: 'x' }, '')), 1000), '')
  assert.equal(claimedText(summaryOf(), 1000), '')
})

test('a long claim is cut to the size asked for, keeping how it opens and how it ends', () => {
  const claim = `OPENING ${'middle '.repeat(500)} CLOSING`
  const clipped = claimedText(summaryOf(model(text(claim))), 300)
  assert.ok(clipped.length <= 300)
  assert.ok(clipped.startsWith('OPENING'))
  assert.ok(clipped.endsWith('CLOSING'))
  assert.match(clipped, /\[\d+ chars omitted\]/)
  assert.equal(claimedText(summaryOf(model(text(claim))), 100000), claim.trim(), 'a limit that is large enough leaves it whole')
})

test('a claim is cut to nothing by a limit of zero', () => {
  assert.equal(claimedText(summaryOf(model(text('words'))), 0), '')
})

test('the claim is the words after the last call, even when earlier words promised something else', () => {
  const summary = summaryOf(model(text('I will fix everything')), ...act('edit', { file_path: 'a.js' }, 'ok'), model(text('I fixed one thing')))
  assert.equal(claimedText(summary, 1000), 'I fixed one thing')
})

test('when the round ended on a call, the claim is the last thing the author said before it', () => {
  const summary = summaryOf(model(text('Almost done')), ...act('bash', { command: 'x' }, ''))
  assert.equal(claimedText(summary, 1000), 'Almost done')
})

// ------------------------------------------------------------------ the whole way through

test('a realistic session reads the same through analysis, window, facts, ledger and claim', () => {
  const messages = history(
    system('You are a coding agent.'),
    injected({ kind: 'compact-checkpoint' }, 'Earlier: the user set up a parser project.'),
    human('Add a --json flag to the CLI and cover it with a test.'),
    model(thought('Let me look at the CLI first.'), text('Looking at the CLI.')),
    ...act('read', { file_path: '/repo/src/cli.js' }, 'cli source'),
    ...act('read', { file_path: '/repo/test/cli.test.js' }, 'test source'),
    ...act('grep', { pattern: 'argv' }, 'src/cli.js:3:argv'),
    ...act('edit', { file_path: '/repo/src/cli.js', old_string: 'a', new_string: 'b' }, 'edited'),
    ...act('write', { file_path: '/repo/test/json.test.js', content: 'test' }, 'written'),
    ...act('bash', { command: 'node --test' }, `not ok 2 - json flag\n  expected {} got undefined\n[exit code: 1]`),
    ...act('edit', { file_path: '/repo/src/cli.js', old_string: 'b', new_string: 'c' }, 'edited'),
    ...act('bash', { command: 'node --test' }, PASSED),
    model(text('Added --json and a test; the suite passes.')),
    notice('1 finding: the flag is undocumented', { review: { findings: 1 } }),
    ...act('edit', { file_path: '/repo/README.md', old_string: 'x', new_string: 'y' }, 'edited'),
    model(text('Documented the flag.')),
  )
  const analysis = analyze(messages)
  assert.equal(analysis.compacted, true)
  assert.deepEqual(analysis.rounds.map((round) => round.kind), ['request', 'review-followup'])
  assert.equal(analysis.previousReview.summary, '1 finding: the flag is undocumented')

  const { rounds, omitted } = selectWindow(analysis.rounds, 2)
  assert.equal(rounds.length, 2)
  assert.equal(omitted, 0)

  const facts = deriveFacts(rounds)
  assert.deepEqual(facts.files, ['/repo/src/cli.js', '/repo/test/json.test.js', '/repo/README.md'])
  assert.equal(facts.editCount, 4)
  assert.equal(facts.commandCount, 2)
  assert.equal(facts.verify.ran, true)
  assert.equal(facts.verify.stale, true, 'the README was edited after the last run of the tests')
  assert.equal(facts.verify.editsAfter, 1)
  assert.deepEqual(facts.failing, [], 'the failing run was followed by a passing one')
  assert.equal(facts.toolErrors, 0)

  assert.deepEqual(renderLedger(rounds[0]), [
    '1. read ×2 (src/cli.js, test/cli.test.js)',
    '2. search ×1 (grep argv)',
    '3. edit /repo/src/cli.js ✓',
    '4. write /repo/test/json.test.js ✓',
    '5. $ node --test → exit 1 ✗ [verify] | not ok 2 - json flag ⏎ expected {} got undefined',
    '6. edit /repo/src/cli.js ✓',
    '7. $ node --test → exit 0 [verify]',
  ])
  assert.equal(claimedText(facts.rows[0], 500), 'Added --json and a test; the suite passes.')
  assert.equal(claimedText(facts.rows[1], 500), 'Documented the flag.')
})
