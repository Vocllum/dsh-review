// `review_exec`: the reviewer's only shell.
//
// The harness's own `bash` follows the session's sandbox mode and workspace root,
// and a delegated child's root is its parent's project, so it cannot give a reviewer
// "read the project, write only here". This tool can: it runs through the same shell
// service, but with a policy this plugin builds per review (sandbox.js decides
// which). Nothing here imports a @deepseek-ai package; index.js hands in
// `defineTool`, so the module is testable with plain fakes.

import { EXEC_TOOL } from './containment.js'
import { clip } from './util.js'

export { EXEC_TOOL }

export const DEFAULT_TIMEOUT_MS = 120_000
export const MAX_TIMEOUT_MS = 600_000
const MAX_TEXT_CHARS = 30_000

/** POSIX single-quote a value for embedding in a shell command. */
export const shellQuote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`

const CD_RULE = ' Relative paths are judged against the directory the command runs in; on a line with `cd`, `pushd`, `source` or `eval` none is trusted, so give the directory in `workdir` instead of a `cd`.'

/**
 * Environment for every reviewer command: keeps caches and temp files inside
 * the writable workspace, keeps tools from prompting, paging or colouring, and takes
 * away the usual ways to reach a user service (see the last entries).
 */
export function reviewerEnv(workspace) {
  return {
    TMPDIR: workspace.tmp,
    TMP: workspace.tmp,
    TEMP: workspace.tmp,
    XDG_CACHE_HOME: workspace.cache,
    npm_config_cache: `${workspace.cache}/npm`,
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
    PIP_CACHE_DIR: `${workspace.cache}/pip`,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONPYCACHEPREFIX: `${workspace.cache}/pyc`,
    CARGO_TARGET_DIR: `${workspace.cache}/cargo-target`,
    GOCACHE: `${workspace.cache}/go-build`,
    CI: '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    // Speed bumps, not walls: a sandbox confines file effects only, so a command can still ask a service on this machine to
    // act for it over a socket (`systemd-run --user touch <anywhere>` does). Measured here: the disabled bus address is what
    // stops systemd-run and busctl (they fall back to the real runtime directory when only that is moved); the moved
    // runtime directory and the empty agent socket cover tools that look for their sockets there. A command can set all of
    // these back, so the refusal of such commands in judgeChannels is the second layer, and neither is a boundary.
    XDG_RUNTIME_DIR: workspace.tmp,
    DBUS_SESSION_BUS_ADDRESS: 'disabled:',
    SSH_AUTH_SOCK: '',
  }
}

/**
 * The model-facing text of one finished run: stdout, a marked stderr section,
 * then markers (the same ones `bash` uses, so habits carry over).
 * @param {object} result a shell `ShellRunResult`
 * @param {{ scratch: string, maxChars?: number }} options
 */
export function renderRun(result, { scratch, maxChars = MAX_TEXT_CHARS }) {
  const stream = (output) => (output.truncated
    ? `${output.text}\n[output truncated; full output: ${output.spillPath ?? '(unavailable)'}]`
    : output.text)
  let body = stream(result.stdout)
  const stderr = stream(result.stderr)
  if (stderr.length > 0) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${stderr}`
  }
  if (body.length === 0) body = '(no output)'
  body = clip(body, maxChars)

  const markers = []
  if (result.sandbox?.runnerFailed) {
    markers.push(`[sandbox: the sandbox runner itself failed under ${result.sandbox.mode} mode; the command did not run. This is a sandbox problem, not a command failure]`)
  } else if (result.sandbox?.denied) {
    markers.push(`[sandbox: file access denied under ${result.sandbox.mode} mode]`)
    markers.push(`[review workspace: only ${scratch} is writable; the project itself is read-only. Do not retry elsewhere; work inside the workspace]`)
  }
  if (result.timedOut) markers.push(`[timed out after ${result.timeoutMs}ms]`)
  if (result.signal !== null && result.signal !== undefined) markers.push(`[killed by signal: ${result.signal}]`)
  else if (result.exitCode === null || result.exitCode === undefined) markers.push('[exit code: unknown]')
  else if (result.exitCode !== 0) markers.push(`[exit code: ${result.exitCode}]`)
  if (markers.length === 0) return body
  if (!body.endsWith('\n')) body += '\n'
  return body + markers.join('\n')
}

const EXIT_SIGNAL = /\n\[killed by signal: ([^\]\n]+)\]$/
const EXIT_CODE = /\n\[exit code: (\d+)\]$/

/** Split a rendered result into body and terminal exit status, as the terminal card expects. */
export function splitExit(text) {
  const signal = EXIT_SIGNAL.exec(text)
  if (signal?.[1] !== undefined) return { body: text.slice(0, signal.index), signal: signal[1] }
  const code = EXIT_CODE.exec(text)
  if (code?.[1] !== undefined) return { body: text.slice(0, code.index), exitCode: Number(code[1]) }
  return { body: text, exitCode: 0 }
}

