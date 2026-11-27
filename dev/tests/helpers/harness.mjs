// A fake harness for driving host/review.js end to end.
//
// Real: git, the work-tree copy, the private workspaces, the dossier, the report.
// Fake: the subagent service, the shell, the author agent and its session.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReviews } from '../../../host/review.js'

const text = (value) => [{ type: 'text', text: value }]

/** What the runtime leaves in the history after a compaction: one checkpoint message in place of everything before it. */
export const checkpoint = (summary, id = `cp-${Math.random().toString(16).slice(2, 8)}`) => ({ id, role: 'user', content: text(summary), source: { kind: 'compact-checkpoint', compactionId: 'cmp-1' } })

export const user = (value, id = `u-${Math.random().toString(16).slice(2, 8)}`) => ({ id, role: 'user', content: text(value), source: { kind: 'user' } })
export const call = (id, name, args) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
export const assistant = (...content) => ({ id: `a-${Math.random().toString(16).slice(2, 8)}`, role: 'assistant', content })
export const say = (value) => ({ type: 'text', text: value })
export const toolResult = (id, value, isError = false) => ({ role: 'tool', toolCallId: id, isError, content: text(value) })

/** A real git repository with one commit and, unless `clean`, one uncommitted change plus one new file. */
export function makeProject({ clean = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'review-test-proj-'))
  const git = (...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'pipe' })
  git('init', '-q', '.')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'a.js'), 'export const a = 1\n')
  writeFileSync(join(dir, 'README.md'), '# demo\n')
  git('add', '-A')
  git('commit', '-qm', 'initial')
  if (!clean) {
    writeFileSync(join(dir, 'src', 'a.js'), 'export const a = 2\nexport const b = 3\n')
    writeFileSync(join(dir, 'src', 'new.js'), 'export const fresh = true\n')
  }
  return { dir, git, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Messages for one finished round of work on `projectDir`. */
export function sampleMessages(projectDir, { claim = 'Done. All tests pass.', request = 'Add the b constant and keep a in sync' } = {}) {
  return [
    user(request),
    assistant(say('Working on it.'), call('c1', 'edit', { file_path: `${projectDir}/src/a.js`, old_string: '1', new_string: '2' })),
    toolResult('c1', 'edited'),
    assistant(call('c2', 'bash', { command: 'npm test' })),
    toolResult('c2', 'ok 1 - a\n'),
    assistant(say(claim)),
  ]
}

export const GOOD_REVIEW = Object.freeze({
  verdict: 'changes-requested',
  summary: 'Adds b but a is not kept in sync.',
  findings: [
    { severity: 'high', title: 'a and b disagree', location: 'src/a.js:2', evidence: 'a = 2, b = 3', impact: 'consumers see mixed values', fix: 'derive b from a', confidence: 'verified' },
    { severity: 'nit', title: 'No trailing newline', location: 'src/new.js:1', evidence: 'git diff', impact: 'cosmetic', confidence: 'verified' },
  ],
  claimCheck: [{ claim: 'All tests pass', status: 'confirmed', note: 'npm test exit 0 in ledger' }],
  verified: ['node --test: 3 passed'],
  unverified: ['Windows'],
})

export const SANDBOX_OK = {
  stdout: { text: 'workspace-writable\n', truncated: false },
  stderr: { text: '', truncated: false },
  exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 20000,
  sandbox: { mode: 'workspace-write', denied: false, enforcement: 'full' },
}

export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/**
 * @param {object} [options]
 * @param {string} [options.status] author agent status
 * @param {object} [options.shellResult] what the fake shell returns for every command
 * @param {Function} [options.startActivation] replaces the fake subagent start
 * @param {object} [options.config] overrides of the plugin config
 * @param {string[]} [options.tools] global tool names
 */
export function makeHarness(options = {}) {
  const project = options.project ?? makeProject()
  const messages = options.messages ?? sampleMessages(project.dir)
  const hooks = []
  const warnings = []
  const delivered = []
  const sandboxModes = []
  const idle = deferred()
  const workspaces = new Set()

  const config = {
    maxTurns: 2, maxSteps: 60, stallMinutes: 0, model: '', reasoningEffort: '', // the silence watch is off unless a test turns it on
    requireSandbox: false, extraTools: [], extraInstructions: '',
    ...options.config,
  }

  const author = {
    id: 'author-1',
    status: options.status ?? 'idle',
    options: { provider: 'prov', model: 'big-model', reasoningEffort: 'high' },
    session: {
      header: { cwd: project.dir, origin: options.origin },
      deriveMessages: () => messages,
      requestHeader: () => undefined,
      append: () => undefined,
    },
    followup: (message) => { delivered.push(message) },
    whenIdle: () => idle.promise,
    ctx: {},
  }

  const toolNames = options.tools ?? ['read', 'read_image', 'glob', 'grep', 'bash', 'write', 'edit', 'subagent', 'subagent_fork', 'send_message', 'web_fetch']
  const started = []
  const children = []

  const fakeChild = (spec) => {
    const calls = { restrict: [], register: [], guard: [], section: [], on: [] }
    const child = {
      id: spec.childId,
      session: { header: { cwd: spec.cwd, origin: 'subagent' } },
      calls,
      ctx: {
        // What a listener registered on the reviewer's own scope is: kept, so a test can run it the way the loop would.
        on: (name, fn) => { const entry = { name, fn }; calls.on.push(entry); return () => { calls.on.splice(calls.on.indexOf(entry), 1) } },
        tools: {
          definitions: (scope) => { calls.definitionsScope = scope; return toolNames.map((name) => ({ name })) },
          restrict: (filter) => {
            if (options.restrictThrows) throw new Error('restrict failed')
            const rejected = (filter.allow ?? []).filter((name) => (options.restrictRejects ?? []).includes(name))
            if (rejected.length > 0) throw new Error(`tools.restrict() names unknown global tool${rejected.length > 1 ? 's' : ''} ${rejected.map((name) => `"${name}"`).join(', ')}; known global tools: ${toolNames.join(', ')}`)
            calls.restrict.push(filter)
            return () => {}
          },
          register: (definition) => { calls.register.push(definition); return () => {} },
          guard: (fn) => { calls.guard.push(fn); return () => {} },
        },
        systemPrompt: { section: (section) => { calls.section.push(section); return () => {} } },
      },
    }
    children.push(child)
    return child
  }

  // The real runtime writes every child's name into its creator's catalog and never takes one out (dsh-subagent names.ts,
  // catalog.ts), so a name an earlier reviewer had is not free again, finished or not; a bad name is refused outright.
  const usedNames = new Set(options.usedNames ?? [])
  /** Every `interrupt()` the plugin made: which child, and under what authority. */
  const interrupts = []
  const subagents = {
    // The runtime's interrupt cancels the child's current turn, which ends it as `aborted` with whatever it had said last.
    interrupt: options.interrupt ?? ((childId, authority) => {
      interrupts.push({ childId, authority })
      const entry = started.find((one) => one.spec.childId === childId)
      if (entry !== undefined && options.interruptSettles !== false) entry.finish({ output: options.lastWords === undefined ? [] : text(options.lastWords), stopReason: 'aborted' })
    }),
    startActivation: options.startActivation ?? (async (spec) => {
      if (spec.name !== undefined) {
        if (!/^[a-z][a-z0-9-]{0,31}$/u.test(spec.name) || spec.name === 'lead') {
          throw Object.assign(new Error(`agent name ${JSON.stringify(spec.name)} is invalid`), { code: 'INVALID_AGENT_NAME' })
        }
        if (usedNames.has(spec.name)) {
          throw Object.assign(new Error(`agent name ${JSON.stringify(spec.name)} is already used by another subagent you created; choose another name`), { code: 'DUPLICATE_AGENT_NAME' })
        }
        usedNames.add(spec.name)
      }
      const child = fakeChild(spec)
      for (const hook of hooks.filter((entry) => entry.name === 'agent/created')) await hook.fn({ agent: child, source: 'startup' })
      const result = deferred()
      const activation = {
        childId: spec.childId,
        name: spec.name,
        result: result.promise,
        disposed: 0,
        dispose: async () => {
          activation.disposed += 1
          result.resolve({ output: [], stopReason: 'aborted' })
        },
      }
      const entry = { spec, child, activation, finish: (value) => result.resolve(value), fail: (error) => result.reject(error), workspaceSnapshot: undefined }
      // What the reviewer would see in its working directory the moment it starts.
      try { entry.workspaceSnapshot = readdirSync(spec.cwd, { recursive: true }).map(String).sort() } catch { entry.workspaceSnapshot = [] }
      workspaces.add(spec.cwd.replace(/\/work$/, ''))
      started.push(entry)
      return activation
    }),
  }

  const ctx = {
    logger: { info: () => {}, warn: (...parts) => { warnings.push(parts.join(' ')) }, error: (...parts) => { warnings.push(parts.join(' ')) } },
    on: (name, fn) => { const entry = { name, fn }; hooks.push(entry); return () => { hooks.splice(hooks.indexOf(entry), 1) } },
    get: (name) => ({ workingDirectory: undefined, llm: undefined, ...options.services })[name],
    shell: {
      resolve: (request) => ({ ...request, resolved: true }),
      execute: async (spec) => {
        const behaviour = options.shell ?? (() => SANDBOX_OK)
        return { result: async () => behaviour(spec) }
      },
    },
    subagents,
  }

  let counter = 0
  const deps = {
    createUserMessage: ({ content, source }) => ({ id: `m${(counter += 1)}`, role: 'user', content, source }),
    defineTool: (definition) => definition,
    setSandboxMode: (session, mode) => { sandboxModes.push({ session, mode }) },
    fsApi: options.fsApi ?? { exists: async () => false, remove: async () => {} },
    ...options.deps,
  }

  const reviews = createReviews({ ctx, config, deps })

  const invoke = (rawInput = '', agent = author) => {
    const controller = new AbortController()
    return { promise: reviews.handle({ commandId: 'cmd-1', agent, rawInput, attachments: [], signal: controller.signal }), controller }
  }

  return {
    project, author, messages, reviews, config, hooks, warnings, delivered, sandboxModes, started, children, idle, usedNames, interrupts,
    invoke,
    run: (rawInput, agent) => invoke(rawInput, agent).promise,
    /** Wait until `check()` is true (polling the event loop), or fail. */
    async until(check, label = 'condition', ms = 4000) {
      const deadline = Date.now() + ms
      while (!check()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    },
    /** A second agent object under an existing child's id, the way a restarted agent scope would appear. */
    makeChild: (id) => fakeChild({ childId: id, cwd: children.find((child) => child.id === id)?.session.header.cwd }),
    workspaceDirs: () => [...workspaces],
    leftoverWorkspaces: () => [...workspaces].filter((dir) => existsSync(dir)),
    async close() {
      await reviews.dispose()
      project.cleanup()
    },
  }
}
