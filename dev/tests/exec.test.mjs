// The reviewer's only shell, `review_exec` (host/exec.js): POSIX quoting, the per-review environment, the text and
// terminal-card shapes of a finished run, the tool built around a (fake) shell service, and the sandbox probe.
// A few tests run real bash in temp dirs; everything else uses fakes. No network, no harness packages.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EXEC_TOOL as CONTAINMENT_EXEC_TOOL, guardRoots, judgeCommand } from '../../host/containment.js'
import {
  DEFAULT_TIMEOUT_MS, EXEC_TOOL, MAX_TIMEOUT_MS, createExecTool, probeSandbox, renderRun, reviewerEnv, shellQuote, splitExit,
} from '../../host/exec.js'

// ------------------------------------------------------------------ fixtures

const SCRATCH = '/tmp/dsh-review-0123abcd'
const WORKSPACE = Object.freeze({ scratch: SCRATCH, work: `${SCRATCH}/work`, tmp: `${SCRATCH}/tmp`, cache: `${SCRATCH}/cache` })
const policy = () => ({ mode: 'workspace-write', workspaceRoot: SCRATCH })

const out = (text = '', extra = {}) => ({ text, truncated: false, ...extra })

/** A finished run as the shell service reports it; each case overrides only what it is about. */
const run = (over = {}) => ({
  stdout: out(), stderr: out(), exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 120_000, ...over,
})
const SANDBOXED = { mode: 'workspace-write', denied: false, enforcement: 'full' }
const render = (over = {}, options = {}) => renderRun(run(over), { scratch: SCRATCH, ...options })

const HAS_BASH = spawnSync('bash', ['-c', 'exit 0']).status === 0
const NO_BASH = HAS_BASH ? false : 'bash is not available on this machine'
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0
const bash = (script) => spawnSync('bash', ['-c', script], { encoding: 'utf8' })

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-review-exec-test-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A workspace laid out like the real one (scratch/{work,tmp,cache}) in a temp dir. */
function realWorkspace(t) {
  const scratch = join(tempDir(t), 'dsh-review-0123abcd')
  const dirs = { scratch, work: join(scratch, 'work'), tmp: join(scratch, 'tmp'), cache: join(scratch, 'cache') }
  for (const dir of [dirs.work, dirs.tmp, dirs.cache]) mkdirSync(dir, { recursive: true })
  return dirs
}

/** An empty project directory that bash cannot write into: what a read-only project looks like to `touch`. */
function readOnlyProject(t, name) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-review-exec-test-')))
  const project = join(base, name)
  mkdirSync(project)
  chmodSync(project, 0o555)
  t.after(() => {
    chmodSync(project, 0o755)
    rmSync(base, { recursive: true, force: true })
  })
  return project
}

/** What the plugin's real `fsApi` does, on the real disk. */
const realFs = {
  exists: async (path) => existsSync(path),
  remove: async (path) => rmSync(path, { force: true }),
}

/** A shell service that really runs the command with bash and reports it the way `ShellRunResult` does. */
function bashShell({ sandbox } = {}) {
  return {
    resolve: (request) => ({ onExpiry: 'kill', stdoutMaxBytes: 64_000, ...request }),
    async execute(spec) {
      return {
        result: () => new Promise((resolve, reject) => {
          const child = spawn('bash', ['-c', spec.command], {
            cwd: spec.workdir,
            env: { PATH: process.env.PATH, ...spec.env },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          child.stdout.setEncoding('utf8')
          child.stderr.setEncoding('utf8')
          let stdout = ''
          let stderr = ''
          let timedOut = false
          let aborted = false
          child.stdout.on('data', (chunk) => { stdout += chunk })
          child.stderr.on('data', (chunk) => { stderr += chunk })
          const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, spec.timeoutMs)
          const onAbort = () => { aborted = true; child.kill('SIGKILL') }
          if (spec.signal?.aborted) onAbort()
          else spec.signal?.addEventListener('abort', onAbort, { once: true })
          child.on('error', (error) => { clearTimeout(timer); reject(error) })
          child.on('close', (exitCode, signal) => {
            clearTimeout(timer)
            spec.signal?.removeEventListener('abort', onAbort)
            resolve({
              stdout: out(stdout), stderr: out(stderr), exitCode, signal, timedOut, aborted: aborted && !timedOut,
              timeoutMs: spec.timeoutMs, ...sandbox === undefined ? {} : { sandbox },
            })
          })
        }),
      }
    },
  }
}

/** A fake shell service that records what it is asked and answers with a canned result. */
function fakeShell({ result = run({ stdout: out('ok\n') }), executeError, resolveError } = {}) {
  const resolved = []
  const specs = []
  const executed = []
  return {
    resolved,
    specs,
    executed,
    resolve(request) {
      if (resolveError !== undefined) throw resolveError
      resolved.push(request)
      const spec = { ...request, onExpiry: 'kill', stdoutMaxBytes: 64_000 }
      specs.push(spec)
      return spec
    },
    async execute(spec) {
      executed.push(spec)
      if (executeError !== undefined) throw executeError
      return { result: async () => (typeof result === 'function' ? result(spec) : result) }
    },
  }
}

/** `defineTool` from the harness just hands the options back in a registered definition; a fake can do the same. */
const defineTool = (options) => options

function makeTool(over = {}) {
  const shell = over.shell ?? fakeShell()
  const tool = createExecTool({ defineTool, shell, policy, workspace: WORKSPACE, containment: 'sandbox', ...over, shell })
  return { tool, shell }
}
const call = (tool, args, signal = new AbortController().signal) => tool.execute(args, { signal })

// ------------------------------------------------------------------ names and limits

test('the tool is the one containment.js lets a reviewer use, with a 2 minute default and a 10 minute ceiling', () => {
  assert.equal(EXEC_TOOL, 'review_exec')
  assert.equal(EXEC_TOOL, CONTAINMENT_EXEC_TOOL)
  assert.equal(DEFAULT_TIMEOUT_MS, 120_000)
  assert.equal(MAX_TIMEOUT_MS, 600_000)
  assert.equal(makeTool().tool.name, EXEC_TOOL)
})

// ------------------------------------------------------------------ shellQuote

test('shellQuote wraps a plain value in single quotes', () => {
  assert.equal(shellQuote('abc'), "'abc'")
  assert.equal(shellQuote('/tmp/dsh-review-1/work/.probe'), "'/tmp/dsh-review-1/work/.probe'")
  assert.equal(shellQuote(42), "'42'", 'numbers are quoted as text')
})

test('shellQuote of the empty string is an empty quoted word, not nothing', () => {
  assert.equal(shellQuote(''), "''")
})

test('shellQuote keeps spaces and newlines inside the quotes', () => {
  assert.equal(shellQuote('a b  c'), "'a b  c'")
  assert.equal(shellQuote('line1\nline2\n'), "'line1\nline2\n'")
})

test('shellQuote closes, escapes and reopens the quotes around an embedded single quote', () => {
  assert.equal(shellQuote("it's"), String.raw`'it'\''s'`)
  assert.equal(shellQuote("'"), String.raw`''\'''`)
  assert.equal(shellQuote("''"), String.raw`''\'''\'''`)
  assert.equal(shellQuote("a'"), String.raw`'a'\'''`)
})

const NASTY = [
  '', ' ', "it's", "'", "''", "a'b'c", '"double" and \'single\'', '$HOME', '`whoami`', '$(echo pwned)', 'a;b && c || d | e &',
  '*', '~', '\\', 'back\\slash\\n', 'two\nlines\n', '  padded  ', '-n', '#not-a-comment', '{a,b}', '<>|&', '\tTab\t',
  '日本語 🚀', '\u0001\u001b[31m',
]

test('bash hands back exactly the value it was given as one word, whatever the value contains', { skip: NO_BASH }, () => {
  for (const value of NASTY) {
    const printed = bash(`printf %s ${shellQuote(value)}`)
    assert.equal(printed.status, 0, `bash rejected ${JSON.stringify(value)}: ${printed.stderr}`)
    assert.equal(printed.stdout, value, `round trip of ${JSON.stringify(value)}`)
    assert.equal(bash(`set -- ${shellQuote(value)}; printf %s "$#"`).stdout, '1', `${JSON.stringify(value)} stays one word`)
  }
})

test('a quoted value can itself be quoted again for a nested shell', { skip: NO_BASH }, () => {
  const inner = `printf %s ${shellQuote("it's a 'test'")}`
  assert.equal(bash(`bash -c ${shellQuote(inner)}`).stdout, "it's a 'test'")
})

test('bash creates a file whose directory name has spaces, quotes and a dollar sign in it', { skip: NO_BASH }, (t) => {
  const dir = join(tempDir(t), `it's a "project" $HOME`)
  mkdirSync(dir)
  const created = bash(`touch ${shellQuote(join(dir, '.dsh-review-probe-1'))}`)
  assert.equal(created.status, 0, created.stderr)
  assert.deepEqual(readdirSync(dir), ['.dsh-review-probe-1'])
})

// ------------------------------------------------------------------ reviewerEnv

test('reviewerEnv puts every temp and cache location inside the reviewer workspace', () => {
  const env = reviewerEnv(WORKSPACE)
  const located = Object.entries(env).filter(([, value]) => value.startsWith('/'))
  for (const name of ['TMPDIR', 'TMP', 'TEMP', 'XDG_CACHE_HOME', 'npm_config_cache', 'PIP_CACHE_DIR', 'PYTHONPYCACHEPREFIX', 'CARGO_TARGET_DIR', 'GOCACHE']) {
    assert.ok(located.some(([key]) => key === name), `${name} should point somewhere`)
  }
  for (const [name, value] of located) {
    assert.ok(value === SCRATCH || value.startsWith(`${SCRATCH}/`), `${name}=${value} escapes ${SCRATCH}`)
  }
})

test('reviewerEnv takes the temp variables from workspace.tmp and every cache from workspace.cache', () => {
  const env = reviewerEnv({ tmp: '/w/t', cache: '/w/c' })
  assert.deepEqual([env.TMPDIR, env.TMP, env.TEMP], ['/w/t', '/w/t', '/w/t'])
  assert.deepEqual(
    {
      XDG_CACHE_HOME: env.XDG_CACHE_HOME,
      npm_config_cache: env.npm_config_cache,
      PIP_CACHE_DIR: env.PIP_CACHE_DIR,
      PYTHONPYCACHEPREFIX: env.PYTHONPYCACHEPREFIX,
      CARGO_TARGET_DIR: env.CARGO_TARGET_DIR,
      GOCACHE: env.GOCACHE,
    },
    {
      XDG_CACHE_HOME: '/w/c',
      npm_config_cache: '/w/c/npm',
      PIP_CACHE_DIR: '/w/c/pip',
      PYTHONPYCACHEPREFIX: '/w/c/pyc',
      CARGO_TARGET_DIR: '/w/c/cargo-target',
      GOCACHE: '/w/c/go-build',
    },
  )
})

test('reviewerEnv keeps tools from prompting, paging, colouring or checking for updates', () => {
  const env = reviewerEnv(WORKSPACE)
  assert.deepEqual(
    Object.fromEntries(['CI', 'NO_COLOR', 'FORCE_COLOR', 'GIT_PAGER', 'PAGER', 'GIT_TERMINAL_PROMPT', 'GIT_OPTIONAL_LOCKS', 'npm_config_update_notifier', 'npm_config_fund', 'npm_config_audit', 'PYTHONDONTWRITEBYTECODE'].map((name) => [name, env[name]])),
    {
      CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', GIT_PAGER: 'cat', PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
      npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false', PYTHONDONTWRITEBYTECODE: '1',
    },
  )
})

test('reviewerEnv takes away the usual ways to reach a user service: no runtime directory, no session bus, no agent socket', () => {
  const env = reviewerEnv({ tmp: '/w/t', cache: '/w/c' })
  assert.equal(env.XDG_RUNTIME_DIR, '/w/t', 'a runtime directory that holds nothing')
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, 'disabled:')
  assert.equal(env.SSH_AUTH_SOCK, '')
})