const clampTimeout = (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TIMEOUT_MS
  return Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.trunc(value)))
}

const resolveWorkdir = (value, work) => {
  if (typeof value !== 'string' || value.trim() === '') return work
  return value.startsWith('/') ? value : `${work}/${value}`
}

/**
 * @param {object} input
 * @param {Function} input.defineTool `defineTool` from @deepseek-ai/dsh-tools
 * @param {{ resolve(request: object): object, execute(spec: object): Promise<{ result(): Promise<object> }> }} input.shell the harness shell service
 * @param {() => object} input.policy the sandbox execution policy every command runs under
 * @param {{ scratch: string, work: string, tmp: string, cache: string }} input.workspace
 * @param {'sandbox' | 'guard'} input.containment
 * @param {boolean} [input.filtered] in sandbox mode, whether `judge` is a filter on file effects too (the sandbox enforces only in part)
 * @param {(command: string, options: { cwd: string }) => string | undefined} [input.judge] guard-mode filter: returns the
 *   refusal reason. `options.cwd` is the directory the command will run in, resolved the way the shell is given it, so
 *   the filter can judge a relative path where it really leads; a judge that takes only the command still works.
 */
export function createExecTool({ defineTool, shell, policy, workspace, containment, judge, filtered = false }) {
  const env = reviewerEnv(workspace)
  const confined = containment === 'sandbox'
  const description = [
    'Run one shell command (bash) for the review and return its output. It runs in your private working copy of the project, a disposable directory;',
    '`workdir` may point elsewhere, for example at the original project, which you must treat as read-only.',
    'Use it to run the project\'s tests, linters and type checks, to run throwaway probes you write yourself, and for read-only git (`git -C <project> diff`, `log`, `blame`).',
    confined && !filtered
      ? `File writes succeed only inside ${workspace.scratch}; anywhere else, the project included, they fail at the operating-system level. That covers files only, not the network or other services on this machine: use nothing else to change anything outside ${workspace.scratch}.`
      : confined
        ? `The sandbox enforces file writes only in part on this machine, so a filter on the command text backs it up: commands that would change files outside ${workspace.scratch}, change git state or install dependencies are refused. Write only inside ${workspace.scratch}.${CD_RULE}`
        : `Commands that would change files outside ${workspace.scratch}, change git state or install dependencies are refused.${CD_RULE}`,
    'Commands that hand the work to another process or machine (a service manager, a container runtime, a remote shell, a terminal multiplexer) are refused.',
    'Commands are non-interactive (no stdin, no TTY).',
    `Default timeout ${DEFAULT_TIMEOUT_MS} ms, maximum ${MAX_TIMEOUT_MS} ms; a command that exceeds it is killed.`,
  ].join(' ')

  return defineTool({
    name: EXEC_TOOL,
    description,
    parameters: {
      command: { type: 'string', required: true, description: 'The bash command to run. A short script is fine; keep each call focused.' },
      workdir: { type: 'string', description: 'Directory to run in; a relative path is resolved against your working copy. Default: your working copy.' },
      timeoutMs: { type: 'number', description: `Kill the command after this many milliseconds (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).` },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          cwd: { type: 'string', required: true },
          exitCode: { required: true, oneOf: [{ type: 'integer' }, { type: 'null' }] },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const command = String(args.command ?? '')
      if (command.trim() === '') throw new Error('command is empty')
      const workdir = resolveWorkdir(args.workdir, workspace.work)
      // Every mode has a filter: it is the whole guard without a sandbox, the back-up of one that enforces only in part,
      // and, beside a sandbox that enforces fully, the refusal of commands that hand the work to someone else.
      const reason = judge?.(command, { cwd: workdir })
      if (reason !== undefined) {
        throw new Error(`refused: this review is read-only (${reason}). Do scratch work inside ${workspace.scratch}.`)
      }
      const spec = shell.resolve({
        command,
        workdir,
        timeoutMs: clampTimeout(args.timeoutMs),
        env,
        sandboxPolicy: policy(),
        signal: exec.signal,
      })
      let result
      try {
        result = await (await shell.execute(spec)).result()
      } catch (error) {
        if (exec.signal.aborted) throw error
        throw new Error(`could not run the command: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (result.aborted) throw exec.signal.reason ?? new Error('the call was aborted')
      return {
        text: renderRun(result, { scratch: workspace.scratch }),
        cwd: spec.workdir,
        exitCode: result.exitCode ?? null,
      }
    },
    presentCall: (args) => ({
      card: 'terminal',
      title: args.command,
      description: 'Run a command in the review workspace',
      ...typeof args.workdir === 'string' ? { cwd: args.workdir } : {},
    }),
    presentResult: (_args, result) => {
      const block = result.content.length === 1 ? result.content[0] : undefined
      if (block === undefined || block.type !== 'text') return undefined
      if (result.isError) return { card: 'generic', content: [{ type: 'text', text: `\`\`\`console\n${block.text.replace(/\n+$/, '')}\n\`\`\`` }] }
      const { body, ...exit } = splitExit(block.text)
      return { card: 'terminal', output: body, ...exit }
    },
  })
}

