// Turn the author's model-visible history into what a reviewer needs from it:
// the user's requests, the author's own words, and a ledger of what it actually
// did (files it changed, commands it ran and how they ended).
//
// The history comes from `session.deriveMessages()`, so it is the same
// transcript the author itself saw: compacted spans are already folded away.

import { blocksText, clip, oneLine, parseJson } from './util.js'

/** `source.kind` of the notices this plugin delivers to the author. */
export const REVIEW_SOURCE_KIND = 'dsh-review'

const MUTATING = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])
const SHELLS = new Set(['bash', 'pwsh'])
const READS = new Set(['read', 'read_image'])
const SEARCHES = new Set(['glob', 'grep'])

/** Commands that look like a test, type-check, lint or build run. A hint for the ledger, never a gate. */
const VERIFY_PATTERNS = [
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|build|typecheck|type-check|check|verify|e2e|coverage)\b/,
  // `npm ci` installs from the lockfile, so for npm and bun only a script called ci, started with `run`, is a
  // check; yarn and pnpm have no such built-in and start a script by its bare name.
  /\b(?:npm|bun)\s+run\s+ci\b|\b(?:pnpm|yarn)\s+(?:run\s+)?ci\b/,
  /\b(?:vitest|jest|mocha|ava|playwright|cypress|karma)\b/,
  /\bnode\s+(?:--[\w-]+(?:=\S+)?\s+)*--test\b/,
  /\b(?:pytest|py\.test|tox|nox)\b/,
  /\bpython3?\s+-m\s+(?:pytest|unittest|mypy|pyright|ruff|flake8|pylint)\b/,
  /\b(?:tsc|eslint|oxlint|biome|ruff|mypy|pyright|flake8|pylint|shellcheck|stylelint)\b/,
  /\bcargo\s+(?:test|check|clippy|build|nextest|bench)\b/,
  /\bgo\s+(?:test|vet|build)\b/,
  /\b(?:make|just|task)\s+(?:test|tests|check|lint|build|ci|verify|all)\b/,
  /\b(?:dotnet|gradle|gradlew|sbt)\s+(?:test|verify|build|check|package)\b/,
  /\bmvn\s+(?:-\S+\s+)*(?:test|verify|package)\b/,
  /\b(?:rspec|phpunit)\b|\brake\s+test\b/,
  /\bdeno\s+(?:test|check|lint)\b/,
  /\bswift\s+test\b/,
]

export function isVerifyCommand(command) {
  const text = String(command ?? '')
  return VERIFY_PATTERNS.some((pattern) => pattern.test(text))
}

/**
 * Read the exit markers the shell tools append to their model-facing result.
 * The host puts every marker on a line of its own at the end: the exit and
 * signal markers are the last line, the timeout marker is among the last few.
 * The same words inside a line of the output (a `grep` over a test file, say)
 * are just output.
 */
export function parseExit(text) {
  const value = String(text ?? '')
  const tail = value.slice(-600)
  const body = value.trimEnd()
  const last = body.slice(body.lastIndexOf('\n') + 1)
  const signal = /^\[killed by signal: ([^\]\n]+)\]$/.exec(last)
  const exit = /^\[exit code: (\d+)\]$/.exec(last)
  return {
    exitCode: signal ? null : exit ? Number(exit[1]) : 0,
    signal: signal ? signal[1] : undefined,
    timedOut: /^\[timed out after \d+ms\][ \t]*$/m.test(tail),
    background: /^\[still running after \d+ms; moved to background job [^\n]*\][ \t]*$/m.test(tail),
  }
}

function userText(message) {
  const text = blocksText(message.content)
  const attachments = []
  for (const block of message.content ?? []) {
    if (block?.type === 'image') attachments.push('image')
    else if (block?.type === 'file') attachments.push('file')
  }
  return { text, attachments }
}

