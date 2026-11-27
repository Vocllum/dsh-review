// Keeping the reviewer's hands off the project.
//
// The reviewer never gets the harness's own `bash`. Its tools are an allow-list
// (anything not named is invisible to it, including tools installed after this
// plugin) plus one shell of its own, `review_exec` (see exec.js), whose
// containment this plugin controls:
//
//  sandbox  `review_exec` runs every command through the harness's sandbox
//           provider (bwrap, Landlock or Seatbelt) under a `workspace-write`
//           policy whose workspace root is the reviewer's private scratch
//           directory. The kernel then makes everything else read-only, the
//           project included: a write there fails with "Read-only file system".
//           That is enforcement, not etiquette, and it is probed before every
//           review (a write into the project must not reach the disk).
//
//  guard    The fallback when the deployment has no usable sandbox: commands run
//           unconfined, but a best-effort filter (below) refuses the ones that
//           mutate files outside the scratch area or change git or dependency
//           state. A shell can always be talked into something a filter did not
//           foresee, so the delivered review says which layer was in force.
//
// Independently of both, the reviewer's own session is forced to `read-only`,
// so a tool that somehow slipped past the allow-list still cannot write, and the
// plugin compares a fingerprint of the work tree before and after the review.

import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, isAbsolute } from 'node:path'

/** Global tools every reviewer may use: look at files. Writing and running are not among them. */
export const READ_TOOLS = ['read', 'read_image', 'glob', 'grep']

/** The scope-local shell tool built by exec.js. It is registered by this plugin, not restricted. */
export const EXEC_TOOL = 'review_exec'

/**
 * Tools that are never handed to a reviewer, whatever the user lists in `extraTools`: they edit files or run commands
 * outside `review_exec`, start or message other agents (an agent the reviewer starts is not inside the reviewer's
 * fence), or change the profile and schedules.
 */
const NEVER_FOR_REVIEWERS = new Set(['bash', 'write', 'edit', 'multiedit', 'subagent', 'subagent_fork', 'send_message', 'wait_agent', 'list_agents', 'workflow', 'plugin_manager', 'create_worktree'])
const NEVER_PREFIXES = ['team_task_', 'schedule_']
export const neverForReviewers = (name) => NEVER_FOR_REVIEWERS.has(name) || NEVER_PREFIXES.some((prefix) => String(name).startsWith(prefix))

/**
 * The allow-list for `tools.restrict`, which throws on names that are not global tools.
 * @param {{ known: Iterable<string>, extra?: string[] }} input names of the tools that exist, and extras the user configured
 * @returns {{ allow: string[], missing: string[], refused: string[] }} the names that exist; `missing` lists configured
 *   extras that do not exist and `refused` those that exist but may never be given to a reviewer
 */
export function toolAllowList({ known, extra = [] }) {
  const exists = new Set(known)
  const wanted = [...new Set(extra)]
  const refused = wanted.filter(neverForReviewers)
  const granted = wanted.filter((name) => !neverForReviewers(name))
  const allow = [...new Set([...READ_TOOLS, ...granted].filter((name) => exists.has(name)))]
  const missing = granted.filter((name) => !exists.has(name))
  return { allow, missing, refused }
}

const SCRATCH_PREFIX = 'dsh-review-'
const SCRATCH_ID_BYTES = 4
// Exactly what makeWorkspace generates: a user's own `dsh-review-notes` directory must never match.
const SCRATCH_NAME = new RegExp(`^${SCRATCH_PREFIX}[0-9a-f]{${SCRATCH_ID_BYTES * 2}}$`)

/** The platform temp dir as a physical path (sandboxes reject symlinked roots). */
export function physicalTmp() {
  const base = tmpdir()
  try { return realpathSync(base) } catch { return base }
}

/**
 * A fresh private workspace for one reviewer: `work/` is its working copy and
 * default directory, `tmp/` its TMPDIR, `cache/` holds tool caches. Everything
 * lives under one directory so one writable root covers it.
 * @returns {Promise<{ scratch: string, work: string, tmp: string, cache: string }>}
 */
export async function makeWorkspace(base = physicalTmp()) {
  const scratch = join(base, `${SCRATCH_PREFIX}${randomBytes(SCRATCH_ID_BYTES).toString('hex')}`)
  await mkdir(scratch, { recursive: false, mode: 0o700 })
  const dirs = { scratch, work: join(scratch, 'work'), tmp: join(scratch, 'tmp'), cache: join(scratch, 'cache') }
  for (const dir of [dirs.work, dirs.tmp, dirs.cache]) await mkdir(dir, { recursive: true, mode: 0o700 })
  return dirs
}