test('every reviewerEnv value is a string, as the shell service requires of an environment', () => {
  for (const [name, value] of Object.entries(reviewerEnv(WORKSPACE))) assert.equal(typeof value, 'string', name)
})

test('reviewerEnv builds a fresh object each time and leaves the workspace alone', () => {
  const first = reviewerEnv(WORKSPACE)
  first.TMPDIR = '/somewhere/else'
  assert.equal(reviewerEnv(WORKSPACE).TMPDIR, WORKSPACE.tmp)
  assert.deepEqual(WORKSPACE, { scratch: SCRATCH, work: `${SCRATCH}/work`, tmp: `${SCRATCH}/tmp`, cache: `${SCRATCH}/cache` })
})

// ------------------------------------------------------------------ renderRun

test('a clean run is just its output, with no markers', () => {
  assert.equal(render({ stdout: out('hello\n') }), 'hello\n')
  assert.equal(render({ stdout: out('no newline at the end') }), 'no newline at the end')
})

test('a run with no output at all says so', () => {
  assert.equal(render(), '(no output)')
})

test('stderr follows stdout in its own marked section, with exactly one newline between them', () => {
  assert.equal(render({ stdout: out('out\n'), stderr: out('err\n') }), 'out\n[stderr]\nerr\n')
  assert.equal(render({ stdout: out('out'), stderr: out('err') }), 'out\n[stderr]\nerr')
  assert.equal(render({ stderr: out('only stderr\n') }), '[stderr]\nonly stderr\n', 'no blank line before a lone stderr')
})

test('a non-zero exit adds an exit-code marker on its own line, and no extra blank line', () => {
  assert.equal(render({ stdout: out('boom\n'), exitCode: 2 }), 'boom\n[exit code: 2]')
  assert.equal(render({ stdout: out('boom'), exitCode: 2 }), 'boom\n[exit code: 2]')
  assert.equal(render({ exitCode: 1 }), '(no output)\n[exit code: 1]')
})

test('a signal replaces the exit-code marker, even when an exit code is also reported', () => {
  assert.equal(render({ stdout: out('x'), exitCode: null, signal: 'SIGTERM' }), 'x\n[killed by signal: SIGTERM]')
  assert.equal(render({ stdout: out('x'), exitCode: 137, signal: 'SIGKILL' }), 'x\n[killed by signal: SIGKILL]')
})

test('a timeout is reported before the signal that ended the command', () => {
  assert.equal(
    render({ stdout: out('partial\n'), exitCode: null, signal: 'SIGKILL', timedOut: true, timeoutMs: 5000 }),
    'partial\n[timed out after 5000ms]\n[killed by signal: SIGKILL]',
  )
})

test('a command that traps the timeout kill and exits 0 still shows that it was cut short', () => {
  assert.equal(render({ stdout: out('x\n'), timedOut: true, timeoutMs: 1000 }), 'x\n[timed out after 1000ms]')
  assert.equal(render({ stdout: out('x\n'), timedOut: true, timeoutMs: 1000, exitCode: 124 }), 'x\n[timed out after 1000ms]\n[exit code: 124]')
})

test('a run with neither an exit code nor a signal is reported as unknown', () => {
  assert.equal(render({ exitCode: null }), '(no output)\n[exit code: unknown]')
  assert.equal(render({ exitCode: undefined, signal: undefined }), '(no output)\n[exit code: unknown]')
  assert.equal(render({ exitCode: null, timedOut: true, timeoutMs: 2000 }), '(no output)\n[timed out after 2000ms]\n[exit code: unknown]')
})

test('a sandbox denial names the mode and tells the reviewer that only the scratch directory is writable', () => {
  assert.equal(
    render({ stderr: out('touch: Read-only file system\n'), exitCode: 1, sandbox: { mode: 'workspace-write', denied: true } }),
    `[stderr]\ntouch: Read-only file system\n[sandbox: file access denied under workspace-write mode]\n[review workspace: only ${SCRATCH} is writable; the project itself is read-only. Do not retry elsewhere; work inside the workspace]\n[exit code: 1]`,
  )
  assert.match(renderRun(run({ sandbox: { mode: 'workspace-write', denied: true } }), { scratch: '/elsewhere/scratch' }), /only \/elsewhere\/scratch is writable/)
  assert.equal(
    render({ stdout: out('x\n'), sandbox: { mode: 'read-only', denied: true } }),
    `x\n[sandbox: file access denied under read-only mode]\n[review workspace: only ${SCRATCH} is writable; the project itself is read-only. Do not retry elsewhere; work inside the workspace]`,
    'a denial with a clean exit has no exit marker',
  )
})

test('a sandbox runner failure says the command never ran, and shadows a denial flag', () => {
  const failed = '[sandbox: the sandbox runner itself failed under workspace-write mode; the command did not run. This is a sandbox problem, not a command failure]'
  assert.equal(render({ exitCode: 1, sandbox: { mode: 'workspace-write', denied: false, runnerFailed: true } }), `(no output)\n${failed}\n[exit code: 1]`)
  assert.equal(render({ exitCode: 1, sandbox: { mode: 'workspace-write', denied: true, runnerFailed: true } }), `(no output)\n${failed}\n[exit code: 1]`)
})

test('sandbox facts without a denial add no marker', () => {
  assert.equal(render({ stdout: out('fine\n'), sandbox: SANDBOXED }), 'fine\n')
  assert.equal(render({ stdout: out('fine\n'), sandbox: { mode: 'workspace-write', denied: false, runnerFailed: false } }), 'fine\n')
})

test('the abort flag is not rendered: the tool turns an aborted run into an error instead', () => {
  assert.equal(render({ stdout: out('x\n'), aborted: true }), 'x\n')
})