/**
 * Split a derived history into rounds. A round starts at a user-authored
 * message, or at one of this plugin's own review notices (the author's
 * response to a review is a round of its own: that is the work a follow-up
 * review should look at). Everything else the harness injects, such as file
 * notices and schedule ticks, belongs to the round it happened in.
 *
 * A compacted session has a third kind. Compaction folds the older history,
 * the user's own messages included, into one checkpoint message, and what the
 * author did after it has no user message in front of it any more. That work is
 * exactly what a review is asked about, so it becomes a `carried` round: work
 * that answers a request which only survives as the author's own summary.
 */
export function analyze(messages) {
  const rounds = []
  const calls = new Map()
  const skills = []
  let current
  let previousReview
  let compacted = false
  let priorContext = ''

  for (const message of Array.isArray(messages) ? messages : []) {
    if (message.role === 'user') {
      const kind = message.source?.kind
      if (kind === 'user') {
        const { text, attachments } = userText(message)
        current = { index: rounds.length + 1, kind: 'request', request: text, attachments, steps: [] }
        rounds.push(current)
      } else if (kind === REVIEW_SOURCE_KIND) {
        previousReview = {
          summary: String(message.source.summary ?? ''),
          review: message.source.review && typeof message.source.review === 'object' ? message.source.review : undefined,
        }
        current = {
          index: rounds.length + 1,
          kind: 'review-followup',
          request: String(message.source.summary ?? 'Independent review delivered'),
          attachments: [],
          steps: [],
        }
        rounds.push(current)
      } else if (typeof kind === 'string' && /compact/i.test(kind)) {
        compacted = true
        priorContext = blocksText(message.content)
        // Where a request is still open (a compaction that kept the first message), what follows continues it. Otherwise
        // the request went into the checkpoint, and what follows is carried work.
        if (current === undefined) {
          current = { index: rounds.length + 1, kind: 'carried', request: '', attachments: [], steps: [] }
          rounds.push(current)
        }
      } else if (kind === 'skill-invocation' && typeof message.source.name === 'string') {
        if (!skills.includes(message.source.name)) skills.push(message.source.name)
      }
      continue
    }
    if (current === undefined) continue
    if (message.role === 'assistant') {
      for (const block of message.content ?? []) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
          current.steps.push({ type: 'say', text: block.text })
        } else if (block?.type === 'tool-call') {
          const call = {
            type: 'call',
            id: block.id,
            name: block.name,
            args: parseJson(block.arguments) ?? {},
            result: undefined,
          }
          current.steps.push(call)
          calls.set(block.id, call)
          if (block.name === 'skill' && typeof call.args.name === 'string' && !skills.includes(call.args.name)) {
            skills.push(call.args.name)
          }
        }
      }
    } else if (message.role === 'tool') {
      const call = calls.get(message.toolCallId)
      if (call !== undefined) call.result = { isError: message.isError === true, text: blocksText(message.content) }
    }
  }
  // A checkpoint that nothing followed (or that a real request followed at once) left an empty carried round behind.
  const kept = rounds.filter((round) => round.kind !== 'carried' || round.steps.length > 0)
  kept.forEach((round, position) => { round.index = position + 1 })
  return { rounds: kept, skills, previousReview, compacted, priorContext }
}

/** The last `turns` rounds, widened so a follow-up round always brings the request it follows. */
export function selectWindow(rounds, turns) {
  const wanted = Math.min(rounds.length, Math.max(1, Math.floor(Number(turns)) || 1))
  let start = rounds.length - wanted
  while (start > 0 && rounds[start].kind === 'review-followup') start -= 1
  return { rounds: rounds.slice(start), omitted: start }
}

