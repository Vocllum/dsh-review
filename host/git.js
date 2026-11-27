// Ground truth about the repository, taken once when the review starts.
//
// Everything here is read-only, bounded in time and size, and never throws: a
// missing git, a non-repository, a huge diff or a hung command only means the
// dossier says less. `GIT_OPTIONAL_LOCKS=0` keeps `git status` from refreshing
// (and therefore writing) the index, and `diff.autoRefreshIndex=false` does the
// same for `git diff`; the index file stays byte-for-byte as the author left it.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { clip } from './util.js'

const GIT_ENV = {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_PAGER: 'cat',
  LC_ALL: 'C',
}

/**
 * Settings of the user's own git config that would change what we read or parse, overridden for our
 * calls only: quoted non-ASCII names (`core.quotePath`), the `a/` `b/` prefixes of diff headers
 * (`diff.noprefix`, `diff.mnemonicPrefix`: both common in dotfiles), colour escapes in `git status`
 * (`color.ui = always`), signature lines in `git log` (`log.showSignature`), and `git diff` refreshing
 * (rewriting) the index as a side effect, which `GIT_OPTIONAL_LOCKS=0` does not stop.
 */
const GIT_CONFIG = [
  'core.quotePath=false',
  'diff.noprefix=false',
  'diff.mnemonicPrefix=false',
  'diff.srcPrefix=a/',
  'diff.dstPrefix=b/',
  'diff.autoRefreshIndex=false',
  'color.ui=never',
  'color.status=never',
  'log.showSignature=false',
].flatMap((setting) => ['-c', setting])

/** Files whose diffs are noise to a reviewer: they are summarized, not shown. */
const GENERATED = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|go\.sum|flake\.lock)$|\.min\.(?:js|css)$|\.(?:map|snap)$/

/** Run git and always resolve: `{ ok, stdout, truncated }`. */
export function runGit(args, { cwd, signal, timeoutMs = 8000, maxBuffer = 4 * 1024 * 1024 } = {}) {
  return new Promise((done) => {
    try {
      execFile(
        'git',
        [...GIT_CONFIG, ...args],
        { cwd, signal, timeout: timeoutMs, maxBuffer, encoding: 'utf8', env: { ...process.env, ...GIT_ENV }, windowsHide: true },
        (error, stdout) => {
          const truncated = error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          // `git diff --no-index` exits 1 when the files differ; that is a result, not a failure.
          const benign = error === null || truncated || error?.code === 1
          done({ ok: benign, stdout: typeof stdout === 'string' ? stdout : '', truncated })
        },
      )
    } catch {
      done({ ok: false, stdout: '', truncated: false })
    }
  })
}

const firstLine = (text) => String(text ?? '').split('\n', 1)[0].trim()

/** The text of a C-style quoted path as git prints it (escapes such as backslash-quote, backslash-t and octal bytes). */
function unquotePath(quoted) {
  const bytes = []
  const escapes = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }
  for (let i = 0; i < quoted.length; i += 1) {
    const ch = quoted[i]
    if (ch !== '\\') { bytes.push(...Buffer.from(ch)); continue }
    const octal = /^[0-7]{1,3}/.exec(quoted.slice(i + 1))
    if (octal) { bytes.push(Number.parseInt(octal[0], 8) & 0xff); i += octal[0].length; continue }
    i += 1
    bytes.push(escapes[quoted[i]] ?? quoted.charCodeAt(i))
  }
  return Buffer.from(bytes).toString('utf8')
}

// `diff --git a/x b/y`, where either path may instead be quoted (a name with a quote, a tab or a backslash in it).
const DIFF_HEADER = /^diff --git (?:"a\/((?:[^"\\]|\\.)*)"|a\/(.+?)) (?:"b\/((?:[^"\\]|\\.)*)"|b\/(.+))$/

/**
 * Split `git diff` output into per-file chunks, keeping each chunk's own header.
 * `file` is the new name; `from` is the old one when the file was renamed or copied.
 */
export function splitDiff(text) {
  const chunks = []
  let current
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      current = { file: '', lines: [line] }
      chunks.push(current)
      const match = DIFF_HEADER.exec(line)
      if (match) current.file = match[3] !== undefined ? unquotePath(match[3]) : match[4]
    } else if (current) {
      current.lines.push(line)
      const moved = /^(?:rename|copy) from (.+)$/.exec(line)
      if (moved && current.from === undefined) current.from = moved[1].startsWith('"') ? unquotePath(moved[1].slice(1, -1)) : moved[1]
    }
  }
  return chunks.map((chunk) => ({
    file: chunk.file,
    ...(chunk.from === undefined ? {} : { from: chunk.from }),
    text: chunk.lines.join('\n').replace(/\n+$/, ''),
  }))
}