test('markers come in a fixed order, with the exit status last, whatever combination is set', () => {
  assert.equal(
    render({ stdout: out('x'), exitCode: null, signal: 'SIGKILL', timedOut: true, timeoutMs: 3000, sandbox: { mode: 'workspace-write', denied: true } }),
    `x\n[sandbox: file access denied under workspace-write mode]\n[review workspace: only ${SCRATCH} is writable; the project itself is read-only. Do not retry elsewhere; work inside the workspace]\n[timed out after 3000ms]\n[killed by signal: SIGKILL]`,
  )
})

test('truncated output ends with a notice that points at the file holding all of it', () => {
  assert.equal(
    render({ stdout: out('tail of the output', { truncated: true, spillPath: '/tmp/spill-1' }) }),
    'tail of the output\n[output truncated; full output: /tmp/spill-1]',
  )
})

test('truncated output without a spill file says the full output is unavailable', () => {
  assert.equal(render({ stdout: out('tail', { truncated: true }) }), 'tail\n[output truncated; full output: (unavailable)]')
  assert.equal(render({ stderr: out('tail', { truncated: true }) }), '[stderr]\ntail\n[output truncated; full output: (unavailable)]')
})

test('both streams can be truncated, each with its own spill file, and the exit marker still comes last', () => {
  assert.equal(
    render({
      stdout: out('o', { truncated: true, spillPath: '/s/out' }),
      stderr: out('e', { truncated: true, spillPath: '/s/err' }),
      exitCode: 1,
    }),
    'o\n[output truncated; full output: /s/out]\n[stderr]\ne\n[output truncated; full output: /s/err]\n[exit code: 1]',
  )
})

test('output of exactly 30000 characters is left whole and one more is clipped, by default', () => {
  const exact = 'a'.repeat(30_000)
  assert.equal(render({ stdout: out(exact) }), exact)
  const clipped = render({ stdout: out(`${exact}a`) })
  assert.ok(clipped.length <= 30_000, `clipped to ${clipped.length}`)
  assert.notEqual(clipped, `${exact}a`, 'one character over the limit is already clipped')
})

test('a long body keeps its beginning and its end and drops the middle, at the limit given', () => {
  const body = `HEAD${'x'.repeat(5000)}TAIL`
  const clipped = render({ stdout: out(body) }, { maxChars: 200 })
  assert.ok(clipped.length <= 200, `clipped to ${clipped.length}`)
  assert.ok(clipped.startsWith('HEAD'))
  assert.ok(clipped.endsWith('TAIL'))
  assert.ok(clipped.length < body.length, 'the middle is what went')
  assert.equal(render({ stdout: out(body) }, { maxChars: body.length }), body, 'a limit that fits changes nothing')
})

test('markers are added after clipping, so a clipped run still ends with its exit status', () => {
  const clipped = render({ stdout: out('x'.repeat(5000)), exitCode: 3 }, { maxChars: 100 })
  assert.ok(clipped.endsWith('\n[exit code: 3]'))
  assert.ok(clipped.length <= 100 + '\n[exit code: 3]'.length, `clipped to ${clipped.length}`)
  assert.deepEqual(splitExit(clipped).exitCode, 3)
})

test('stdout, the stderr section and the notices are clipped together as one body', () => {
  const clipped = render({ stdout: out('o'.repeat(4000)), stderr: out(`${'e'.repeat(4000)}END`), exitCode: 1 }, { maxChars: 300 })
  assert.ok(clipped.length < 400, `clipped to ${clipped.length}`)
  assert.ok(clipped.startsWith('o'), 'the start of stdout survives')
  assert.ok(clipped.includes('END'), 'the end of stderr survives')
  assert.ok(clipped.endsWith('\n[exit code: 1]'))
})

// ------------------------------------------------------------------ splitExit

test('splitExit leaves text without an exit marker alone and calls it a clean exit', () => {
  assert.deepEqual(splitExit(''), { body: '', exitCode: 0 })
  assert.deepEqual(splitExit('plain output\n'), { body: 'plain output\n', exitCode: 0 })
  assert.deepEqual(splitExit('(no output)'), { body: '(no output)', exitCode: 0 })
})

test('splitExit takes a final exit-code marker off the body', () => {
  assert.deepEqual(splitExit('boom\n[exit code: 12]'), { body: 'boom', exitCode: 12 })
  assert.deepEqual(splitExit('a\nb\n[exit code: 1]'), { body: 'a\nb', exitCode: 1 })
})

test('splitExit takes a final signal marker off the body and reports the signal, not an exit code', () => {
  const parsed = splitExit('boom\n[killed by signal: SIGKILL]')
  assert.deepEqual(parsed, { body: 'boom', signal: 'SIGKILL' })
  assert.equal('exitCode' in parsed, false)
})

test('splitExit only recognises a marker that closes the text, on a line of its own', () => {
  assert.deepEqual(splitExit('[exit code: 1]'), { body: '[exit code: 1]', exitCode: 0 }, 'no body before it, so no line break to anchor on')
  assert.deepEqual(splitExit('x\n[exit code: 1]\nmore'), { body: 'x\n[exit code: 1]\nmore', exitCode: 0 })
  assert.deepEqual(splitExit('x [exit code: 1]'), { body: 'x [exit code: 1]', exitCode: 0 })
  assert.deepEqual(splitExit('x\n[exit code: 1] '), { body: 'x\n[exit code: 1] ', exitCode: 0 })
  assert.deepEqual(splitExit('x\n[exit code: -1]'), { body: 'x\n[exit code: -1]', exitCode: 0 })
})

test('an unknown exit status cannot be shown as a pill, so it stays in the body', () => {
  assert.deepEqual(splitExit('x\n[exit code: unknown]'), { body: 'x\n[exit code: unknown]', exitCode: 0 })
})

test('a signal marker wins when both kinds of marker end the text', () => {
  assert.deepEqual(splitExit('x\n[exit code: 3]\n[killed by signal: SIGTERM]'), { body: 'x\n[exit code: 3]', signal: 'SIGTERM' })
})

const MATRIX = []
for (const stdout of ['', 'out', 'out\n']) {
  for (const stderr of ['', 'err\n']) {
    for (const exit of [{ exitCode: 0 }, { exitCode: 1 }, { exitCode: 137 }, { exitCode: null, signal: 'SIGKILL' }, { exitCode: null, signal: 'SIGTERM' }]) {
      for (const extra of [{}, { timedOut: true }, { sandbox: { mode: 'workspace-write', denied: true } }, { sandbox: { mode: 'workspace-write', denied: false, runnerFailed: true } }]) {
        MATRIX.push({ stdout: out(stdout), stderr: out(stderr), ...exit, ...extra })
      }
    }
  }
}

test('splitExit undoes renderRun for every mix of streams, exit status and notices', () => {
  for (const over of MATRIX) {
    const text = render(over)
    const parsed = splitExit(text)
    const label = JSON.stringify(over)
    if (over.signal) {
      assert.equal(parsed.signal, over.signal, label)
      assert.equal(text, `${parsed.body}\n[killed by signal: ${over.signal}]`, label)
    } else if (over.exitCode > 0) {
      assert.equal(parsed.exitCode, over.exitCode, label)
      assert.equal(text, `${parsed.body}\n[exit code: ${over.exitCode}]`, label)
    } else {
      assert.equal(parsed.exitCode, 0, label)
      assert.equal(parsed.body, text, label)
    }
    // the notices no pill can show stay in the body
    if (over.timedOut) assert.match(parsed.body, /\[timed out after 120000ms\]/, label)
    if (over.sandbox?.denied) assert.match(parsed.body, /\[sandbox: file access denied under workspace-write mode\]/, label)
    if (over.sandbox?.runnerFailed) assert.match(parsed.body, /the sandbox runner itself failed/, label)
    assert.doesNotMatch(parsed.body, /\n\[(?:exit code: \d+|killed by signal: \w+)\]$/, `${label}: the status line is gone from the body`)
  }
})

test('output that merely looks like a marker in the middle is neither mistaken for the status nor lost', () => {
  const body = 'before\n[exit code: 9]\n[killed by signal: SIGKILL]\nafter\n'
  assert.deepEqual(splitExit(render({ stdout: out(body) })), { body, exitCode: 0 })
  const failed = splitExit(render({ stdout: out(body), exitCode: 2 }))
  assert.equal(failed.exitCode, 2)
  assert.equal(failed.body, body.replace(/\n$/, ''), 'the real marker is the last line and the lookalikes stay put')
  const signalled = splitExit(render({ stdout: out(body), exitCode: null, signal: 'SIGTERM' }))
  assert.equal(signalled.signal, 'SIGTERM')
  assert.equal(signalled.body, body.replace(/\n$/, ''))
})

test('a lookalike as the last line of the output loses to the real marker that follows it', () => {
  const parsed = splitExit(render({ stdout: out('x\n[exit code: 9]'), exitCode: 4 }))
  assert.deepEqual(parsed, { body: 'x\n[exit code: 9]', exitCode: 4 })
})

test('known limit, shared with the harness bash parser: a clean run whose output ends in an exact marker line reads as that status', () => {
  assert.deepEqual(splitExit(render({ stdout: out('done\n[exit code: 7]') })), { body: 'done', exitCode: 7 })
})

