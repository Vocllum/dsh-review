// Fencing in one reviewer, the instant it is created.
//
// Called from the `agent/created` hook, which the harness runs before the
// agent's first prompt and which fails the creation when it throws. Every step
// here either takes effect or aborts the review: a reviewer that could not be
// contained must not run.

import { randomUUID } from 'node:crypto'
import { createBudget } from './budget.js'
import { EXEC_TOOL, isFullEnforcement, judgeChannels, judgeCommand, guardRoots, toolAllowList } from './containment.js'
import { createExecTool } from './exec.js'
import { finishedSection } from './prompt.js'
import { REVIEW_SOURCE_KIND } from './transcript.js'
import { oneLine } from './util.js'
import { createWatchdog } from './watchdog.js'

/** System-prompt order: after identity (-1000) and persona (0), before plan policy (500). */
export const SECTION_ORDER = 20

// A reviewer's session id carries a fixed first group, so that the plugin can tell its own reviewers from any other
// subagent for as long as the session exists, including after the plugin has forgotten the review (a restart, a
// resume). The rest is an ordinary random v4 UUID, which is the shape the runtime expects of a session id.
const REVIEWER_ID_GROUP = '5e11e000'

/** A fresh session id for a reviewer. */
export const newReviewerId = () => `${REVIEWER_ID_GROUP}${randomUUID().slice(8)}`

/** Whether a session id was minted by `newReviewerId`. */
export const isReviewerId = (id) => typeof id === 'string' && id.startsWith(`${REVIEWER_ID_GROUP}-`)

/**
 * @param {object} input
 * @param {object} input.ctx the plugin's context (global tool view, services)
 * @param {object} input.agent the reviewer that was just created
 * @param {object} input.setup what prepare() decided for this reviewer
 * @param {{ extraTools: string[] }} input.config
 * @param {{ defineTool: Function, setSandboxMode: Function, createUserMessage: Function }} input.deps
 */
