// The evidence handed to the reviewer.
//
// A reviewer that only sees chat prose cannot tell what the author really did, so
// this assembles ground truth instead: the user's words verbatim, what the author
// claimed, a ledger of the edits and commands it actually ran with exit codes,
// warning signs computed by comparing claims, ledger and git, and the real diff.
// The author's reasoning is deliberately left out: the reviewer judges results,
// not intentions.
//
// Everything in here is text written by other people or models, so every
// verbatim block is fenced with a fence the text cannot close.

import { isAbsolute, relative, resolve, sep } from 'node:path'
import { gitFacts } from './git.js'
import { analyze, claimedText, deriveFacts, renderLedger, selectWindow } from './transcript.js'
import { clip, fence, oneLine, plural } from './util.js'

const PASS_CLAIM = /\b(?:all\s+)?(?:tests?|specs?|checks?|build|lint(?:ing)?|type-?check(?:s|ing)?)\b[^.\n]{0,40}\b(?:pass(?:es|ed|ing)?|green|succeed(?:s|ed)?|clean|ok)\b|\ball (?:checks|tests) (?:pass|are passing)\b|测试[^。\n]{0,10}通过|构建成功|检查通过|lint\s*通过/i

const DEFAULT_BUDGET = 60000

/**
 * `path` as git names it: relative to the repository root, with forward slashes; `undefined` outside the repository.
 * A relative path is the author's own, so it is read from the directory the author worked in, not from the root.
 */
const rel = (root, cwd, path) => {
  const absolute = isAbsolute(path) ? path : resolve(cwd, path)
  const value = relative(root, absolute)
  // `..data.js` is a file in the repository; only `..` and `../x` leave it.
  return value === '..' || value.startsWith(`..${sep}`) || isAbsolute(value) ? undefined : value.split(sep).join('/')
}

/** One line however the text was written (paths, tool names and directory names may hold newlines), cut in the middle when it runs on. */
const flat = (value, max) => clip(String(value ?? '').replace(/\s+/g, ' ').trim(), max).replace(/\s+/g, ' ')

/** Names for one line: each cut short, the whole kept near `max` characters, the rest counted. */
function nameList(list, max = 1000) {
  const shown = []
  let used = 0
  for (const name of list) {
    const piece = oneLine(name, 120)
    if (shown.length > 0 && used + piece.length + 2 > max) break
    shown.push(piece)
    used += piece.length + 2
  }
  return shown.length < list.length ? `${shown.join(', ')}, +${list.length - shown.length} more` : shown.join(', ')
}

/** Warning signs, each one a lead for the reviewer and none of them a verdict. */
export function warningSigns({ facts, rounds, git, root, cwd = root }) {
  const signs = []
  const { verify } = facts
  if (verify.missing) {
    signs.push(`The author changed ${plural(facts.files.length, 'file')} but ran no test, lint, type-check or build command in the reviewed window.`)
  } else if (verify.stale) {
    const last = verify.last
    signs.push(`The last verification command (\`${oneLine(last.command, 100)}\`, ${last.ok ? 'passed' : `exit ${last.exitCode ?? last.signal}`}) ran before ${plural(verify.editsAfter, 'later edit')}; whatever changed after it is unverified.`)
  }
  for (const entry of facts.failing) {
    signs.push(`This command was still failing the last time it ran: \`${oneLine(entry.command, 110)}\` → ${entry.timedOut ? 'timed out' : entry.signal ? `killed by ${entry.signal}` : `exit ${entry.exitCode}`}${entry.tail ? ` (${entry.tail})` : ''}`)
  }
  if (facts.toolErrors > 0) signs.push(`${plural(facts.toolErrors, 'tool call')} returned an error.`)

  const lastClosing = rounds.map((round) => round.finalText).filter(Boolean).at(-1) ?? ''
  if (PASS_CLAIM.test(lastClosing)) {
    if (!verify.ran) {
      signs.push('The author\'s closing message claims something passes, but no verification command appears in the ledger.')
    } else if (!verify.last.ok) {
      signs.push(`The author\'s closing message claims something passes, but the last verification command exited ${verify.last.exitCode ?? verify.last.signal}.`)
    }
  }

  if (git?.available) {
    const changed = new Set(git.changedFiles ?? [])
    // git has already put the author's files where it keeps its own paths: relative to the repository root, resolved from the
    // author's directory (and through symlinks). A git result without that list is compared lexically.
    const edited = Array.isArray(git.priority)
      ? git.priority
      : [...new Set(facts.files.map((path) => rel(root, cwd, path)).filter((path) => path !== undefined))]
    const silent = edited.filter((path) => !changed.has(path))
    if (silent.length > 0) {
      signs.push(`The author edited these files but git shows no change in them (committed, reverted, or outside the repository): ${silent.slice(0, 6).map((path) => oneLine(path, 160)).join(', ')}${silent.length > 6 ? ', …' : ''}`)
    }
    const editedSet = new Set(edited)
    const unexplained = [...changed].filter((path) => !editedSet.has(path))
    if (facts.files.length > 0 && unexplained.length > 0) {
      signs.push(`These files changed in the work tree without an edit in the ledger (shell redirects, generators, the user's own edits, or work from before the window): ${unexplained.slice(0, 8).map((path) => oneLine(path, 160)).join(', ')}${unexplained.length > 8 ? `, +${unexplained.length - 8} more` : ''}`)
    }
  }
  return signs
}