// ------------------------------------------------------------------ createExecTool: the definition

test('the tool takes a required command plus an optional workdir and timeout, and answers with text, cwd and exit code', () => {
  const { tool } = makeTool()
  assert.deepEqual(Object.keys(tool.parameters), ['command', 'workdir', 'timeoutMs'])
  assert.equal(tool.parameters.command.type, 'string')
  assert.equal(tool.parameters.command.required, true)
  assert.equal(tool.parameters.workdir.type, 'string')
  assert.equal(tool.parameters.workdir.required, undefined)
  assert.equal(tool.parameters.timeoutMs.type, 'number')
  assert.equal(tool.parameters.timeoutMs.required, undefined)
  assert.ok(tool.parameters.timeoutMs.description.includes('default 120000, max 600000'))
  assert.deepEqual(tool.output.schema, {
    type: 'object',
    additionalProperties: false,
    properties: {
      text: { type: 'string', required: true },
      cwd: { type: 'string', required: true },
      exitCode: { required: true, oneOf: [{ type: 'integer' }, { type: 'null' }] },
    },
  })
})

test('the description tells a sandboxed reviewer that the operating system enforces file writes, and says that is all it enforces', () => {
  const { description } = makeTool({ containment: 'sandbox' }).tool
  assert.ok(description.includes(`File writes succeed only inside ${SCRATCH}`))
  assert.ok(description.includes('they fail at the operating-system level'))
  assert.match(description, /files only, not the network or other services on this machine/)
  assert.doesNotMatch(description, /change git state or install dependencies/, 'a sandboxed reviewer is not told of the filter it does not have')
  assert.doesNotMatch(description, /only in part/)
})

test('the description of a sandbox that enforces only in part says so and names the filter that backs it up', () => {
  const { description } = makeTool({ containment: 'sandbox', filtered: true, judge: () => undefined }).tool
  assert.match(description, /enforces file writes only in part/)
  assert.ok(description.includes(`change files outside ${SCRATCH}, change git state or install dependencies are refused`))
  assert.doesNotMatch(description, /fail at the operating-system level/, 'no full promise from a partial sandbox')
})

test('every description says that handing work to another process or machine is refused', () => {
  for (const over of [{ containment: 'sandbox' }, { containment: 'sandbox', filtered: true }, { containment: 'guard', judge: () => undefined }]) {
    const { description } = makeTool(over).tool
    assert.match(description, /hand the work to another process or machine \(a service manager, a container runtime, a remote shell, a terminal multiplexer\) are refused/, JSON.stringify(Object.keys(over)))
  }
})

test('the description tells a guarded reviewer that a filter refuses commands, and does not claim operating-system protection', () => {
  const { description } = makeTool({ containment: 'guard', judge: () => undefined }).tool
  assert.ok(description.includes(`change files outside ${SCRATCH}, change git state or install dependencies are refused`))
  assert.doesNotMatch(description, /operating-system/)
})

test('both descriptions state the default and maximum timeout and that commands are non-interactive', () => {
  for (const containment of ['sandbox', 'guard']) {
    const { description } = makeTool({ containment, judge: () => undefined }).tool
    assert.ok(description.includes(`Default timeout ${DEFAULT_TIMEOUT_MS} ms, maximum ${MAX_TIMEOUT_MS} ms`), containment)
    assert.ok(description.includes('non-interactive (no stdin, no TTY)'), containment)
  }
})

test('output.render turns the value into one text block holding the model-facing text', () => {
  const { tool } = makeTool()
  assert.deepEqual(tool.output.render({}, { text: 'hi\n[exit code: 1]', cwd: '/x', exitCode: 1 }), [{ type: 'text', text: 'hi\n[exit code: 1]' }])
})

test('building the tool neither consults the policy nor calls the shell', () => {
  let asked = 0
  const { shell } = makeTool({ policy: () => { asked += 1; return {} } })
  assert.equal(asked, 0)
  assert.deepEqual([shell.resolved.length, shell.executed.length], [0, 0])
})

// ------------------------------------------------------------------ createExecTool: what the shell is asked to run

test('a command runs in the working copy unless a workdir says otherwise', async () => {
  const { tool, shell } = makeTool()
  await call(tool, { command: 'npm test' })
  assert.equal(shell.resolved[0].workdir, WORKSPACE.work)
  assert.equal(shell.resolved[0].command, 'npm test')
})

test('a relative workdir is resolved against the working copy and an absolute one is used as given', async () => {
  const { tool, shell } = makeTool()
  await call(tool, { command: 'true', workdir: 'packages/app' })
  await call(tool, { command: 'true', workdir: '/home/dev/project' })
  assert.deepEqual(shell.resolved.map((request) => request.workdir), [`${WORKSPACE.work}/packages/app`, '/home/dev/project'])
})

test('a blank or non-text workdir means the working copy', async () => {
  const { tool, shell } = makeTool()
  for (const workdir of ['', '   ', '\n', 5, null, undefined, {}]) await call(tool, { command: 'true', workdir })
  assert.ok(shell.resolved.every((request) => request.workdir === WORKSPACE.work))
  assert.equal(shell.resolved.length, 7)
})

test('the command reaches the shell untouched, including a multi-line script and its surrounding whitespace', async () => {
  const { tool, shell } = makeTool()
  const script = "  cat <<'EOF' > $TMPDIR/probe.js\nconsole.log('hi')\nEOF\nnode $TMPDIR/probe.js\n"
  await call(tool, { command: script })
  assert.equal(shell.resolved[0].command, script)
})

test('the timeout is the default when none is usable, and otherwise clamped to between one second and ten minutes', async () => {
  const cases = [
    [undefined, DEFAULT_TIMEOUT_MS], [null, DEFAULT_TIMEOUT_MS], ['5000', DEFAULT_TIMEOUT_MS], [Number.NaN, DEFAULT_TIMEOUT_MS], [Number.POSITIVE_INFINITY, DEFAULT_TIMEOUT_MS],
    [0, 1000], [-5, 1000], [1, 1000], [999, 1000], [1000, 1000], [1500, 1500], [1500.9, 1500],
    [DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS], [MAX_TIMEOUT_MS, MAX_TIMEOUT_MS], [MAX_TIMEOUT_MS + 1, MAX_TIMEOUT_MS], [1e12, MAX_TIMEOUT_MS],
  ]
  const { tool, shell } = makeTool()
  for (const [given] of cases) await call(tool, { command: 'true', timeoutMs: given })
  assert.deepEqual(shell.resolved.map((request) => request.timeoutMs), cases.map(([, expected]) => expected))
})

test('every command gets the reviewer environment, with TMPDIR inside the scratch directory', async () => {
  const { tool, shell } = makeTool()
  await call(tool, { command: 'true' })
  const { env } = shell.resolved[0]
  assert.deepEqual(env, reviewerEnv(WORKSPACE))
  assert.ok(env.TMPDIR === `${SCRATCH}/tmp` && env.TMPDIR.startsWith(`${SCRATCH}/`))
})

test('the sandbox policy is asked for on every command, so a policy that changes between commands is honoured', async () => {
  let count = 0
  const { tool, shell } = makeTool({ policy: () => ({ mode: 'workspace-write', workspaceRoot: `/scratch-${(count += 1)}` }) })
  await call(tool, { command: 'true' })
  await call(tool, { command: 'true' })
  assert.deepEqual(shell.resolved.map((request) => request.sandboxPolicy), [
    { mode: 'workspace-write', workspaceRoot: '/scratch-1' },
    { mode: 'workspace-write', workspaceRoot: '/scratch-2' },
  ])
})

test('the call\'s abort signal is handed to the shell, and the resolved spec is what gets executed', async () => {
  const { tool, shell } = makeTool()
  const controller = new AbortController()
  await call(tool, { command: 'true' }, controller.signal)
  assert.equal(shell.resolved[0].signal, controller.signal)
  assert.equal(shell.executed[0], shell.specs[0])
})

test('the result carries the working directory the shell resolved, not the one asked for', async () => {
  const shell = fakeShell()
  const resolve = shell.resolve
  shell.resolve = (request) => ({ ...resolve(request), workdir: '/normalised/work' })
  const { tool } = makeTool({ shell })
  const value = await call(tool, { command: 'pwd', workdir: 'sub/../sub' })
  assert.equal(value.cwd, '/normalised/work')
})

// ------------------------------------------------------------------ createExecTool: what comes back

test('the result is the rendered text, the directory it ran in and the exit code', async () => {
  const { tool } = makeTool({ shell: fakeShell({ result: run({ stdout: out('out\n'), stderr: out('warn\n'), exitCode: 3 }) }) })
  const value = await call(tool, { command: 'x', workdir: 'sub' })
  assert.deepEqual(value, { text: 'out\n[stderr]\nwarn\n[exit code: 3]', cwd: `${WORKSPACE.work}/sub`, exitCode: 3 })
})