const countChanges = (text) => {
  let added = 0
  let removed = 0
  for (const line of text.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added += 1
    else if (line.startsWith('-') && !line.startsWith('---')) removed += 1
  }
  return { added, removed }
}

/**
 * Fit a diff into a character budget. Files the author touched come first;
 * lockfiles and other generated output are summarized instead of shown.
 * @returns {{ text: string, shown: string[], clipped: string[], omitted: string[], generated: string[] }}
 */
export function budgetDiff(chunks, { maxChars, perFile, priority = new Set() }) {
  const ordered = [...chunks].sort((a, b) => Number(priority.has(b.file)) - Number(priority.has(a.file)))
  const parts = []
  const out = { text: '', shown: [], clipped: [], omitted: [], generated: [] }
  let used = 0
  for (const chunk of ordered) {
    if (GENERATED.test(chunk.file)) {
      const { added, removed } = countChanges(chunk.text)
      out.generated.push(`${chunk.file} (+${added} -${removed})`)
      continue
    }
    const remaining = maxChars - used
    if (remaining < 400) {
      out.omitted.push(chunk.file)
      continue
    }
    const limit = Math.min(perFile, remaining)
    const body = chunk.text.length > limit ? clip(chunk.text, limit) : chunk.text
    if (body.length < chunk.text.length) out.clipped.push(chunk.file)
    out.shown.push(chunk.file)
    parts.push(body)
    used += body.length + 1
  }
  out.text = parts.join('\n')
  return out
}

/** Whether `path` lies inside `root` (both absolute). */
function inside(root, path) {
  const rel = relative(root, path)
  return rel === '' || (rel.split(sep)[0] !== '..' && !isAbsolute(rel))
}

/**
 * The author's paths as repo-relative posix paths. Relative ones are the author's
 * (resolved against its cwd, like the file tools do), and git reports the physical
 * root, so a path written through a symlink is also tried by its real location.
 */
async function repoRelative(root, cwd, files) {
  const mapped = await Promise.all(files.filter((file) => typeof file === 'string' && file !== '').map(async (file) => {
    const absolute = isAbsolute(file) ? file : resolve(cwd, file)
    const candidates = [absolute]
    try { candidates.push(join(await realpath(dirname(absolute)), basename(absolute))) } catch { /* its directory is gone */ }
    const found = candidates.find((candidate) => inside(root, candidate))
    return found === undefined ? undefined : relative(root, found).split(sep).join('/')
  }))
  return new Set(mapped.filter((file) => file !== undefined && file !== ''))
}

/**
 * @param {string} cwd the author's working directory
 * @param {{ authorFiles?: string[], signal?: AbortSignal, maxDiffChars?: number, perFileDiffChars?: number, maxUntracked?: number }} [options]
 */