function previousReviewSection(previous) {
  if (previous === undefined) return []
  const lines = ['## Previous review in this session', `It ended: ${oneLine(previous.summary, 200)}`]
  const findings = Array.isArray(previous.review?.findings) ? previous.review.findings : []
  // A notice is stored in the session and read back later, possibly written by another version: skip what is not a finding.
  const listed = findings.filter((finding) => typeof finding?.title === 'string' && finding.title.trim() !== '').slice(0, 20)
  if (listed.length > 0) {
    lines.push('', 'Its findings, so you can check whether the author addressed them:')
    for (const finding of listed) {
      lines.push(`- [${oneLine(finding.severity, 12)}] ${oneLine(finding.title, 140)} — ${oneLine(finding.location, 80)}`)
    }
  }
  return [...lines, '']
}

/** `diffRoom` is the room the diff was asked to fit in: git is trusted to keep to it, and the dossier does not rely on that. */
function gitSection(git, note, diffRoom) {
  if (!git?.available) {
    return ['## Git', 'The project directory is not a git repository (or git is unavailable), so there is no diff. Work from the ledger and read the files the author touched.', '']
  }
  const lines = [
    '## Git',
    `- Repository root: \`${oneLine(git.root, 300)}\``,
    `- Branch: \`${oneLine(git.branch, 200)}\`${git.head ? `, HEAD \`${oneLine(git.head, 64)}\` "${oneLine(git.headSubject ?? '', 100)}"` : ' (no commits yet)'}`,
    `- Changed in the work tree against HEAD: ${plural(git.changedFileCount, 'file')}${git.untracked.length > 0 ? ` (${git.untracked.length} untracked)` : ''}`,
  ]
  if (git.status) lines.push('', '### Status', fence(clip(git.status, 4000)))
  if (git.stat) lines.push('', '### Diffstat against HEAD', fence(clip(git.stat, 4000)))
  if (git.recent) lines.push('', '### Recent commits', fence(clip(git.recent, 3000)))
  const { diff } = git
  lines.push('', '### Work-tree diff against HEAD')
  if (diff.text.trim() === '') {
    lines.push('(no textual diff: the work tree matches HEAD, or every change is in a file that is summarized below)')
  } else {
    lines.push(fence(clip(diff.text, diffRoom), 'diff'))
  }
  const notes = []
  if (diff.clipped.length > 0) notes.push(`clipped to fit: ${nameList(diff.clipped)}`)
  if (diff.omitted.length > 0) notes.push(`not shown (out of room): ${nameList(diff.omitted)}`)
  if (diff.generated.length > 0) notes.push(`generated or lock files, not shown: ${nameList(diff.generated)}`)
  if (git.untracked.length > git.untrackedShown) notes.push(`${git.untracked.length - git.untrackedShown} more untracked file(s) not shown`)
  if (git.diffTruncated) notes.push('the diff was larger than the capture limit')
  if (notes.length > 0) lines.push('', `Diff notes: ${notes.join('; ')}. Read these files directly (${note}) when they matter.`)
  return [...lines, '']
}

/** Drop an empty line that follows an empty line. Only whole lines of the dossier are compared, so nothing inside a fence is touched. */
const tidy = (lines) => lines.filter((line, index) => line !== '' || lines[index - 1] !== '')

/** A ledger entry as one line: it names paths and tools the author chose, which may hold newlines or run on for thousands of characters. */
const ledgerLine = (line) => flat(line, 480)

/**
 * @param {object} input
 * @param {readonly object[]} input.messages `session.deriveMessages()`
 * @param {number} input.turns how many recent rounds to review
 * @param {string} input.cwd the author's working directory
 * @param {number} input.budget soft cap on the dossier size, in characters
 * @param {AbortSignal} [input.signal]
 * @param {typeof gitFacts} [input.git] injectable for tests
 */
export async function buildDossier({ messages, turns, cwd, budget, signal, git = gitFacts }) {
  const analysis = analyze(messages)
  const requestRounds = analysis.rounds.filter((round) => round.kind === 'request')

  // A budget that is missing or not a number would turn every cap below into NaN, and `clip(text, NaN)` is the empty string.
  const room = Number.isFinite(budget) && budget > 0 ? budget : DEFAULT_BUDGET
  const window = selectWindow(analysis.rounds, turns)
  // Work whose request survives only inside the summary: there the summary is the one account of what was asked.
  const carried = window.rounds.some((round) => round.kind === 'carried')
  const facts = deriveFacts(window.rounds)
  const total = window.rounds.length
  // The caps are the ones for one or two rounds; a longer window shares them, so that it stays near the budget as a whole.
  const crowd = Math.max(1, total / 2)
  const requestCap = Math.max(400, Math.floor(Math.min(6000, Math.max(1500, room * 0.12)) / crowd))
  const claimCap = Math.max(400, Math.floor(Math.min(5000, Math.max(1200, room * 0.1)) / crowd))
  const ledgerLines = Math.max(8, Math.floor(80 / Math.max(1, total)))

  const lines = ['# Dossier', '']
  lines.push('## Scope')
  lines.push(`- Working directory of the author: \`${oneLine(cwd, 300)}\``)
  if (total === 0) {
    lines.push('- The conversation has no requests or tool calls to look at, so this review covers the work tree as it stands.')
  } else {
    lines.push(window.omitted > 0
      ? `- Reviewing the last ${plural(total, 'round')} of ${analysis.rounds.length} in this session; ${plural(window.omitted, 'earlier round')} not included.`
      : `- Reviewing the whole session so far: ${plural(total, 'round')}.`)
  }
  if (analysis.skills.length > 0) lines.push(`- Skills the author loaded: ${analysis.skills.slice(0, 8).map((name) => oneLine(name, 60)).join(', ')}`)
  const priorContext = analysis.priorContext.trim()
  if (analysis.compacted) {
    lines.push(`- The session was compacted: older history, including the user's own messages from before the compaction, now exists only as the summary below. The author's own model wrote it, so it is the author's account of the earlier requests and work. It is not the user's words and it is not evidence: check it against the files and the diff.`)
    if (priorContext !== '') lines.push('', fence(clip(priorContext, Math.floor(room * (carried ? 0.15 : 0.08)))), '')
  }
  lines.push('')
  lines.push(...previousReviewSection(analysis.previousReview))

  window.rounds.forEach((round, position) => {
    const summary = facts.rows[position]
    const heading = round.kind === 'review-followup'
      ? `## Round ${position + 1} of ${total}: the author responding to a previous review`
      : round.kind === 'carried'
        ? `## Round ${position + 1} of ${total}: work continuing a request that was compacted away`
        : `## Round ${position + 1} of ${total}: user request`
    lines.push(heading)
    if (round.kind === 'review-followup') {
      lines.push(`The previous review's headline was: ${oneLine(round.request, 200)}`)
    } else if (round.kind === 'carried') {
      lines.push('The user\'s own words for this request were folded into the session summary (see Scope), so they cannot be quoted. Judge the work against that summary, and against what the files and the diff really show.')
    } else {
      lines.push('### The user asked (verbatim)', fence(clip(round.request.trim() || '(empty message)', requestCap)))
      if (round.attachments.length > 0) {
        lines.push(`(attached: ${round.attachments.slice(0, 8).join(', ')}${round.attachments.length > 8 ? `, +${round.attachments.length - 8} more` : ''})`)
      }
    }
    const ledger = renderLedger(round, { maxLines: ledgerLines }).map(ledgerLine)
    lines.push('', '### What the author did (from the tool log)')
    lines.push(ledger.length > 0 ? ledger.join('\n') : '(no tool calls)')
    const closing = claimedText(summary, claimCap)
    lines.push('', '### What the author said when it finished (claims to check)')
    lines.push(closing === '' ? '(no closing message)' : fence(closing))
    lines.push('')
  })

  const head = tidy(lines).join('\n')

  const diffRoom = Math.max(6000, Math.min(26000, room - head.length - 4000))
  const gitInfo = await git(cwd, {
    authorFiles: facts.files,
    signal,
    maxDiffChars: diffRoom,
    perFileDiffChars: 5000,
  })
  // No conversation to speak of and nothing changed in the work tree: there is nothing a reviewer could look at.
  if (total === 0 && !analysis.compacted && !(gitInfo.available && gitInfo.changedFileCount > 0)) return { ok: false, reason: 'nothing-to-review' }
  const root = gitInfo.available ? gitInfo.root : cwd
  const allSigns = warningSigns({ facts, rounds: facts.rows, git: gitInfo, root, cwd })
  const signLines = allSigns.length === 0
    ? ['## Warning signs', 'None found by the mechanical checks. That says nothing about correctness.', '']
    : ['## Warning signs (computed mechanically; leads to check, not conclusions)', ...allSigns.map((sign) => `- ${sign}`), '']

  const note = gitInfo.available ? `\`${oneLine(root, 300)}\`, or your working copy` : 'in the project'
  const text = [head, ...tidy([...signLines, ...gitSection(gitInfo, note, diffRoom)])].join('\n').trimEnd()

  return {
    ok: true,
    text,
    git: gitInfo,
    root,
    stats: {
      rounds: total,
      omittedRounds: window.omitted,
      edits: facts.editCount,
      files: facts.files.length,
      commands: facts.commandCount,
      compacted: analysis.compacted,
      carried,
      chars: text.length,
      warnings: allSigns.length,
      verifyRan: facts.verify.ran,
      diffShown: gitInfo.available ? gitInfo.diff.shown.length : 0,
      diffClipped: gitInfo.available ? gitInfo.diff.clipped.length : 0,
      diffOmitted: gitInfo.available ? gitInfo.diff.omitted.length : 0,
    },
    authorFiles: facts.files,
    latestRequest: requestRounds.at(-1)?.request ?? '',
  }
}