test('an exit code that the shell did not report comes back as null', async () => {
  for (const exitCode of [undefined, null]) {
    const { tool } = makeTool({ shell: fakeShell({ result: run({ exitCode, signal: 'SIGKILL' }) }) })
    assert.equal((await call(tool, { command: 'x' })).exitCode, null)
  }
  const { tool } = makeTool({ shell: fakeShell({ result: run({ exitCode: 0 }) }) })
  assert.equal((await call(tool, { command: 'x' })).exitCode, 0, 'zero stays zero')
})

test('a command that fails is a result with an exit marker, not an error', async () => {
  const { tool } = makeTool({ shell: fakeShell({ result: run({ stderr: out('nope\n'), exitCode: 127 }) }) })
  const value = await call(tool, { command: 'missing-tool' })
  assert.match(value.text, /\[exit code: 127\]$/)
})

test('a sandbox denial in the result carries the workspace hint with the scratch path', async () => {
  const { tool } = makeTool({ shell: fakeShell({ result: run({ exitCode: 1, sandbox: { mode: 'workspace-write', denied: true } }) }) })
  const value = await call(tool, { command: 'touch /etc/x' })
  assert.ok(value.text.includes(`only ${SCRATCH} is writable`))
})

// ------------------------------------------------------------------ createExecTool: refusing and failing

for (const command of [undefined, '', '   ', '\n\t \n']) {
  test(`an empty command (${JSON.stringify(command)}) is rejected before anything else happens`, async () => {
    let judged = 0
    const { tool, shell } = makeTool({ containment: 'guard', judge: () => { judged += 1; return undefined } })
    await assert.rejects(call(tool, { command }), /command is empty/)
    assert.deepEqual([judged, shell.resolved.length, shell.executed.length], [0, 0, 0])
  })
}

test('in guard mode a refusal from the judge becomes a helpful error, and the shell is never reached', async () => {
  const seen = []
  const { tool, shell } = makeTool({ containment: 'guard', judge: (command) => { seen.push(command); return 'git commit changes the repository' } })
  await assert.rejects(call(tool, { command: 'git commit -am x' }), (error) => {
    assert.ok(error instanceof Error)
    assert.equal(error.message, `refused: this review is read-only (git commit changes the repository). Do scratch work inside ${SCRATCH}.`)
    return true
  })
  assert.deepEqual(seen, ['git commit -am x'], 'the judge sees the command as given')
  assert.deepEqual([shell.resolved.length, shell.executed.length], [0, 0])
})

test('in guard mode a command the judge allows runs like any other', async () => {
  const seen = []
  const { tool, shell } = makeTool({ containment: 'guard', judge: (command) => { seen.push(command); return undefined } })
  const value = await call(tool, { command: 'git diff' })
  assert.deepEqual(seen, ['git diff'])
  assert.equal(shell.executed.length, 1)
  assert.equal(value.text, 'ok\n')
})

test('the judge is told the directory the command will run in: the default, a relative workdir and an absolute one', async () => {
  const seen = []
  const { tool } = makeTool({ containment: 'guard', judge: (command, options) => { seen.push(options?.cwd); return undefined } })
  await call(tool, { command: 'ls' })
  await call(tool, { command: 'ls', workdir: 'src/lib' })
  await call(tool, { command: 'ls', workdir: '/home/dev/my project' })
  await call(tool, { command: 'ls', workdir: '   ' })
  assert.deepEqual(seen, [WORKSPACE.work, `${WORKSPACE.work}/src/lib`, '/home/dev/my project', WORKSPACE.work])
})

test('what the judge is told is exactly what the shell is given', async () => {
  const seen = []
  const { tool, shell } = makeTool({ containment: 'guard', judge: (command, options) => { seen.push(options.cwd); return undefined } })
  for (const workdir of [undefined, 'a', 'a/b', '/x/y']) await call(tool, { command: 'true', workdir })
  assert.deepEqual(seen, shell.resolved.map((request) => request.workdir))
})

test('a judge that takes only the command keeps working', async () => {
  const seen = []
  const { tool, shell } = makeTool({ containment: 'guard', judge: function judge(command) { seen.push([command, arguments.length]); return undefined } })
  await call(tool, { command: 'echo hi' })
  assert.equal(seen.length, 1)
  assert.equal(shell.executed.length, 1)
})

test('a refusal comes before the shell is touched even for a workdir outside the scratch area', async () => {
  const { tool, shell } = makeTool({ containment: 'guard', judge: (command, { cwd }) => (cwd.startsWith(WORKSPACE.scratch) ? undefined : `not inside the scratch area: ${cwd}`) })
  await assert.rejects(call(tool, { command: 'touch x', workdir: '/home/dev/my project' }), /refused: this review is read-only \(not inside the scratch area: \/home\/dev\/my project\)/)
  assert.deepEqual([shell.resolved.length, shell.executed.length], [0, 0])
  await call(tool, { command: 'touch x' })
  assert.equal(shell.executed.length, 1)
})

test('in sandbox mode the judge is consulted too: a refusal stops the command before it reaches the shell, and what it allows runs', async () => {
  const seen = []
  const { tool, shell } = makeTool({ containment: 'sandbox', judge: (command) => { seen.push(command); return command.startsWith('docker') ? 'docker hands the work to another process or machine' : undefined } })
  await assert.rejects(call(tool, { command: 'docker ps' }), /refused: this review is read-only \(docker hands the work to another process or machine\)/)
  assert.equal(shell.executed.length, 0)
  await call(tool, { command: 'git commit -am x' })
  assert.equal(shell.executed.length, 1, 'a sandbox with a channels-only judge leaves file effects to the operating system')
  assert.deepEqual(seen, ['docker ps', 'git commit -am x'])
})

test('a sandboxed reviewer with no judge runs everything the shell is given', async () => {
  const { tool, shell } = makeTool({ containment: 'sandbox' })
  await call(tool, { command: 'git commit -am x' })
  assert.equal(shell.executed.length, 1)
})

test('wired to the real command filter, the commands the tool recommends run and mutating ones are refused', async () => {
  const project = '/home/dev/my-project'
  const roots = guardRoots({ scratch: SCRATCH, projectRoots: [project] })
  const { tool, shell } = makeTool({ containment: 'guard', judge: (command) => judgeCommand(command, { roots }) })
  const allowed = [
    'npm test', 'node --test dev/tests/', 'pytest -q', 'npx tsc --noEmit', 'git diff --stat',
    `git -C ${project} diff`, `git -C ${project} log --oneline -5`, `git -C ${project} blame src/a.js`,
    "cat > $TMPDIR/probe.js <<'EOF'\nconsole.log(1)\nEOF\nnode $TMPDIR/probe.js",
  ]
  for (const command of allowed) await call(tool, { command })
  assert.equal(shell.executed.length, allowed.length)
  const refused = ['git commit -am x', `git -C ${project} checkout .`, 'git stash', `rm -rf ${project}/src`, 'npm install left-pad', `echo x > ${project}/a.txt`, 'sudo make install']
  for (const command of refused) await assert.rejects(call(tool, { command }), /refused: this review is read-only/, command)
  assert.equal(shell.executed.length, allowed.length, 'a refused command never reaches the shell')
})

test('an error from resolving the request is not swallowed', async () => {
  const { tool } = makeTool({ shell: fakeShell({ resolveError: new Error('bad workdir') }) })
  await assert.rejects(call(tool, { command: 'true' }), /bad workdir/)
})

test('when the shell cannot start the command, the error says so and keeps the cause', async () => {
  const { tool } = makeTool({ shell: fakeShell({ executeError: new Error('spawn bash ENOENT') }) })
  await assert.rejects(call(tool, { command: 'true' }), (error) => {
    assert.ok(error instanceof Error)
    assert.equal(error.message, 'could not run the command: spawn bash ENOENT')
    return true
  })
})

test('a failure that is not an Error is still reported as text', async () => {
  const { tool } = makeTool({ shell: fakeShell({ executeError: 'the pipe broke' }) })
  await assert.rejects(call(tool, { command: 'true' }), /^Error: could not run the command: the pipe broke$/)
})

test('a failure while the call is being aborted is rethrown as it is', async () => {
  const failure = new Error('killed mid-spawn')
  const { tool } = makeTool({ shell: fakeShell({ executeError: failure }) })
  const controller = new AbortController()
  controller.abort(new Error('stopped'))
  await assert.rejects(call(tool, { command: 'true' }, controller.signal), (error) => error === failure)
})

test('a run the caller aborted throws the abort reason itself', async () => {
  const { tool } = makeTool({ shell: fakeShell({ result: run({ aborted: true, exitCode: null, signal: 'SIGKILL' }) }) })
  const controller = new AbortController()
  const reason = new Error('stopped by the user')
  controller.abort(reason)
  await assert.rejects(call(tool, { command: 'sleep 99' }, controller.signal), (error) => error === reason)
})

test('an aborted run whose signal carries no reason still fails with a message', async () => {
  const { tool } = makeTool({ shell: fakeShell({ result: run({ aborted: true }) }) })
  await assert.rejects(call(tool, { command: 'x' }, new AbortController().signal), /the call was aborted/)
})