export async function gitFacts(cwd, options = {}) {
  const { authorFiles = [], signal, maxDiffChars = 24000, perFileDiffChars = 5000, maxUntracked = 12 } = options
  const base = { cwd, signal }
  const top = await runGit(['rev-parse', '--show-toplevel'], base)
  const root = firstLine(top.stdout)
  if (!top.ok || root === '') return { available: false, cwd }

  const at = { ...base, cwd: root }
  const [branch, head, subject, status, stat, diff, log, untracked] = await Promise.all([
    runGit(['symbolic-ref', '--short', '-q', 'HEAD'], at),
    runGit(['rev-parse', '--short=12', '--verify', '-q', 'HEAD'], at),
    runGit(['log', '-1', '--pretty=%s'], at),
    runGit(['status', '--short', '--branch', '-uall'], at),
    runGit(['diff', 'HEAD', '--stat=110,80', '--no-color', '--no-ext-diff'], at),
    runGit(['diff', 'HEAD', '--no-color', '--no-ext-diff', '--unified=3'], at),
    runGit(['log', '-n', '8', '--date=relative', '--pretty=format:%h  %cd  %s', '--shortstat', '--no-color'], at),
    runGit(['ls-files', '--others', '--exclude-standard', '-z'], at),
  ])

  const hasHead = head.ok && firstLine(head.stdout) !== ''
  let diffText = diff.stdout
  let statText = stat.stdout
  // What the fingerprint is made of; when any of it could not be read in full, there is no honest fingerprint.
  let reads = [head, status, untracked, diff]
  let truncated = diff.truncated
  if (!hasHead) {
    // An unborn branch has no HEAD to diff against: the index is the baseline.
    const [cached, worktree] = await Promise.all([
      runGit(['diff', '--cached', '--no-color', '--no-ext-diff', '--unified=3'], at),
      runGit(['diff', '--no-color', '--no-ext-diff', '--unified=3'], at),
    ])
    diffText = `${cached.stdout}\n${worktree.stdout}`
    statText = ''
    reads = [head, status, untracked, cached, worktree]
    truncated = cached.truncated || worktree.truncated
  }

  const priority = await repoRelative(root, cwd, authorFiles)

  const untrackedFiles = untracked.stdout.split('\0').filter(Boolean)
  // New files are invisible to `git diff`; render the ones the author created as ordinary diffs.
  const untrackedChunks = []
  const ranked = [...untrackedFiles].sort((a, b) => Number(priority.has(b)) - Number(priority.has(a)))
  for (const file of ranked.slice(0, maxUntracked)) {
    let info
    try { info = await lstat(join(root, file)) } catch { continue }
    if (!info.isFile() || info.size > 200 * 1024) continue
    const rendered = await runGit(['diff', '--no-index', '--no-color', '--no-ext-diff', '--unified=3', '--', '/dev/null', file], at)
    if (rendered.stdout.trim() === '') continue
    for (const chunk of splitDiff(rendered.stdout)) untrackedChunks.push({ file, text: chunk.text })
  }

  const trackedChunks = splitDiff(diffText)
  const chunks = [...trackedChunks, ...untrackedChunks]
  const budgeted = budgetDiff(chunks, { maxChars: maxDiffChars, perFile: perFileDiffChars, priority })

  // `git diff` cannot see edits to files git does not track yet, so stamp those by size and mtime.
  const stamps = []
  for (const file of untrackedFiles.slice(0, 2000)) {
    try {
      const info = await lstat(join(root, file))
      stamps.push(`${file}\t${info.size}\t${Math.trunc(info.mtimeMs)}`)
    } catch {
      stamps.push(`${file}\t-`)
    }
  }
  // A read that failed or timed out leaves holes in the picture: two such fingerprints would differ (or agree)
  // for no reason, so say "unknown" instead of a value that cannot be compared.
  const fingerprint = reads.every((read) => read.ok)
    ? createHash('sha1')
      .update(`${firstLine(head.stdout)}\0${status.stdout}\0${diffText}\0${stamps.join('\n')}`)
      .digest('hex')
    : undefined

  return {
    available: true,
    cwd,
    root,
    branch: firstLine(branch.stdout) || '(detached HEAD)',
    head: hasHead ? firstLine(head.stdout) : undefined,
    headSubject: hasHead ? firstLine(subject.stdout) : undefined,
    status: clip(status.stdout.trim(), 4000),
    stat: clip(statText.trim(), 4000),
    diff: budgeted,
    diffTruncated: truncated,
    // A renamed file changed under both names.
    changedFiles: [...new Set([...trackedChunks.flatMap((chunk) => [chunk.file, chunk.from]).filter(Boolean), ...untrackedFiles])],
    changedFileCount: new Set([...trackedChunks.map((chunk) => chunk.file).filter(Boolean), ...untrackedFiles]).size,
    untracked: untrackedFiles,
    // How many untracked files got a diff of their own: some of the first few may be too large, empty or not regular files.
    untrackedShown: untrackedChunks.length,
    recent: clip(log.stdout.trim(), 3000),
    fingerprint,
    priority: [...priority],
  }
}

/** The state of the work tree reduced to one comparable value; `undefined` when git is unusable or a read of it failed. */
export async function fingerprint(cwd, signal) {
  const facts = await gitFacts(cwd, { signal, maxDiffChars: 0, maxUntracked: 0 })
  return facts.available ? facts.fingerprint : undefined
}