function mutationPaths(name, args) {
  if (name === 'write' || name === 'edit') return [args.file_path ?? args.path].filter((p) => typeof p === 'string')
  if (name === 'str_replace_editor') {
    return ['create', 'str_replace', 'insert', 'undo_edit'].includes(args.command) && typeof args.path === 'string'
      ? [args.path]
      : []
  }
  const found = []
  const text = Object.values(args).filter((value) => typeof value === 'string').join('\n')
  for (const match of text.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/gm)) found.push(match[1].trim())
  for (const match of text.matchAll(/^\*\*\* Move to:\s*(.+)$/gm)) found.push(match[1].trim())
  if (found.length === 0 && typeof args.path === 'string') found.push(args.path)
  return [...new Set(found)]
}

function failureTail(text) {
  // The ledger states how a command ended itself, so every marker at the very end is dropped from what it said:
  // a timeout is rendered as `[timed out after Nms]` followed by the signal or exit marker.
  const body = String(text ?? '')
    .replace(/(?:\n?\[(?:exit code: \d+|killed by signal: [^\]\n]+|timed out after \d+ms)\])+\s*$/, '')
    .replace(/\[stderr\]\n?/g, '')
  const lines = body.split('\n').map((line) => line.trim()).filter(Boolean)
  return oneLine(lines.slice(-3).join(' ⏎ '), 220)
}

/** Classify every call in a round and keep the facts the ledger and the derived checks need. */
export function summarizeRound(round, startOrder = 0) {
  const summary = {
    edits: [],
    shell: [],
    reads: [],
    searches: 0,
    errors: 0,
    finalText: '',
    nextOrder: startOrder,
  }
  let order = startOrder
  let lastSay = ''
  let closing = ''
  for (const step of round.steps) {
    if (step.type === 'say') {
      lastSay = step.text
      closing = step.text
      continue
    }
    closing = ''
    order += 1
    const { name, args } = step
    const failed = step.result?.isError === true
    if (failed) summary.errors += 1
    if (MUTATING.has(name)) {
      for (const path of mutationPaths(name, args)) {
        summary.edits.push({ order, tool: name, path, ok: step.result !== undefined && !failed })
      }
    } else if (SHELLS.has(name)) {
      const command = typeof args.command === 'string' ? args.command : ''
      const exit = parseExit(step.result?.text)
      const ok = step.result !== undefined && !failed && exit.exitCode === 0 && !exit.timedOut
      summary.shell.push({
        order,
        command,
        ok,
        exitCode: exit.exitCode,
        signal: exit.signal,
        timedOut: exit.timedOut,
        background: exit.background,
        verify: isVerifyCommand(command),
        tail: ok ? '' : failureTail(step.result?.text),
        recorded: step.result !== undefined,
      })
    } else if (READS.has(name)) {
      const path = args.file_path ?? args.path
      if (typeof path === 'string') summary.reads.push(path)
    } else if (SEARCHES.has(name)) {
      summary.searches += 1
    }
  }
  summary.finalText = closing || lastSay
  summary.nextOrder = order
  return summary
}

/** Facts about the whole reviewed window that no single round shows. */
export function deriveFacts(rounds) {
  const files = []
  let editCount = 0
  let lastEdit = 0
  let order = 0
  const shell = []
  let toolErrors = 0
  const rows = []
  for (const round of rounds) {
    const summary = summarizeRound(round, order)
    order = summary.nextOrder
    rows.push(summary)
    toolErrors += summary.errors
    for (const edit of summary.edits) {
      if (!edit.ok) continue
      editCount += 1
      lastEdit = Math.max(lastEdit, edit.order)
      if (!files.includes(edit.path)) files.push(edit.path)
    }
    shell.push(...summary.shell)
  }
  const verifies = shell.filter((entry) => entry.verify && entry.recorded && !entry.background)
  const lastVerify = verifies.at(-1)
  // Ordered by when each command last ran, so that the newest failures are the ones at the end.
  const latestByCommand = new Map()
  for (const entry of shell) {
    const key = entry.command.trim()
    latestByCommand.delete(key)
    latestByCommand.set(key, entry)
  }
  const failing = [...latestByCommand.values()].filter((entry) => !entry.ok && entry.recorded && !entry.background)
  const verify = {
    ran: lastVerify !== undefined,
    last: lastVerify,
    stale: editCount > 0 && lastVerify !== undefined && lastVerify.order < lastEdit,
    missing: editCount > 0 && lastVerify === undefined,
    editsAfter: lastVerify === undefined
      ? 0
      : rows.reduce((total, summary) => total + summary.edits.filter((edit) => edit.ok && edit.order > lastVerify.order).length, 0),
  }
  return { files, editCount, commandCount: shell.length, verify, failing: failing.slice(-5), toolErrors, rows }
}