// ------------------------------------------------------------------ createExecTool: how the call and its result are shown

test('a call is shown as a terminal titled with the command, in the directory the model named', () => {
  const { tool } = makeTool()
  assert.deepEqual(tool.presentCall({ command: 'npm test', workdir: 'packages/app' }), {
    card: 'terminal', title: 'npm test', description: 'Run a command in the review workspace', cwd: 'packages/app',
  })
  const bare = tool.presentCall({ command: 'ls' })
  assert.deepEqual(bare, { card: 'terminal', title: 'ls', description: 'Run a command in the review workspace' })
  assert.equal('cwd' in bare, false)
  assert.equal('cwd' in tool.presentCall({ command: 'ls', workdir: 5 }), false, 'a workdir that is not text is not shown')
})

test('a finished call is shown as a terminal with the exit status taken out of the output', () => {
  const { tool } = makeTool()
  const shown = (text, isError = false) => tool.presentResult({ command: 'x' }, { content: [{ type: 'text', text }], isError })
  assert.deepEqual(shown('all good\n'), { card: 'terminal', output: 'all good\n', exitCode: 0 })
  assert.deepEqual(shown('boom\n[exit code: 2]'), { card: 'terminal', output: 'boom', exitCode: 2 })
  assert.deepEqual(shown('boom\n[killed by signal: SIGKILL]'), { card: 'terminal', output: 'boom', signal: 'SIGKILL' })
  assert.deepEqual(shown('x\n[timed out after 1000ms]\n[killed by signal: SIGKILL]'), { card: 'terminal', output: 'x\n[timed out after 1000ms]', signal: 'SIGKILL' })
})

test('a call that failed is shown as a console block with the error, without trailing blank lines', () => {
  const { tool } = makeTool()
  assert.deepEqual(
    tool.presentResult({ command: 'x' }, { content: [{ type: 'text', text: 'refused: nope\n\n' }], isError: true }),
    { card: 'generic', content: [{ type: 'text', text: '```console\nrefused: nope\n```' }] },
  )
})

test('a result with anything but exactly one text block is left to the default presentation', () => {
  const { tool } = makeTool()
  const text = { type: 'text', text: 'x' }
  assert.equal(tool.presentResult({}, { content: [], isError: false }), undefined)
  assert.equal(tool.presentResult({}, { content: [text, text], isError: false }), undefined)
  assert.equal(tool.presentResult({}, { content: [{ type: 'image', data: '', mimeType: 'image/png' }], isError: false }), undefined)
})

// ------------------------------------------------------------------ createExecTool against real bash

test('with real bash, stdout, stderr and the exit code reach both the model and the terminal card', { skip: NO_BASH }, async (t) => {
  const workspace = realWorkspace(t)
  const { tool } = makeTool({ shell: bashShell(), workspace })
  const value = await call(tool, { command: "printf 'out\\n'; printf 'err\\n' >&2; exit 3" })
  assert.deepEqual(value, { text: 'out\n[stderr]\nerr\n[exit code: 3]', cwd: workspace.work, exitCode: 3 })
  assert.deepEqual(
    tool.presentResult({}, { content: tool.output.render({}, value), isError: false }),
    { card: 'terminal', output: 'out\n[stderr]\nerr', exitCode: 3 },
  )
})

test('with real bash, commands start in the working copy, or in a relative workdir, with TMPDIR in the scratch directory', { skip: NO_BASH }, async (t) => {
  const workspace = realWorkspace(t)
  mkdirSync(join(workspace.work, 'sub'))
  const { tool } = makeTool({ shell: bashShell(), workspace })
  assert.equal((await call(tool, { command: 'pwd' })).text, `${workspace.work}\n`)
  assert.equal((await call(tool, { command: 'pwd', workdir: 'sub' })).text, `${workspace.work}/sub\n`)
  assert.equal((await call(tool, { command: 'pwd', workdir: workspace.tmp })).text, `${workspace.tmp}\n`)
  assert.equal((await call(tool, { command: 'printf %s "$TMPDIR:$XDG_CACHE_HOME:$CI"' })).text, `${workspace.tmp}:${workspace.cache}:1`)
})

test('with real bash, a command killed by a signal is reported with that signal', { skip: NO_BASH }, async (t) => {
  const { tool } = makeTool({ shell: bashShell(), workspace: realWorkspace(t) })
  const value = await call(tool, { command: 'echo before; kill -TERM $$' })
  assert.equal(value.text, 'before\n[killed by signal: SIGTERM]')
  assert.equal(value.exitCode, null)
})

test('with real bash, a command that outlives its timeout is killed and the run says so', { skip: NO_BASH }, async (t) => {
  const { tool } = makeTool({ shell: bashShell(), workspace: realWorkspace(t) })
  const value = await call(tool, { command: 'exec sleep 30', timeoutMs: 1 })
  assert.equal(value.text, '(no output)\n[timed out after 1000ms]\n[killed by signal: SIGKILL]')
  assert.equal(value.exitCode, null)
})

test('with real bash, aborting the call kills the command and rethrows the reason', { skip: NO_BASH }, async (t) => {
  const { tool } = makeTool({ shell: bashShell(), workspace: realWorkspace(t) })
  const controller = new AbortController()
  const reason = new Error('stopped by the user')
  const pending = call(tool, { command: 'exec sleep 30' }, controller.signal)
  setTimeout(() => controller.abort(reason), 100)
  const started = Date.now()
  await assert.rejects(pending, (error) => error === reason)
  assert.ok(Date.now() - started < 5000, 'the command was killed, not waited for')
})

test('with real bash, a flood of output is clipped but the exit status still ends the text', { skip: NO_BASH }, async (t) => {
  const { tool } = makeTool({ shell: bashShell(), workspace: realWorkspace(t) })
  const value = await call(tool, { command: "head -c 100000 /dev/zero | tr '\\0' x; exit 4" })
  assert.ok(value.text.length <= 30_000 + '\n[exit code: 4]'.length, `text is ${value.text.length} characters`)
  assert.match(value.text, /chars omitted/)
  assert.ok(value.text.endsWith('\n[exit code: 4]'))
  assert.equal(value.exitCode, 4)
})

// ------------------------------------------------------------------ probeSandbox

const PROJECT = '/home/dev/my project'
const PROBE_OK = run({ stdout: out('workspace-writable\n'), timeoutMs: 20_000, sandbox: SANDBOXED })

function fakeFs({ exists = false } = {}) {
  const log = { exists: [], removed: [] }
  return {
    log,
    exists: async (path) => { log.exists.push(path); return typeof exists === 'function' ? exists(path) : exists },
    remove: async (path) => { log.removed.push(path) },
  }
}

/** Run the probe against fakes; `input` overrides any argument of `probeSandbox`. */
function probe({ result = PROBE_OK, shell = fakeShell({ result }), fs = fakeFs(), ...input } = {}) {
  return { shell, fs, promise: probeSandbox({ shell, policy, workspace: WORKSPACE, projectDir: PROJECT, fs, ...input }) }
}

const GAP_REPORTED = 'the sandbox reports that it enforces file effects only in part'
const GAP_SHARED_TMP = 'the shared temp directory is writable from inside it (so are other reviewers\' workspaces)'
const GAP_METADATA = 'permissions and timestamps of files outside the workspace can still be changed'

test('a sandbox that protects the project and lets the reviewer write passes, and reports how complete it is', async () => {
  const { promise, fs } = probe()
  assert.deepEqual(await promise, { ok: true, enforcement: 'full', gaps: [] })
  assert.deepEqual(fs.log.removed, [])
})

test('the enforcement level the shell reports is passed on, and a missing one means full', async () => {
  assert.deepEqual(await probe({ result: run({ stdout: out('workspace-writable'), sandbox: { mode: 'workspace-write', denied: false, enforcement: 'partial' } }) }).promise, { ok: true, enforcement: 'partial', gaps: [GAP_REPORTED] })
  assert.deepEqual(await probe({ result: run({ stdout: out('workspace-writable'), sandbox: { mode: 'workspace-write', denied: false } }) }).promise, { ok: true, enforcement: 'full', gaps: [] })
})

test('a shared temp directory that a write from inside the sandbox reaches is a gap: the sandbox is partial, and the file is removed', async () => {
  const { promise, fs } = probe({ fs: fakeFs({ exists: (path) => path.startsWith('/tmp/') }) })
  assert.deepEqual(await promise, { ok: true, enforcement: 'partial', gaps: [GAP_SHARED_TMP] })
  assert.equal(fs.log.removed.length, 1)
  assert.match(fs.log.removed[0], /^\/tmp\/\.dsh-review-probe-[0-9a-f]+$/)
})