export function applyContainment({ ctx, agent, setup, config, deps }) {
  const scoped = agent.ctx
  // The reviewer's own view. `definitions()` with no argument is the global view; the file and shell
  // tools live in the agent preset's realm, an ancestor scope, and a scope key is the agent itself.
  const known = scoped.tools.definitions(agent).map((definition) => definition.name)
  const { allow, missing, refused } = toolAllowList({ known, extra: config.extraTools ?? [] })
  if (missing.length > 0) ctx.logger.warn(`review: configured extra tools do not exist and are ignored: ${missing.join(', ')}`)
  if (refused.length > 0) ctx.logger.warn(`review: configured extra tools are never given to a reviewer (they write files, run commands, or start or message agents, which the reviewer's own restrictions would not follow) and are ignored: ${refused.join(', ')}`)

  // 1. Tools: an allow-list over the inherited tools. `restrict` refuses names it cannot restrict,
  //    i.e. tools registered in the reviewer's own scope: those are exempt from restrictions, so
  //    they stay visible, and they are allowed here because the list wants them. Whatever else is
  //    exempt and not wanted is refused by the guard in step 3.
  restrictTo(scoped, allow)

  // 2. Plus a shell of our own, whose confinement we control.
  //    The command filter runs in every mode, in three strengths:
  //      - no sandbox: the whole guard, with the system temp dirs writable (a tool needs somewhere to put its files);
  //      - a sandbox that enforces only in part (see probeSandbox: a shared temp dir, ungoverned permissions, or its own
  //        report): the same filter, but with the workspace as the only writable place, since the shared temp dir is
  //        exactly what the sandbox does not protect;
  //      - a fully enforcing sandbox: only the refusal of commands that hand the work to another process or machine,
  //        because a sandbox confines file effects, not who is asked to act.
  const sandboxed = setup.containment === 'sandbox'
  const filtered = sandboxed && !isFullEnforcement(setup.enforcement)
  const policy = () => ({ mode: sandboxed ? 'workspace-write' : 'danger-full-access', workspaceRoot: setup.workspace.scratch })
  const roots = guardRoots({ scratch: setup.workspace.scratch, projectRoots: [setup.root, setup.projectDir], temp: !sandboxed })
  scoped.tools.register(createExecTool({
    defineTool: deps.defineTool,
    shell: ctx.shell,
    policy,
    workspace: setup.workspace,
    containment: setup.containment,
    filtered,
    judge: sandboxed && !filtered
      ? (command) => judgeChannels(command)
      : (command, options) => judgeCommand(command, { ...options, roots }),
  }))

  // 3. Whatever else scoped plugins may have registered for this agent cannot run, and once its steps are used up
  //    (see budget.js) nothing but the report can.
  const budget = createBudget({ limit: setup.steps, say: (en, zh) => (setup.zh ? zh : en) })
  setup.budget = budget
  // And it is watched for silence (watchdog.js): when nothing shows it moving for long enough, the review stops it (`onStall`).
  const watch = createWatchdog({ windowMs: setup.stallMs ?? 0, onStall: setup.onStall, ...setup.clock })
  setup.watch = watch
  const allowed = new Set([...allow, EXEC_TOOL, 'structured_output'])
  scoped.tools.guard((execution) => {
    if (!allowed.has(execution.name)) {
      return `\`${execution.name}\` is not available in a review; use ${[...allowed].filter((name) => name !== 'structured_output').join(', ')}`
    }
    return execution.name !== 'structured_output' && budget.spent() ? budget.refusal() : undefined
  })

  // 3b. Count its steps and speak to it as they run out. A step the loop proposes is counted once it is entered; the
  //     messages ride along with that step, so the reviewer reads them before it answers.
  scoped.on('agent/pre-step', async (payload, next) => {
    if (payload.agent === agent) watch.sign()
    const decision = await next()
    if (payload.agent !== agent || decision.kind !== 'enter') return decision
    watch.sign()
    const verdict = budget.step()
    if (verdict.stop) return { kind: 'reject' }
    if (verdict.nudge === undefined) return decision
    const notice = deps.createUserMessage({
      content: [{ type: 'text', text: verdict.nudge }],
      source: { kind: REVIEW_SOURCE_KIND, form: 'notice', summary: oneLine(verdict.nudge, 120) },
    })
    return { ...decision, messages: [...decision.messages, notice] }
  })

  // 3c. The signs of life that are not steps: the model sending anything (a chunk of text, reasoning or a tool call's
  //     arguments, or a finished answer), and a tool call starting or ending. Frames that only open or abandon an attempt
  //     prove nothing.
  scoped.on('agent/assistant-stream', (payload) => {
    if (payload.agent !== undefined && payload.agent !== agent) return
    const { frame } = payload
    if (frame?.type === 'chunk' || (frame?.type === 'end' && frame.outcome?.kind === 'committed')) watch.sign()
  })
  // A tool call is a sign of life at both ends, and while one runs the silence allowed is longer (watchdog.js).
  scoped.on('tools/execute', async (execution, next) => {
    watch.toolStarted(execution.callId, execution.name === EXEC_TOOL
      ? { kind: 'command', label: oneLine(execution.arguments?.command, 100) }
      : { kind: 'tool', label: execution.name })
    try {
      return await next()
    } finally {
      watch.toolEnded(execution.callId)
    }
  })

  // 4. The reviewer's own file tools may only read, whatever the author's mode was.
  deps.setSandboxMode(agent.session, 'read-only')

  // 5. Who it is and how it works.
  scoped.systemPrompt.section({
    name: 'review:reviewer',
    order: SECTION_ORDER,
    text: setup.section,
    interpolate: false,
  })
}

/**
 * Apply `tools.restrict({ allow })`, leaving out any name it reports it cannot restrict.
 * An empty list is valid: it hides every inherited tool.
 */
function restrictTo(scoped, wanted) {
  let allow = [...wanted]
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      scoped.tools.restrict({ allow })
      return
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const named = new Set([...message.matchAll(/"([^"]+)"/g)].map((match) => match[1]))
      const rejected = allow.filter((name) => named.has(name))
      if (rejected.length === 0 || attempt === 3) throw error
      allow = allow.filter((name) => !rejected.includes(name))
    }
  }
}

/**
 * Give a reviewer whose review has ended, and which the runtime has brought back, nothing to work with: no tools,
 * every call refused, a read-only session, and a section that tells it the review is over. Failing closed here costs
 * one polite model reply to a message nobody should send, and keeps a reviewer without its fence from running with the
 * host's default tools.
 * @param {object} input
 * @param {object} input.ctx the plugin's context
 * @param {object} input.agent the reviewer that was just created again
 * @param {{ setSandboxMode: Function }} input.deps
 */
export function closeEnded({ ctx, agent, deps }) {
  const scoped = agent.ctx
  restrictTo(scoped, [])
  scoped.tools.guard((execution) => `\`${execution.name}\` is not available: this review has ended`)
  deps.setSandboxMode(agent.session, 'read-only')
  scoped.systemPrompt.section({ name: 'review:ended', order: SECTION_ORDER, text: finishedSection(), interpolate: false })
  ctx.logger.warn(`review: reviewer ${agent.id} has no review to run (it finished and was brought back, or its review was cancelled); it was given no tools`)
}