/** One compact line per action, reads and searches folded into runs. */
export function renderLedger(round, { maxLines = 40 } = {}) {
  const lines = []
  let reads = []
  let searches = []
  const flush = () => {
    if (reads.length > 0) {
      const shown = reads.slice(0, 3).map((path) => path.split(/[\\/]/).slice(-2).join('/'))
      lines.push(`read ×${reads.length} (${shown.join(', ')}${reads.length > 3 ? `, +${reads.length - 3} more` : ''})`)
      reads = []
    }
    if (searches.length > 0) {
      lines.push(`search ×${searches.length} (${searches.slice(0, 3).join('; ')}${searches.length > 3 ? '; …' : ''})`)
      searches = []
    }
  }
  for (const step of round.steps) {
    if (step.type !== 'call') continue
    const { name, args } = step
    if (READS.has(name)) {
      const path = args.file_path ?? args.path
      reads.push(typeof path === 'string' ? path : '(unknown)')
      continue
    }
    if (SEARCHES.has(name)) {
      searches.push(`${name} ${oneLine(args.pattern ?? '', 40)}`)
      continue
    }
    flush()
    const failed = step.result?.isError === true
    const mark = step.result === undefined ? '(no result recorded)' : failed ? '✗ error' : '✓'
    if (MUTATING.has(name)) {
      const paths = mutationPaths(name, args)
      lines.push(`${name} ${paths.length > 0 ? paths.join(', ') : '(path unknown)'} ${mark}`)
    } else if (SHELLS.has(name)) {
      const command = typeof args.command === 'string' ? args.command : ''
      const exit = parseExit(step.result?.text)
      const ok = step.result !== undefined && !failed && exit.exitCode === 0 && !exit.timedOut
      let outcome = '(no result recorded)'
      if (step.result !== undefined) {
        if (exit.background) outcome = '→ moved to background'
        else if (exit.timedOut) outcome = '→ timed out ✗'
        else if (exit.signal) outcome = `→ killed by ${exit.signal} ✗`
        else if (failed && exit.exitCode === 0) outcome = '→ tool error ✗'
        else outcome = `→ exit ${exit.exitCode}${ok ? '' : ' ✗'}`
      }
      const tail = !ok && step.result !== undefined && !exit.background ? ` | ${failureTail(step.result.text)}` : ''
      lines.push(`$ ${oneLine(command, 150)} ${outcome}${isVerifyCommand(command) ? ' [verify]' : ''}${tail}`)
    } else if (name === 'skill') {
      lines.push(`skill ${oneLine(args.name ?? '', 60)}`)
    } else {
      const hint = oneLine(Object.values(args).find((value) => typeof value === 'string') ?? '', 70)
      lines.push(`${name}(${hint}) ${mark}`)
    }
  }
  flush()
  const numbered = lines.map((line, index) => `${index + 1}. ${line}`)
  if (numbered.length <= maxLines) return numbered
  const head = Math.max(0, Math.min(10, Math.floor(maxLines / 3)))
  const tail = Math.max(0, maxLines - head - 1)
  return [...numbered.slice(0, head), `… ${numbered.length - head - tail} actions omitted …`, ...numbered.slice(numbered.length - tail)]
}

export function claimedText(summary, max) {
  return clip(summary.finalText.trim(), max)
}