/** Delete a workspace made by {@link makeWorkspace}; refuses anything else. */
export async function removeWorkspace(scratch, base = physicalTmp()) {
  if (typeof scratch !== 'string' || !SCRATCH_NAME.test(basename(scratch)) || dirname(resolve(scratch)) !== resolve(base)) return false
  // `/tmp/link/../dsh-review-…` passes the checks above, which resolve `..` lexically, but the kernel would
  // resolve it through the symlink and delete somewhere else. A path made by makeWorkspace has no such segments.
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(scratch)) return false
  try { await rm(resolve(scratch), { recursive: true, force: true, maxRetries: 2 }) } catch { return false }
  return true
}

/** Remove workspaces left behind by a crashed run. Best effort; never throws. */
export async function sweepStaleWorkspaces({ base = physicalTmp(), olderThanMs = 12 * 3600 * 1000, now = Date.now() } = {}) {
  let removed = 0
  let names = []
  try { names = await readdir(base) } catch { return removed }
  for (const name of names) {
    if (!SCRATCH_NAME.test(name)) continue
    const path = join(base, name)
    try {
      const info = await stat(path)
      if (info.isDirectory() && now - info.mtimeMs > olderThanMs && await removeWorkspace(path, base)) removed += 1
    } catch { /* raced with another cleanup */ }
  }
  return removed
}

/**
 * Directories a guard-mode reviewer may write to: its scratch area and the
 * system temp dirs, except any temp dir that contains the project (a project
 * living under /tmp must not be writable because of where it lives). With
 * `temp: false` it is the scratch area alone, for a filter that backs up a sandbox
 * which only partly enforces: there the temp dirs are the very thing it cannot rely on.
 */
export function guardRoots({ scratch, projectRoots = [], extra = [], temp = true }) {
  const physical = (path) => { try { return realpathSync(path) } catch { return path } }
  const temps = new Set(['/tmp', '/var/tmp'])
  try { temps.add(tmpdir()) } catch { /* no temp dir configured */ }
  for (const temp of [...temps]) temps.add(physical(temp))
  const projects = projectRoots.filter(Boolean).flatMap((root) => [root, physical(root)])
  const contains = (parent, child) => {
    const rel = relative(parent, child)
    return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel))
  }
  // A temp dir that holds the project is no scratch space, whichever of its names is used: a symlink to
  // `/real` does not stay writable because only `/real` was compared with the project's physical path.
  const holdsProject = (temp) => projects.some((project) => contains(temp, project) || contains(physical(temp), project))
  const usable = temp ? [...temps].filter((dir) => !holdsProject(dir)) : [] // `temp: false`: the scratch area and nothing else
  const roots = [...new Set([scratch, physical(scratch), ...extra, ...usable])]
  return roots.map((root) => root.replace(/\/+$/, '') || '/')
}

/** @deprecated kept for tests of the shell filter; prefer {@link guardRoots}. */
export function tempRoots(extra = []) {
  const roots = new Set(['/tmp', '/var/tmp', ...extra])
  try { roots.add(tmpdir()) } catch { /* no temp dir configured */ }
  for (const root of [...roots]) {
    try { roots.add(realpathSync(root)) } catch { /* not there */ }
  }
  return [...roots].map((root) => root.replace(/\/+$/, '') || '/')
}

// ---------------------------------------------------------------------------
// The guard-mode shell filter
// ---------------------------------------------------------------------------

/** Characters that end a shell word when they are not quoted. */
const WORD_END = /[\s;&|<>()]/

/**
 * The heredoc operator at `text[at]` (`<<EOF`, `<<-'EOF'`, `<< "EOF"`): where its delimiter word ends and
 * the delimiter itself, which closes the body on a later line. `undefined` for anything else: a here-string
 * (`<<<`), a missing or empty delimiter, a delimiter whose quote never closes.
 */
function heredocAt(text, at) {
  if (text[at] !== '<' || text[at + 1] !== '<' || text[at + 2] === '<' || text[at - 1] === '<') return undefined
  let pos = at + 2
  const stripTabs = text[pos] === '-'
  if (stripTabs) pos += 1
  while (text[pos] === ' ' || text[pos] === '\t') pos += 1
  const start = pos
  let quote = ''
  for (; pos < text.length; pos += 1) {
    const ch = text[pos]
    if (quote) {
      if (ch === '\\' && quote === '"') pos += 1
      else if (ch === quote) quote = ''
    } else if (ch === '\\') pos += 1
    else if (ch === "'" || ch === '"') quote = ch
    else if (WORD_END.test(ch)) break
  }
  pos = Math.min(pos, text.length)
  if (quote) return undefined
  const delimiter = shellWords(text.slice(start, pos))[0]
  return delimiter ? { end: pos, delimiter, stripTabs } : undefined
}