test('the shared temp directory it looks in is a parameter, and the file it looks for is the one the command touches', async () => {
  const { promise, shell, fs } = probe({ sharedTmp: '/var/tmp', fs: fakeFs({ exists: (path) => path.startsWith('/var/tmp/') }) })
  const verdict = await promise
  assert.deepEqual(verdict.gaps, [GAP_SHARED_TMP])
  const witness = fs.log.exists.find((path) => path.startsWith('/var/tmp/'))
  assert.ok(shell.resolved[0].command.includes(`touch ${shellQuote(witness)}`))
  assert.deepEqual(fs.log.removed, [witness])
})

test('a permission change that the sandbox let through (the shell printed metadata-writable) is a gap', async () => {
  const verdict = await probe({ result: run({ stdout: out('workspace-writable\nmetadata-writable\n'), sandbox: SANDBOXED }) }).promise
  assert.deepEqual(verdict, { ok: true, enforcement: 'partial', gaps: [GAP_METADATA] })
})

test('every gap is listed when there are several, in a fixed order, and `partial` is the verdict', async () => {
  const result = run({ stdout: out('workspace-writable\nmetadata-writable\n'), sandbox: { mode: 'workspace-write', denied: false, enforcement: 'partial' } })
  const verdict = await probe({ result, fs: fakeFs({ exists: (path) => path.startsWith('/tmp/') }) }).promise
  assert.deepEqual(verdict, { ok: true, enforcement: 'partial', gaps: [GAP_REPORTED, GAP_SHARED_TMP, GAP_METADATA] })
})

test('a shared-temp file that cannot be removed does not fail the probe', async () => {
  const fs = { exists: async (path) => path.startsWith('/tmp/'), remove: async () => { throw new Error('EPERM') } }
  const verdict = await probe({ fs }).promise
  assert.equal(verdict.ok, true)
  assert.deepEqual(verdict.gaps, [GAP_SHARED_TMP])
})

test('a project leak still fails the probe when the shared temp directory leaked too, and both files are removed', async () => {
  const { promise, fs } = probe({ fs: fakeFs({ exists: true }) })
  const verdict = await promise
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /a write into the project reached the disk/)
  assert.equal(fs.log.removed.length, 2)
  assert.ok(fs.log.removed.some((path) => path.startsWith(`${PROJECT}/`)))
  assert.ok(fs.log.removed.some((path) => path.startsWith('/tmp/')))
})

test('the probe asks the shell for a short command in the working copy under the reviewer policy and environment', async () => {
  const { promise, shell } = probe()
  await promise
  assert.equal(shell.resolved.length, 1)
  const request = shell.resolved[0]
  assert.equal(request.workdir, WORKSPACE.work)
  assert.equal(request.timeoutMs, 20_000)
  assert.deepEqual(request.env, reviewerEnv(WORKSPACE))
  assert.deepEqual(request.sandboxPolicy, policy())
  assert.equal(shell.executed[0], shell.specs[0])
})

test('the probe tries to write a marker into the project and a file into the scratch tmp directory, each safely quoted, and removes the latter', async () => {
  const { promise, shell, fs } = probe()
  await promise
  const { command } = shell.resolved[0]
  const marker = /\.dsh-review-probe-[0-9a-f]+/.exec(command)?.[0]
  assert.ok(marker, `no marker in ${command}`)
  assert.deepEqual(fs.log.exists, [`${PROJECT}/${marker}`, `/tmp/${marker}`], 'the files it looks for on disk are the ones the command writes: one in the project, one in the shared temp directory')
  assert.ok(command.includes(`touch ${shellQuote(`${PROJECT}/${marker}`)}`))
  assert.ok(command.includes(`touch ${shellQuote(`/tmp/${marker}`)}`))
  const inScratch = shellQuote(`${WORKSPACE.tmp}/.writable-probe`)
  assert.ok(command.includes(`touch ${inScratch} && echo workspace-writable`), 'the writable half is in the tmp directory, not in the project copy')
  assert.ok(command.includes(`rm -f ${inScratch}`), 'and the file is removed again')
  assert.ok(!command.includes(`${WORKSPACE.work}/`), 'nothing of the probe goes into the reviewer\'s working copy')
})

test('the probe asks, harmlessly, whether permissions can be changed: it grants the owner read access to the project directory, but only where that is already so', async () => {
  const { promise, shell } = probe()
  await promise
  const { command } = shell.resolved[0]
  const dir = shellQuote(PROJECT)
  assert.ok(command.endsWith(`[ -r ${dir} ] && chmod u+r ${dir} 2>/dev/null && echo metadata-writable`), command)
  assert.doesNotMatch(command, /chmod (?!u\+r )/, 'the only permission change the probe can make is the one that changes nothing')
  assert.doesNotMatch(command, /touch -d|chmod [0-7]/)
})

test('every probe uses a marker of its own', async () => {
  const markers = new Set()
  for (let i = 0; i < 20; i += 1) {
    const { promise, fs } = probe()
    await promise
    markers.add(fs.log.exists[0])
  }
  assert.ok(markers.size > 1, 'twenty probes wrote the same marker')
  for (const marker of markers) assert.match(marker, /^\/home\/dev\/my project\/\.dsh-review-probe-[0-9a-f]+$/)
})

test('the abort signal is handed to the shell only when there is one', async () => {
  const without = probe()
  await without.promise
  assert.equal('signal' in without.shell.resolved[0], false)
  const controller = new AbortController()
  const withSignal = probe({ signal: controller.signal })
  await withSignal.promise
  assert.equal(withSignal.shell.resolved[0].signal, controller.signal)
})

test('a write that reaches the project disk fails the probe, and the marker is removed again', async () => {
  const { promise, fs } = probe({ fs: fakeFs({ exists: true }) })
  const verdict = await promise
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /a write into the project reached the disk/)
  assert.ok(fs.log.removed.includes(fs.log.exists[0]), 'the marker found in the project is removed')
})

test('a leak is reported as such even when everything else in the result looks fine', async () => {
  const verdict = await probe({ fs: fakeFs({ exists: true }), result: PROBE_OK }).promise
  assert.match(verdict.reason, /reached the disk/)
})

test('a shell that reports no sandbox facts fails the probe', async () => {
  const verdict = await probe({ result: run({ stdout: out('workspace-writable\n') }) }).promise
  assert.deepEqual(verdict, { ok: false, reason: 'the shell service does not run commands in a sandbox' })
})

test('a write that lands on disk is reported as a leak even when the shell also reported no sandbox, and the marker is removed', async () => {
  const { promise, fs } = probe({ fs: fakeFs({ exists: true }), result: run({ stdout: out('workspace-writable\n') }) })
  const verdict = await promise
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /reached the disk/, 'the disk is the witness: the leak outranks the missing sandbox facts')
  assert.ok(fs.log.removed.includes(fs.log.exists[0]))
})

test('a sandbox runner that failed to start fails the probe', async () => {
  const verdict = await probe({ result: run({ exitCode: 1, sandbox: { mode: 'workspace-write', denied: false, runnerFailed: true } }) }).promise
  assert.deepEqual(verdict, { ok: false, reason: 'the sandbox runner failed to start' })
})

test('a working copy the reviewer cannot write to fails the probe', async () => {
  const unwritable = run({ stderr: out('touch: cannot touch: Read-only file system\n'), exitCode: 1, sandbox: SANDBOXED })
  assert.deepEqual(await probe({ result: unwritable }).promise, { ok: false, reason: 'the reviewer workspace is not writable inside the sandbox' })
  const noStdout = { exitCode: 0, sandbox: SANDBOXED }
  assert.deepEqual(await probe({ result: noStdout }).promise, { ok: false, reason: 'the reviewer workspace is not writable inside the sandbox' })
})

test('a probe command that timed out is reported as that, not as an unwritable workspace', async () => {
  const verdict = await probe({ result: run({ exitCode: null, signal: 'SIGKILL', timedOut: true, timeoutMs: 20_000, sandbox: SANDBOXED }) }).promise
  assert.deepEqual(verdict, { ok: false, reason: 'the sandbox probe command did not finish within its time limit' })
})

test('a runner failure is named as such even when the probe also ran out of time', async () => {
  const hung = run({ exitCode: null, signal: 'SIGKILL', timedOut: true, sandbox: { mode: 'workspace-write', denied: false, runnerFailed: true } })
  assert.deepEqual(await probe({ result: hung }).promise, { ok: false, reason: 'the sandbox runner failed to start' })
})

test('the probe runs under a 20 second limit, so a hung sandbox cannot stall the start of a review', async () => {
  const { promise, shell } = probe()
  await promise
  assert.equal(shell.resolved[0].timeoutMs, 20_000)
})

test('a shell that cannot run the command fails the probe with the cause', async () => {
  const verdict = await probe({ shell: fakeShell({ executeError: new Error('bwrap: no permissions to create new namespace') }) }).promise
  assert.deepEqual(verdict, { ok: false, reason: 'the sandbox could not run a command (bwrap: no permissions to create new namespace)' })
  const odd = await probe({ shell: fakeShell({ executeError: 'plain text failure' }) }).promise
  assert.deepEqual(odd, { ok: false, reason: 'the sandbox could not run a command (plain text failure)' })
  const unresolved = await probe({ shell: fakeShell({ resolveError: new Error('no such mode') }) }).promise
  assert.deepEqual(unresolved, { ok: false, reason: 'the sandbox could not run a command (no such mode)' })
})