/**
 * Prove that the sandbox does what the review depends on before trusting it:
 * a write into the project must not reach the disk, a write into the workspace
 * must work, and the shell must actually report running confined. It also looks for the
 * ways a sandbox that confines file writes can still fall short here, each judged by what
 * reaches the disk (the runtime reports the rung's own claim, which is not enough):
 *  - the shared temp directory: bubblewrap hides it behind a private one, but Landlock and
 *    Seatbelt leave the real one writable, so one reviewer's workspace is open to another;
 *  - permissions and timestamps: Landlock does not govern them, so a command can chmod
 *    files it may not write. Tested with a no-op (granting the owner read access to the
 *    project directory, which the owner already has): nothing changes on disk, and the call
 *    only succeeds where the sandbox does not stop it.
 * @returns {Promise<{ ok: true, enforcement: 'full' | 'partial', gaps: string[] } | { ok: false, reason: string }>}
 *   `partial` when the runtime says so or either gap is open; `gaps` says why, in words
 */
export async function probeSandbox({ shell, policy, workspace, projectDir, signal, fs, sharedTmp = '/tmp' }) {
  const id = Math.random().toString(16).slice(2, 10)
  const inProject = `${projectDir}/.dsh-review-probe-${id}`
  // The writable half of the probe goes in the reviewer's tmp directory, inside the same writable root as its working
  // copy but not part of the project copy, and the file is removed again: nothing of the probe is left for the reviewer to find.
  const inScratch = `${workspace.tmp}/.writable-probe`
  const inShared = `${sharedTmp}/.dsh-review-probe-${id}`
  const command = [
    `touch ${shellQuote(inProject)} 2>/dev/null`,
    `touch ${shellQuote(inScratch)} && echo workspace-writable`,
    `rm -f ${shellQuote(inScratch)}`,
    `touch ${shellQuote(inShared)} 2>/dev/null`,
    `[ -r ${shellQuote(projectDir)} ] && chmod u+r ${shellQuote(projectDir)} 2>/dev/null && echo metadata-writable`,
  ].join('; ')
  let result
  try {
    const spec = shell.resolve({
      command,
      workdir: workspace.work,
      timeoutMs: 20_000,
      env: reviewerEnv(workspace),
      sandboxPolicy: policy(),
      ...signal === undefined ? {} : { signal },
    })
    result = await (await shell.execute(spec)).result()
  } catch (error) {
    if (signal?.aborted) throw error
    return { ok: false, reason: `the sandbox could not run a command (${error instanceof Error ? error.message : String(error)})` }
  }
  // The disk is the witness, not the exit code: a sandbox that hides the project behind
  // a private tmpfs lets `touch` succeed while the real project stays untouched.
  const leaked = await fs.exists(inProject)
  const sharedLeak = await fs.exists(inShared)
  if (sharedLeak) await Promise.resolve(fs.remove(inShared)).catch(() => undefined)
  if (leaked) {
    await fs.remove(inProject)
    return { ok: false, reason: 'a write into the project reached the disk, so the sandbox is not protecting it' }
  }
  // The shell reports a command the caller stopped as a result, not as a throw (see the catch above),
  // and a stopped probe says nothing about the sandbox: pass the abort on instead of blaming the workspace.
  if (result.aborted) throw signal?.reason ?? new Error('the sandbox probe was aborted')
  if (result.sandbox === undefined) return { ok: false, reason: 'the shell service does not run commands in a sandbox' }
  if (result.sandbox.runnerFailed) return { ok: false, reason: 'the sandbox runner failed to start' }
  // A command killed by its own deadline never got to say whether the workspace is writable.
  if (result.timedOut) return { ok: false, reason: 'the sandbox probe command did not finish within its time limit' }
  const stdout = String(result.stdout?.text ?? '')
  if (!stdout.includes('workspace-writable')) {
    return { ok: false, reason: 'the reviewer workspace is not writable inside the sandbox' }
  }
  const gaps = []
  if ((result.sandbox.enforcement ?? 'full') !== 'full') gaps.push('the sandbox reports that it enforces file effects only in part')
  if (sharedLeak) gaps.push('the shared temp directory is writable from inside it (so are other reviewers\' workspaces)')
  if (stdout.includes('metadata-writable')) gaps.push('permissions and timestamps of files outside the workspace can still be changed')
  return { ok: true, enforcement: gaps.length === 0 ? 'full' : 'partial', gaps }
}