/** Where the bodies of `heredocs`, which begin on the line at `from`, end: just past the last closing line. `undefined` when one never closes. */
function heredocBodiesEnd(text, from, heredocs) {
  let pos = from
  for (const { delimiter, stripTabs } of heredocs) {
    for (;;) {
      if (pos >= text.length) return undefined
      const eol = text.indexOf('\n', pos)
      const line = text.slice(pos, eol === -1 ? text.length : eol)
      pos = eol === -1 ? text.length : eol + 1
      if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) break
    }
  }
  return pos
}

/** Whether one of these simple commands is a shell: a heredoc fed to a shell is a script to judge, not data to skip. */
const runsShell = (simples) => simples.some((simple) => {
  const name = commandWords(parseSimple(simple).words)[0]
  return name !== undefined && SHELLS.has(name.split('/').pop())
})

/**
 * Split into simple commands on ; && || | & and newlines, honouring quotes and backslashes.
 * A `# comment` is dropped (an apostrophe in it must not open a quote that swallows the commands
 * after it) and so is the body of a heredoc (`cat > f <<'EOF'` ... `EOF`): it is data, and a `>` or
 * the word `install` in it is not a command. Whenever that is in doubt (a body that never closes,
 * one fed to a shell, arithmetic on the same line) every line is judged as a command, as before.
 */
export function splitCommands(command) {
  const parts = []
  let current = ''
  let quote = ''
  let wordStart = true // the next character begins a word, so a `#` there starts a comment
  let lineStart = 0 // index in `parts` of the first command of the current line
  let heredocs = [] // opened on the current line; their bodies begin on the next
  let arithmetic = false // `((` or `$((` seen: a `<<` after it may be a shift rather than a heredoc
  const text = String(command ?? '')
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      current += ch
      if (ch === '\\' && quote === '"' && i + 1 < text.length) { current += text[(i += 1)]; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '\\' && i + 1 < text.length) {
      current += ch + text[(i += 1)]
      if (text[i] !== '\n') wordStart = false // backslash-newline is a continuation, not part of a word
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; wordStart = false; continue }
    if (ch === '#' && wordStart) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1
      continue
    }
    wordStart = WORD_END.test(ch)
    const next = text[i + 1]
    if (ch === '(' && next === '(') arithmetic = true
    if (ch === '<' && !arithmetic) {
      const heredoc = heredocAt(text, i)
      if (heredoc) {
        heredocs.push(heredoc)
        current += text.slice(i, heredoc.end)
        i = heredoc.end - 1
        wordStart = false
        continue
      }
    }
    const isSep = ch === ';' || ch === '\n'
      || (ch === '&' && next === '&') || (ch === '|' && next === '|')
      || (ch === '|' && text[i - 1] !== '>') // `>|` is a redirection that overrides noclobber, not a pipe
      || (ch === '&' && next !== '>' && text[i - 1] !== '>' && text[i - 1] !== '&' && text[i - 1] !== '<')
    if (isSep) {
      if (current.trim()) parts.push(current.trim())
      current = ''
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) i += 1
      if (ch === '\n') {
        if (heredocs.length > 0 && !runsShell(parts.slice(lineStart))) {
          const end = heredocBodiesEnd(text, i + 1, heredocs)
          if (end !== undefined) i = end - 1
        }
        heredocs = []
        lineStart = parts.length
      }
      continue
    }
    current += ch
  }
  if (current.trim()) parts.push(current.trim())
  return parts
}

/** Shell-ish words with quotes removed. Redirections are returned as ordinary words. */
export function shellWords(simple) {
  const words = []
  let current = ''
  let quote = ''
  let started = false
  const text = String(simple ?? '')
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === quote) { quote = ''; continue }
      if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        i += 1
        if (text[i] !== '\n') current += text[i]
        continue
      }
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; started = true; continue }
    if (ch === '\\' && i + 1 < text.length) {
      i += 1
      if (text[i] !== '\n') { current += text[i]; started = true } // backslash-newline is a line continuation: it vanishes
      continue
    }
    if (/\s/.test(ch)) {
      if (started || current) words.push(current)
      current = ''
      started = false
      continue
    }
    current += ch
    started = true
  }
  if (started || current) words.push(current)
  return words
}