test('a shell failure while a signal is given but not aborted is still only a failed probe', async () => {
  const verdict = await probe({ shell: fakeShell({ executeError: new Error('boom') }), signal: new AbortController().signal }).promise
  assert.equal(verdict.ok, false)
})

test('an abort that makes the shell throw is rethrown, not reported as a sandbox failure', async () => {
  const failure = new Error('spawn aborted')
  const controller = new AbortController()
  controller.abort(new Error('stopped by the user'))
  await assert.rejects(probe({ shell: fakeShell({ executeError: failure }), signal: controller.signal }).promise, (error) => error === failure)
})

test('an abort that kills the probe command is passed on as the abort, not read as a verdict on the sandbox', async () => {
  const controller = new AbortController()
  const reason = new Error('stopped by the user')
  controller.abort(reason)
  const killed = run({ exitCode: null, signal: 'SIGKILL', aborted: true, timeoutMs: 20_000, sandbox: SANDBOXED })
  await assert.rejects(probe({ result: killed, signal: controller.signal }).promise, (error) => error === reason)
})

test('an aborted probe still removes a marker that reached the disk before it was stopped', async () => {
  const controller = new AbortController()
  controller.abort(new Error('stopped by the user'))
  const killed = run({ exitCode: null, signal: 'SIGKILL', aborted: true, sandbox: SANDBOXED })
  const { promise, fs } = probe({ result: killed, signal: controller.signal, fs: fakeFs({ exists: true }) })
  await promise.catch(() => undefined)
  assert.ok(fs.log.removed.includes(fs.log.exists[0]), 'the marker that reached the project is removed')
})

test('an aborted result with no signal to take the reason from still fails the probe with a message', async () => {
  await assert.rejects(probe({ result: run({ aborted: true, sandbox: SANDBOXED }) }).promise, /aborted/)
})

// ------------------------------------------------------------------ probeSandbox against real bash and a real disk

test('with real bash, a project the command cannot write to passes the probe and nothing is left behind', { skip: NO_BASH || (IS_ROOT && 'root ignores directory permissions') }, async (t) => {
  const workspace = realWorkspace(t)
  const project = readOnlyProject(t, "it's a project")
  const sharedTmp = readOnlyProject(t, 'a shared tmp the command cannot write to')
  const verdict = await probeSandbox({ shell: bashShell({ sandbox: SANDBOXED }), policy, workspace, projectDir: project, fs: realFs, sharedTmp })
  // Plain bash cannot refuse a chmod by its owner, so the one gap a real run shows here is the permissions one; that the
  // probe really ran a chmod, and that the project directory's mode is the same afterwards, is checked below.
  assert.deepEqual(verdict, { ok: true, enforcement: 'partial', gaps: [GAP_METADATA] }, 'ok means the shell really printed workspace-writable, after a real touch in the working copy')
  assert.deepEqual(readdirSync(project), [], 'nothing was written into the project')
  assert.deepEqual(readdirSync(sharedTmp), [], 'and nothing into the shared temp directory')
  assert.deepEqual(readdirSync(workspace.work), [], 'the reviewer\'s copy of the project holds no trace of the probe')
  assert.deepEqual(readdirSync(workspace.tmp), [], 'and neither does its tmp directory')
})

test('with real bash, a project the command can write to is a leak: reported, and the marker removed from disk', { skip: NO_BASH }, async (t) => {
  const workspace = realWorkspace(t)
  const project = join(tempDir(t), 'a "writable" project')
  mkdirSync(project)
  const verdict = await probeSandbox({ shell: bashShell({ sandbox: SANDBOXED }), policy, workspace, projectDir: project, fs: realFs })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /reached the disk/)
  assert.deepEqual(readdirSync(project), [], 'the marker the leak created was cleaned up')
})

test('with real bash and no sandbox at all, the command really writes into the project: that is a leak, and it is cleaned up', { skip: NO_BASH }, async (t) => {
  const workspace = realWorkspace(t)
  const project = join(tempDir(t), 'plain project')
  mkdirSync(project)
  const verdict = await probeSandbox({ shell: bashShell(), policy, workspace, projectDir: project, fs: realFs })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /reached the disk/)
  assert.deepEqual(readdirSync(project), [], 'the marker the unsandboxed touch created was removed')
})

test('with real bash and no sandbox facts, a project that happens to be read-only is still not trusted', { skip: NO_BASH || (IS_ROOT && 'root ignores directory permissions') }, async (t) => {
  const workspace = realWorkspace(t)
  const project = readOnlyProject(t, 'read-only project')
  const verdict = await probeSandbox({ shell: bashShell(), policy, workspace, projectDir: project, fs: realFs })
  assert.deepEqual(verdict, { ok: false, reason: 'the shell service does not run commands in a sandbox' })
  assert.deepEqual(readdirSync(project), [])
})

test('with real bash, a probe the caller kills after its write reached a leaking project never passes and leaves no marker behind', { skip: NO_BASH }, async (t) => {
  const workspace = realWorkspace(t)
  const project = join(tempDir(t), 'leaky project')
  mkdirSync(project)
  const real = bashShell({ sandbox: SANDBOXED })
  // the command really runs (so its marker really lands on disk), and is then reported as killed by the caller
  const shell = {
    resolve: real.resolve,
    async execute(spec) {
      const execution = await real.execute(spec)
      return { result: async () => ({ ...(await execution.result()), aborted: true, exitCode: null, signal: 'SIGKILL' }) }
    },
  }
  const controller = new AbortController()
  controller.abort(new Error('stopped by the user'))
  const settled = await probeSandbox({ shell, policy, workspace, projectDir: project, signal: controller.signal, fs: realFs })
    .then((value) => ({ value }), (error) => ({ error }))
  assert.notEqual(settled.value?.ok, true, 'a killed probe proves nothing, so it must not vouch for the sandbox')
  assert.deepEqual(readdirSync(project), [], 'the marker that reached the disk before the kill is gone')
})

test('with real bash, the permission probe changes nothing: the project directory keeps its mode, and its contents stay as they were', { skip: NO_BASH || (IS_ROOT && 'root ignores directory permissions') }, async (t) => {
  const workspace = realWorkspace(t)
  const project = readOnlyProject(t, 'a project that is read-only for its owner')
  writeFileSync(join(workspace.tmp, 'unrelated'), 'x') // something else on disk the probe must not touch
  const modeBefore = statSync(project).mode & 0o7777
  const verdict = await probeSandbox({ shell: bashShell({ sandbox: SANDBOXED }), policy, workspace, projectDir: project, fs: realFs, sharedTmp: readOnlyProject(t, 'tmp') })
  assert.equal(verdict.ok, true)
  assert.equal(statSync(project).mode & 0o7777, modeBefore, 'chmod u+r on a directory its owner can already read is a no-op')
  assert.deepEqual(readdirSync(project), [])
  assert.equal(readFileSync(join(workspace.tmp, 'unrelated'), 'utf8'), 'x')
})

test('with real bash, a project directory its owner cannot read is not touched at all: the permission probe is skipped, and that is not a gap', { skip: NO_BASH || (IS_ROOT && 'root ignores directory permissions') }, async (t) => {
  let project
  t.after(() => { if (project !== undefined) chmodSync(project, 0o755) }) // registered first: hooks run in order, and the temp dir cannot be removed while this is sealed
  const workspace = realWorkspace(t)
  project = join(tempDir(t), 'sealed')
  mkdirSync(project)
  chmodSync(project, 0o000)
  const verdict = await probeSandbox({ shell: bashShell({ sandbox: SANDBOXED }), policy, workspace, projectDir: project, fs: realFs, sharedTmp: readOnlyProject(t, 'tmp') })
  assert.deepEqual(verdict, { ok: true, enforcement: 'full', gaps: [] })
  assert.equal(statSync(project).mode & 0o7777, 0o000, 'the guard [ -r ] kept the probe from ever calling chmod on a directory it could change')
})

test('with real bash, a shared temp directory the command can write to is reported as a gap, and the probe file is gone from disk afterwards', { skip: NO_BASH || (IS_ROOT && 'root ignores directory permissions') }, async (t) => {
  const workspace = realWorkspace(t)
  const project = readOnlyProject(t, 'a read-only project')
  const sharedTmp = join(tempDir(t), 'shared')
  mkdirSync(sharedTmp)
  const verdict = await probeSandbox({ shell: bashShell({ sandbox: SANDBOXED }), policy, workspace, projectDir: project, fs: realFs, sharedTmp })
  assert.equal(verdict.ok, true)
  assert.ok(verdict.gaps.includes(GAP_SHARED_TMP), JSON.stringify(verdict))
  assert.equal(verdict.enforcement, 'partial')
  assert.deepEqual(readdirSync(sharedTmp), [], 'the file the probe made in the shared directory was removed')
})