const WRAPPERS = new Set(['env', 'sudo', 'doas', 'nohup', 'time', 'command', 'builtin', 'exec', 'nice', 'ionice', 'stdbuf', 'xargs', 'timeout', 'setsid'])
/** The options of a wrapper that take the next word as their value, so the value is not mistaken for the command it runs. */
const WRAPPER_VALUE_OPTIONS = {
  timeout: ['-s', '--signal', '-k', '--kill-after'],
  nice: ['-n', '--adjustment'],
  ionice: ['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '--pgid', '-u', '--uid'],
  env: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'],
  xargs: ['-I', '-n', '-P', '-L', '-d', '-E', '-s', '-a', '--max-args', '--max-procs', '--max-lines', '--delimiter', '--arg-file', '--eof'],
  stdbuf: ['-i', '-o', '-e', '--input', '--output', '--error'],
  exec: ['-a'],
}
/** Words that start a command inside a compound one (`do rm "$f"`, `then git checkout`, `{ rm x`): the command is what follows. */
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{'])
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash'])
const MAX_SHELL_DEPTH = 3
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env'])

const GIT_MUTATORS = new Set([
  'add', 'am', 'bisect', 'checkout', 'checkout-index', 'cherry-pick', 'clean', 'clone', 'commit', 'commit-tree',
  'fetch', 'filter-branch', 'gc', 'init', 'merge', 'mergetool', 'mv', 'pull', 'push', 'rebase', 'repack',
  'replace', 'reset', 'restore', 'revert', 'rm', 'sparse-checkout', 'switch', 'update-index', 'update-ref',
  'write-tree', 'prune', 'maintenance', 'symbolic-ref', 'read-tree', 'pack-refs', 'fast-import', 'lfs', 'annex', 'stage',
])
const READ_ONLY_FLAGS = /^-(?:a|r|v|vv|l|n\d*|i|q)$|^--(?:list|show-current|all|remotes|verbose|contains|no-contains|merged|no-merged|points-at|sort|format|column|no-column|color|no-color|abbrev|ignore-case|omit-empty|verify|get|get-all|get-regexp|get-urlmatch|name-only|show-origin|show-scope|null)(?:=.*)?$/

const FILE_MUTATORS = new Set([
  'rm', 'rmdir', 'mv', 'cp', 'ln', 'link', 'unlink', 'chmod', 'chown', 'chgrp', 'truncate', 'dd', 'install', 'mkdir',
  'touch', 'tee', 'patch', 'shred', 'rsync', 'mkfifo', 'mknod', 'sponge', 'ed', 'ex',
])
const INSTALLERS = {
  npm: /^(?:install|i|ci|add|remove|rm|uninstall|un|update|up|upgrade|link|unlink|publish|version|dedupe|prune|rebuild|init|create)$/, // `npm audit fix` is handled by judgeCommand
  pnpm: /^(?:install|i|add|remove|rm|uninstall|update|up|upgrade|link|unlink|publish|dedupe|prune|rebuild|init|create|import|patch)$/,
  yarn: /^(?:install|add|remove|up|upgrade|link|unlink|publish|dedupe|init|create|import|patch|set)$/,
  bun: /^(?:install|i|add|remove|rm|update|link|unlink|publish|init|create|patch)$/,
  pip: /^(?:install|uninstall|download|wheel|cache)$/,
  pip3: /^(?:install|uninstall|download|wheel|cache)$/,
  uv: /^(?:add|remove|sync|lock|pip|init|venv|tool|python)$/,
  poetry: /^(?:add|remove|install|update|lock|init|build|publish|self)$/,
  cargo: /^(?:install|add|remove|update|clean|fix|publish|init|new|yank|login)$/,
  go: /^(?:get|install|generate|mod|work|clean)$/,
  gem: /^(?:install|uninstall|update|cleanup)$/,
  bundle: /^(?:install|update|add|remove|clean)$/, // `bundle exec rspec` runs tests; it is not an installer
  composer: /^(?:install|update|require|remove|init|create-project)$/,
}
const PRIVILEGED = new Set(['sudo', 'su', 'doas', 'pkexec', 'apt', 'apt-get', 'dpkg', 'yum', 'dnf', 'apk', 'brew', 'snap', 'systemctl', 'service', 'crontab'])
/**
 * Commands that hand the work to another process or machine: a service manager or bus, a container runtime, a remote
 * shell, a terminal multiplexer's server, a scheduler. What they do happens outside the sandbox and outside the text of
 * the command, so they are refused whatever protects the reviewer: a sandbox confines file effects, not who is asked to
 * act. (Raw sockets and interpreters can still do the same; this stops the ordinary ways, it is not a wall.)
 */
const CHANNELS = new Set(['systemd-run', 'busctl', 'gdbus', 'dbus-send', 'dbus-launch', 'dbus-run-session', 'machinectl', 'docker', 'podman', 'nerdctl', 'nsenter', 'ssh', 'scp', 'sftp', 'launchctl', 'osascript', 'tmux', 'screen', 'zellij'])
/**
 * Channels whose names are also what a project calls a script of its own (`./batch`, `scripts/at`, `bin/ctr`): the job
 * scheduler and containerd's client are refused as programs, and let through as files of the project or the scratch area.
 */
const SCRIPT_NAMED_CHANNELS = new Set(['at', 'batch', 'ctr'])
/** Tools whose bare invocation installs dependencies, unless it only asks for help or a version. */
const BARE_INSTALLS = new Set(['yarn', 'bundle'])
const INFO_FLAG = /^(?:-v|-V|-h|--version|--help)$/
/** `perl -i`, `-pi`, `-i.bak`, `-lpi`; not `-Mstrict` or `-MList::Util`, which merely contain an `i`. */
const PERL_IN_PLACE = /^-(?:[acnpsStTuUvwWX]|[0l][0-7]*(?![0-7]))*i/ // a run of digits is taken whole, or a long one could be split in exponentially many ways
/** curl: `-o f`, `-O`, `-sSLo f`, `-ofile`, `--output=f`, `--remote-name`. Only curl's boolean letters may precede the `o`, so `-Hcontent-type: x` is not an output flag. */
const CURL_OUTPUT = /^(?:-[#0-9aBfgGhiIjJklLMnNpqRsSvVZ]*[oO].*|--output(?:-dir)?(?:=.*)?|--remote-name(?:-all)?)$/
/** wget: `-O f`, `-qO f`, `-Ofile`, `-P d`, `-o log`, `--output-document=f`, `--directory-prefix=d`. */
const WGET_OUTPUT = /^(?:-[cdqvrNSbxkpmHL]*[OPoa].*|--(?:output-document|directory-prefix|output-file|append-output)(?:=.*)?)$/

const TMP_VAR = /^\$\{?(?:TMPDIR|TMP|TEMP)\}?(?:\/|$)/

const insideRoots = (path, roots) => roots.some((root) => path === root || path.startsWith(`${root}/`))

/**
 * Whether a command word names a file of the project (or of the scratch area) rather than a program on the PATH: it has a
 * directory part that does not leave the working directory or the temp area. `./batch` and `scripts/at` are the author's;
 * `at`, `/usr/bin/at`, `~/bin/at` and `$HOME/at` are not.
 */
function namesProjectFile(word, roots) {
  if (!word.includes('/') || word.split('/').includes('..')) return false
  if (TMP_VAR.test(word)) return true
  if (/^~|[$`{]/.test(word)) return false // expands to a path of its own choosing
  return word.startsWith('/') ? insideRoots(word, roots) : true
}

/**
 * Whether writing to `word` stays in the scratch area. A relative word is looked up against `cwd`, the directory the
 * command runs in, when that is known: `..` segments are collapsed there and the result must be inside a root, like
 * an absolute path. Without a `cwd` it is refused. A relative word with anything in it that the shell expands into a
 * path of its own choosing (`~`, `$`, a backtick, `{`) is never trusted.
 */
const wordIsTemp = (word, roots, cwd) => {
  if (cwd !== undefined && !word.startsWith('/') && !TMP_VAR.test(word)) {
    // A `~` in front, or a `$`, backtick or `{` anywhere, can expand to any path, `..` segments included.
    return !/^~|[$`{]/.test(word) && insideRoots(resolve(cwd, word), roots)
  }
  if (word.split('/').includes('..')) return false // `$TMPDIR/../x` and `/tmp/../x` leave the temp area
  if (TMP_VAR.test(word)) return true
  if (word === '/dev/null' || /^\/dev\/(?:stdout|stderr|stdin|fd\/\d+)$/.test(word)) return true
  if (!word.startsWith('/')) return false
  return insideRoots(word, roots)
}

/** Words that name a place on disk: everything that is not an option. */
const pathWords = (words) => words.filter((word) => word !== '' && !(word.startsWith('-') && word.length > 1))

/** Commands that only write their last operand: reading from the project to scratch is how a reviewer makes a copy. */
const COPIERS = new Set(['cp', 'rsync', 'ln', 'link', 'install'])

/**
 * The places a file-changing command would write to or remove. `mv` and `rm`
 * remove their sources, so every operand counts; `cp` and friends only write
 * the destination, which is the last operand or the `-t` directory.
 */
function writtenPaths(verb, args) {
  if (verb === 'dd') return args.filter((word) => word.startsWith('of=')).map((word) => word.slice(3))
  if (COPIERS.has(verb) && !(verb === 'rsync' && args.some((word) => /^--(?:remove-source-files|delete)/.test(word)))) {
    const at = args.findIndex((word) => word === '-t' || word === '--target-directory')
    if (at >= 0 && args[at + 1] !== undefined) return [args[at + 1]]
    const inline = args.find((word) => word.startsWith('--target-directory='))
    if (inline) return [inline.slice('--target-directory='.length)]
    const operands = pathWords(args)
    return operands.length > 1 ? [operands.at(-1)] : operands
  }
  return pathWords(args)
}

/** Commands whose `-t DIR` / `--target-directory=DIR` names the place they write to. */
const TARGET_DIRECTORY_VERBS = new Set(['cp', 'mv', 'install', 'ln'])

/**
 * Paths carried inside an option word, which `pathWords` leaves out: `--target-directory=/x`, `-t/x`, `-o../x`, `-t$DIR`.
 * A value counts when it looks like a path (it has a slash, `~` or something the shell expands in it); a bare
 * `-d2020-01-01` or `--mode=755` does not. For the commands that take `-t`, whatever is glued to it counts, even a plain
 * name: it is the directory they write into.
 * @param {string} verb
 * @param {string[]} args
 */
function gluedPaths(verb, args) {
  const found = []
  for (const word of args) {
    if (!word.startsWith('-') || word.length < 2) continue
    if (TARGET_DIRECTORY_VERBS.has(verb)) {
      const target = word.startsWith('--') ? (word.startsWith('--target-directory=') ? word.slice('--target-directory='.length) : undefined) : /^-[A-Za-z]*?t(.+)$/.exec(word)?.[1]
      if (target !== undefined) { found.push(target); continue }
    }
    const value = word.startsWith('--') ? word.slice(word.includes('=') ? word.indexOf('=') + 1 : word.length) : word.replace(/^-[A-Za-z]*/, '')
    if (value !== '' && /[/$`{~]/.test(value)) found.push(value)
  }
  return found
}

/**
 * One simple command taken apart: its words (quotes removed, redirections left out, so a
 * `2>/dev/null` is not mistaken for the last operand of a `cp`) and the places its output
 * redirections write to. Quote-aware: `echo hi>/etc/x` redirects, `grep '>' f` does not.
 * @returns {{ words: string[], targets: string[] }}
 */
function parseSimple(simple) {
  const text = String(simple ?? '')
  const words = []
  const targets = []
  let i = 0
  const unquote = (raw) => shellWords(raw)[0] ?? ''
  /** The raw text of the word at `i`, quotes kept; it ends at unquoted whitespace or at `<` / `>`. */
  const rawWord = () => {
    const start = i
    let quote = ''
    for (; i < text.length; i += 1) {
      const ch = text[i]
      if (quote) {
        if (ch === '\\' && quote === '"') i += 1
        else if (ch === quote) quote = ''
      } else if (ch === '\\') i += 1
      else if (ch === "'" || ch === '"') quote = ch
      else if (/\s/.test(ch) || ch === '<' || ch === '>') break
    }
    i = Math.min(i, text.length)
    return text.slice(start, i)
  }
  while (i < text.length) {
    const ch = text[i]
    if (/\s/.test(ch)) { i += 1; continue }
    if (ch === '\\' && text[i + 1] === '\n') { i += 2; continue } // line continuation
    if (ch !== '<' && ch !== '>') {
      const raw = rawWord()
      // In `2>file` and `&>file` the number or the ampersand belongs to the operator, not to the arguments.
      if ((text[i] === '>' || text[i] === '<') && (/^\d+$/.test(raw) || raw === '&')) continue
      words.push(unquote(raw))
      continue
    }
    // An operator: > >> >| >&   < << <<- <<< <> <&
    let operator = ch
    i += 1
    if (ch === '>' && (text[i] === '>' || text[i] === '|' || text[i] === '&')) operator += text[i++]
    else if (ch === '<' && (text[i] === '<' || text[i] === '>' || text[i] === '&')) {
      operator += text[i++]
      if (operator === '<<' && (text[i] === '<' || text[i] === '-')) operator += text[i++]
    }
    while (i < text.length && /[ \t]/.test(text[i])) i += 1
    const target = unquote(rawWord())
    if (operator === '>&' && /^(?:\d+-?|-)$/.test(target)) continue // 2>&1 duplicates a descriptor; it writes nowhere
    if (operator.startsWith('>') || operator === '<>') targets.push(target)
  }
  return { words, targets }
}

function gitVerdict(words) {
  let i = 1
  while (i < words.length) {
    const word = words[i]
    if (GIT_VALUE_OPTIONS.has(word)) { i += 2; continue }
    if (word.startsWith('-')) { i += 1; continue }
    break
  }
  const sub = words[i]
  if (sub === undefined) return undefined
  const rest = words.slice(i + 1)
  const flags = rest.filter((word) => word.startsWith('-'))
  const args = rest.filter((word) => !word.startsWith('-'))
  switch (sub) {
    case 'stash': return rest[0] === 'list' || rest[0] === 'show' ? undefined : 'git stash changes state'
    case 'branch':
    case 'tag':
      if (flags.some((flag) => !READ_ONLY_FLAGS.test(flag))) return `git ${sub} with those options changes refs`
      return args.length > 0 && !flags.some((flag) => /^(?:-l|--list|--contains|--points-at|--merged|--no-merged)/.test(flag))
        ? `git ${sub} <name> creates a ref`
        : undefined
    case 'config':
      if (flags.length === 0 && args.length === 1) return undefined // `git config user.name` reads a value
      return flags.length > 0 && flags.every((flag) => READ_ONLY_FLAGS.test(flag)) ? undefined : 'git config can change settings'
    case 'remote': return args.length === 0 || ['show', 'get-url'].includes(args[0]) ? undefined : 'git remote can change settings'
    case 'worktree': return rest[0] === 'list' ? undefined : 'git worktree changes the checkout'
    case 'submodule': return ['status', 'summary'].includes(rest[0]) ? undefined : 'git submodule can change the checkout'
    case 'notes': return ['list', 'show'].includes(rest[0]) ? undefined : 'git notes changes refs'
    case 'reflog': return rest[0] === 'expire' || rest[0] === 'delete' ? 'git reflog can delete history' : undefined
    case 'apply': return flags.some((flag) => ['--check', '--stat', '--numstat', '--summary'].includes(flag)) ? undefined : 'git apply modifies files'
    case 'format-patch': return flags.includes('--stdout') ? undefined : 'git format-patch writes files'
    case 'hash-object': return flags.includes('-w') ? 'git hash-object -w writes objects' : undefined
    default: return GIT_MUTATORS.has(sub) ? `git ${sub} changes the repository` : undefined
  }
}

/**
 * What really runs: the words after leading `VAR=value` assignments, `do` / `then` / `{`
 * and wrapper commands, including the options a wrapper takes (`timeout -s KILL 30 rm`,
 * `xargs -I {} rm {}`), so a destructive command is not hidden behind them.
 */
function commandWords(words) {
  let index = 0
  while (index < words.length) {
    const word = words[index]
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || KEYWORDS.has(word)) { index += 1; continue }
    const name = word.split('/').pop()
    if (!WRAPPERS.has(name) || name === 'sudo' || name === 'doas') break // those two are refused as commands in their own right
    index += 1
    if (name === 'command' && /^-[A-Za-z]*[vV]/.test(words[index] ?? '')) return [] // `command -v rm` looks a command up; it runs nothing
    const valued = Object.hasOwn(WRAPPER_VALUE_OPTIONS, name) ? WRAPPER_VALUE_OPTIONS[name] : []
    while (index < words.length && words[index].startsWith('-') && words[index] !== '-') {
      if (words[index] === '--') { index += 1; break }
      index += valued.includes(words[index]) ? 2 : 1
    }
    if (name === 'timeout' && /^\d/.test(words[index] ?? '')) index += 1 // the duration
  }
  return words.slice(index)
}

/** Commands that can leave the shell somewhere else, or run code that does, for everything after them. */
const CWD_COMMANDS = new Set(['cd', 'pushd', 'popd', 'eval', 'source', '.'])

/** A cd-like command right after something that opens a group: `(cd`, `$(cd`, `<(cd`, `{ cd`, a backtick, a case label's `)`. */
const OPENED_CWD_COMMAND = /[({`)]\s*(?:cd|pushd|popd|eval|source|\.)(?![\w./-])/

/**
 * Whether this simple command is, or begins inside a group with, a `cd`, `pushd`, `popd`, `eval`, `source` or `.`.
 * It leans towards yes: a line is cut into pieces without knowing which subshell, pipeline, `&&` branch or loop each
 * piece is in, so `(cd /project && touch x)` is two pieces and the second must not be taken to run where the line began.
 * The text of the piece is looked at as well as its words, because the words leave out what a redirection takes: in
 * `cat <(cd x; ...)` the `(cd` is the target of the `<`.
 * @param {string} simple the piece as written
 * @param {string[]} words its words, quotes and redirections removed
 */
function movesShell(simple, words) {
  const verb = commandWords(words)[0]
  return (verb !== undefined && CWD_COMMANDS.has(verb)) || OPENED_CWD_COMMAND.test(simple)
}

const MOVED = ' (this line has a cd, pushd, popd, source or eval, so a relative path on it cannot be judged; run it from the right directory with the workdir parameter, or use an absolute path)'

/**
 * Judge one shell command line for a guard-mode reviewer.
 *
 * `cwd` is the absolute directory the line runs in. With it a relative path is judged where it leads: it is allowed
 * when it ends up inside `roots`, like an absolute one. That trust is all or nothing per line: if any command on the
 * line is a `cd`, `pushd`, `popd`, `source`, `eval` or `.`, no relative path on it is trusted, because the line is
 * judged piece by piece and a piece can sit in a pipeline, a subshell, a branch that may not run or a loop turn
 * where the directory is not the one the line began in. The reviewer has the `workdir` parameter for going elsewhere.
 * Without `cwd` every relative path is refused.
 * @param {string} command
 * @param {{ roots?: string[], cwd?: string, depth?: number }} [options]
 * @returns {string | undefined} the reason it is refused, or undefined when allowed
 */
export function judgeCommand(command, { roots = tempRoots(), cwd, depth = 0, only } = {}) {
  const channelsOnly = only === 'channels'
  const pieces = splitCommands(command).map((simple) => ({ simple, ...parseSimple(simple) }))
  const known = typeof cwd === 'string' && isAbsolute(cwd)
  const moved = known && pieces.some((piece) => movesShell(piece.simple, piece.words))
  const here = known && !moved ? resolve(cwd) : undefined // the directory relative paths are judged against, when they may be
  const unlessKnown = (word) => (moved && !word.startsWith('/') && !TMP_VAR.test(word) ? MOVED : '')
  for (const parsed of pieces) {
    if (!channelsOnly) for (const target of parsed.targets) {
      if (target !== '' && !wordIsTemp(target, roots, here)) return `redirecting output to "${target}" would write outside the scratch area${unlessKnown(target)}`
    }
    const words = commandWords(parsed.words)
    const verb = (words[0] ?? '').split('/').pop()
    if (verb === undefined || verb === '') continue
    const args = words.slice(1)

    if (PRIVILEGED.has(verb)) return `${verb} changes the machine, not the project`
    if (CHANNELS.has(verb) || (SCRIPT_NAMED_CHANNELS.has(verb) && !namesProjectFile(words[0], roots))) {
      return `${verb} hands the work to another process or machine, which a review may not do`
    }
    if (channelsOnly && !SHELLS.has(verb)) continue
    if (verb === 'git') {
      const reason = gitVerdict(words)
      if (reason) return reason
      continue
    }
    if (SHELLS.has(verb)) {
      const at = args.findIndex((word) => /^-[A-Za-z]*c[A-Za-z]*$/.test(word)) // -c, -lc, -ec
      if (at >= 0) {
        if (depth >= MAX_SHELL_DEPTH) return 'shell commands nested this deeply cannot be judged'
        const payload = args.slice(at + 1).find((word) => !word.startsWith('-'))
        const reason = payload === undefined ? undefined : judgeCommand(payload, { roots, cwd: here, depth: depth + 1, only })
        if (reason) return reason
      }
      continue
    }
    let tool = verb
    let toolArgs = args
    if (/^python[\d.]*$/.test(verb) && args[0] === '-m' && Object.hasOwn(INSTALLERS, args[1] ?? '')) { tool = args[1]; toolArgs = args.slice(2) }
    if (Object.hasOwn(INSTALLERS, tool)) {
      const sub = toolArgs.find((word) => !word.startsWith('-'))
      if (sub !== undefined) {
        if (tool === 'npm' && sub === 'audit' && toolArgs.includes('fix')) return 'npm audit fix modifies dependencies'
        if (INSTALLERS[tool].test(sub)) return `${tool} ${sub} modifies dependencies`
      } else if (BARE_INSTALLS.has(tool) && !toolArgs.some((word) => INFO_FLAG.test(word))) {
        return `${tool} with no subcommand installs dependencies`
      }
      continue
    }
    if (verb === 'find') {
      if (args.includes('-delete')) return 'find -delete removes files'
      const exec = args.findIndex((word) => word === '-exec' || word === '-execdir' || word === '-ok' || word === '-okdir')
      if (exec >= 0 && args.slice(exec + 1).some((word) => FILE_MUTATORS.has(word.split('/').pop()))) return 'find -exec with a file-changing command'
      continue
    }
    const inPlace = (verb === 'sed' && args.some((word) => /^-[A-Za-z]*i|^--in-place/.test(word)))
      || (verb === 'perl' && args.some((word) => PERL_IN_PLACE.test(word)))
    const downloads = (verb === 'curl' && args.some((word) => CURL_OUTPUT.test(word)))
      || (verb === 'wget' && args.some((word) => WGET_OUTPUT.test(word)))
    if (FILE_MUTATORS.has(verb) || inPlace || downloads) {
      const targets = writtenPaths(verb, args)
      // A download keeps the strict rule: its URL is no path, and the file it writes is named by an option that can have
      // the name glued to it (`-o/etc/x`), so a relative path next to it says nothing about where the output goes.
      const trusted = downloads ? undefined : here
      const outside = [...targets, ...gluedPaths(verb, args)].find((word) => !wordIsTemp(word, roots, trusted))
      if (verb === 'dd' ? outside !== undefined : targets.length === 0 || outside !== undefined) {
        return `${verb} would change files outside the scratch area${outside === undefined ? '' : unlessKnown(outside)}`
      }
    }
  }
  return undefined
}

/**
 * The part of the filter that holds in every mode: refuse commands that hand the work to another process or machine
 * (or escalate privileges). A reviewer in a sandbox gets only this; what files it may write is the sandbox's business.
 * @param {string} command
 * @returns {string | undefined} the reason it is refused, or undefined when allowed
 */
export function judgeChannels(command) {
  return judgeCommand(command, { only: 'channels' })
}

/** Whether a sandbox enforces every file effect it promises. DSH reports `full` or `partial`; no report means full. */
export const isFullEnforcement = (enforcement) => (enforcement ?? 'full') === 'full'
