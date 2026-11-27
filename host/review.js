// The orchestrator: one `/review` from command to delivered report.
//
//   idle?  ->  dossier (history + git)  ->  private workspace + work-tree copy
//          ->  sandbox probe  ->  start the reviewer  ->  wait  ->  deliver
//
// A review has no clock. Its work is bounded in steps (budget.js), and the reviewer is asked to wrap up as they run out.
// What is watched is silence (watchdog.js): a reviewer that shows no sign of life for long enough is stopped and reported.
//
// The command returns as soon as the reviewer is running. A command that stayed
// pending until the report came back would lock the composer for the whole review
// (the web client does that for every pending command), and the report has to go
// to the author as a message anyway, so progress lives where every subagent's
// does: in the subagents list at the top of the conversation.
//
// Everything that touches the harness arrives through `ctx` and `deps`, so the
// whole flow runs in tests against fakes. A command handler never throws: every
// failure ends as an `{ kind: 'error' }` result, or, once the review is in the
// background, as a failure report delivered to the author.

import { randomUUID } from 'node:crypto'
import { parseArgs, usage } from './args.js'
import { stepsFrom } from './budget.js'
import { applyContainment, closeEnded, isReviewerId, newReviewerId } from './reviewer.js'
import { buildDossier } from './dossier.js'
import { isFullEnforcement, makeWorkspace, removeWorkspace, sweepStaleWorkspaces } from './containment.js'
import { probeSandbox } from './exec.js'
import { fingerprint as gitFingerprint } from './git.js'
import { REVIEW_SCHEMA, reviewerSection, taskPrompt } from './prompt.js'
import { composeDelivery, mergeRecords, toRecord } from './result.js'
import { snapshotWorktree } from './snapshot.js'
import { analyze } from './transcript.js'
import { chineseOrNot, formatDuration, oneLine, plain, plural } from './util.js'
import { stallMsFrom } from './watchdog.js'

const STOPPED = Symbol('stopped')
const STALLED = Symbol('stalled')

/** How long a reviewer that went quiet is given, after it is interrupted, to settle with whatever it had: one that cannot is not waited for. */
const STALL_GRACE_MS = 5000

/** How long to wait for a reviewer to be torn down. A reviewer stuck in a request that cannot be abandoned must not hold the author's next review up. */
const DISPOSE_GRACE_MS = 10_000

/** `/review status` mentions how long the reviewer has been quiet once it is at least this long. */
const QUIET_SHOWN_MS = 60_000

/** The soft cap, in characters, on the evidence handed to the reviewer. */
const REVIEW_BUDGET = 60000

/** How many numbered names (review, review-2, ...) to try before a name that cannot have been used. */
const MAX_NAME_ATTEMPTS = 100

/** A failure with a message fit to show the user as is. */
class ReviewError extends Error {}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
})

/** Wait for `promise`, but no longer than `ms` (and never rejecting): what it comes to later is nobody's business any more. */
const within = (promise, ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms)
  timer.unref?.()
  Promise.resolve(promise).then(resolve, resolve).finally(() => clearTimeout(timer))
})

const errorText = (error) => (error instanceof Error ? error.message : String(error))
const isAbort = (error) => error?.name === 'AbortError' || error?.code === 'ABORT_ERR'

/** `provider/model` as the harness spells a route. */
function routeLabel(route) {
  const base = route.provider && route.model ? `${route.provider}/${route.model}` : route.model ?? route.provider ?? 'the current model'
  return route.reasoningEffort ? `${base} (${route.reasoningEffort})` : base
}

/** The route the author is on now, which the reviewer inherits unless overridden. */
function parentRoute(agent) {
  let config
  try { config = agent.session.requestHeader?.()?.config } catch { config = undefined }
  const source = config ?? agent.options ?? {}
  return { provider: source.provider, model: source.model, reasoningEffort: source.reasoningEffort }
}

/** Parse `provider/model` (or a bare model id) from the configuration string. */
function parseModel(value) {
  const text = String(value ?? '').trim()
  if (text === '' || text.startsWith('/') || text.endsWith('/')) return undefined // blank, or naming no provider or no model
  const slash = text.indexOf('/')
  return slash > 0 ? { provider: text.slice(0, slash), model: text.slice(slash + 1) } : { model: text }
}

/** The window of rounds a review looks at: the setting is a number a user typed, so a fraction is rounded down and nonsense is 2. */
function turnsFrom(setting) {
  const turns = Math.floor(Number(setting))
  return Number.isFinite(turns) && turns >= 1 && turns <= 10 ? turns : 2
}

/** The language of this machine, for a conversation that has said nothing yet. */
function systemIsChinese() {
  try { return /^zh/i.test(Intl.DateTimeFormat().resolvedOptions().locale) } catch { return false }
}

const t = (zh) => (en, cn) => (zh ? cn : en)

export function createReviews({ ctx, config, deps }) {
  const {
    createUserMessage,
    defineTool,
    setSandboxMode,
    logger = ctx.logger,
    now = Date.now,
    snapshot = snapshotWorktree,
    fingerprint = gitFingerprint,
    probe = probeSandbox,
    fsApi,
    clock, // { now, setTimer, clearTimer } for the silence watch; the real ones unless a test passes its own
    stallGraceMs = STALL_GRACE_MS,
  } = deps

  /** parent agent id -> the review it is waiting for */
  const runs = new Map()
  /** child id -> what the creation hook must apply to that reviewer */
  const pending = new Map()
  /** parent agent id -> the last finished review, for `/review help` */
  const finished = new Map()
  const lifecycle = new AbortController()

  // The reviewer is fenced in the instant it exists, before its first prompt:
  // `agent/created` runs before the agent's loop starts, and a throw fails the
  // creation, so a reviewer that could not be contained never runs.
  // The event can fire again for an agent that already has its fencing (a restart of the same agent object): applying
  // it twice would register `review_exec` twice and fail that agent. A new agent object under the same id is a new
  // scope that has none of it, so that one is fenced afresh.
  const fenced = new WeakSet()
  ctx.on('agent/created', async ({ agent }) => {
    if (fenced.has(agent)) return
    const setup = pending.get(agent.id)
    if (setup === undefined) {
      // A reviewer whose review has ended stays in the author's subagent list, and the runtime can bring it back (a message to
      // it, a resumed session). That agent has no setup any more, and without one it would run with the host's default tools.
      // It is recognised by its id, which survives in the session, and given nothing to work with.
      if (isReviewerId(agent.id)) {
        closeEnded({ ctx, agent, deps: { setSandboxMode } })
        fenced.add(agent)
      }
      return
    }
    applyContainment({ ctx, agent, setup, config, deps: { defineTool, setSandboxMode, createUserMessage } })
    fenced.add(agent)
  })

  // A closed session cannot receive a report, so its review stops (and its workspace goes) with it.
  ctx.on('agent/disposed', async ({ agent }) => {
    const run = runs.get(agent.id)
    if (run === undefined || run.agent !== agent) return
    await stopRun(run, 'the session was closed').catch(() => undefined)
    await cleanupRun(run).catch(() => undefined)
  })

  const dispose = async () => {
    lifecycle.abort(new Error('the review plugin was disposed'))
    for (const run of [...runs.values()]) {
      const toldAlready = run.stopped // stopped by the user, or its session closed
      await stopRun(run, 'plugin disposed').catch(() => undefined)
      if (!toldAlready) await notifyCancelled(run)
      await cleanupRun(run).catch(() => undefined)
    }
    pending.clear()
  }

  // -- helpers ---------------------------------------------------------------

  const cwdOf = (agent) => ctx.get('workingDirectory')?.get(agent.session) ?? agent.session.header.cwd ?? process.cwd()

  /**
   * The language to answer in. What the user typed after /review decides, then what they have been writing to the author, then
   * what the author has been saying (a compacted session keeps no user messages at all, but its author's replies are still
   * there), then the language of this machine. A text too short or too mixed to tell is skipped.
   */
  function languageOf(agent, rawInput) {
    const samples = [rawInput]
    try {
      const { rounds } = analyze(agent.session.deriveMessages())
      samples.push(...rounds.filter((round) => round.kind === 'request').slice(-3).reverse().map((round) => round.request))
      samples.push(...rounds.flatMap((round) => round.steps.filter((step) => step.type === 'say').map((step) => step.text)).slice(-3).reverse())
    } catch { /* the history could not be read: the rest still decides */ }
    for (const sample of samples) {
      const verdict = chineseOrNot(sample)
      if (verdict !== undefined) return verdict
    }
    return systemIsChinese()
  }

  const cleanupRun = async (run) => {
    const { reviewer } = run
    if (reviewer !== undefined) {
      reviewer.setup?.watch?.stop()
      if (reviewer.childId !== undefined) pending.delete(reviewer.childId)
      await within(reviewer.activation?.dispose(), DISPOSE_GRACE_MS)
      await Promise.allSettled([reviewer.workspace && removeWorkspace(reviewer.workspace.scratch)])
    }
    if (runs.get(run.agent.id) === run) runs.delete(run.agent.id)
  }

  async function stopRun(run, reason) {
    run.stopped = true
    run.reviewer?.setup?.watch?.stop()
    run.controller.abort(new ReviewError(reason))
    await within(run.reviewer?.activation?.dispose(), DISPOSE_GRACE_MS)
  }

  /**
   * The reviewer has shown no sign of life for as long as it may (watchdog.js). The review ends here, as a failure the author
   * is told about: the reviewer is interrupted, `settle` waits briefly for what it had to say, and the report goes out.
   * It is not a stop: a stop is the user's, and says nothing to the author.
   */
  function onStall(run, info) {
    if (run.stopped || run.stall !== undefined) return
    run.stall = info
    const { reviewer } = run
    logger.warn(`review: ${reviewer?.name ?? 'the reviewer'} showed no sign of life for ${formatDuration(info.quietMs)}; interrupting it`)
    try {
      ctx.subagents.interrupt(reviewer.childId, { kind: 'ancestor', agent: run.agent })
    } catch (error) {
      logger.warn(`review: could not interrupt the quiet reviewer, so it is left to be torn down: ${errorText(error)}`)
    }
    run.quiet.resolve()
  }

  /** What the author and the user are told about a reviewer that went quiet. */
  function stallReason(run, say) {
    const { quietMs, doing } = run.stall
    const label = String(doing.label ?? '').replace(/`/g, "'")
    const what = doing.kind === 'command' ? say(`it was running the command \`${label}\``, `它在运行命令 \`${label}\``)
      : doing.kind === 'tool' ? say(`it was running ${label}`, `它在运行 ${label}`)
        : say('it was waiting for its model', '它在等模型回复')
    return say(
      `the reviewer showed no sign of life for ${formatDuration(quietMs)} (${what}), so it was stopped`,
      `审查员已经 ${formatDuration(quietMs)} 没有任何动静（${what}），所以被停止了`,
    )
  }

  async function deliver(run, payload, { force = false } = {}) {
    // The user may have been told nothing more would come (a stop), or the session is gone: check in the same
    // synchronous stretch as the followup, so there is no await between the check and the delivery.
    if (!force && (run.stopped || lifecycle.signal.aborted)) return
    const message = createUserMessage({ content: [{ type: 'text', text: payload.text }], source: payload.source })
    run.delivered = true
    try {
      await Promise.resolve(run.agent.followup(message))
    } catch (error) {
      logger.warn(`review: could not deliver the report to the author: ${errorText(error)}`)
    }
    finished.set(run.agent.id, { at: now(), summary: payload.summary })
  }

  /**
   * The plugin is being reloaded or shut down while a review is running: the author was told a report would come, and
   * nothing will. Say so, best effort and without holding the shutdown up. (A review the user stopped, or one whose
   * session closed, needs no notice: the user knows, or nobody is left to tell.)
   */
  async function notifyCancelled(run) {
    if (run.delivered) return
    const say = t(run.zh)
    const payload = composeDelivery({
      record: undefined,
      records: [{ ok: false, error: say('the review plugin was reloaded or shut down before the review finished', '审查插件在审查结束前被重载或关闭了') }],
      meta: { model: run.model, scope: say('cancelled', '已取消'), containment: run.containment ?? 'guard', enforcement: run.enforcement, gaps: run.gaps, durationMs: now() - run.createdAt, warnings: [], zh: run.zh },
    })
    await Promise.race([deliver(run, payload, { force: true }), new Promise((resolve) => setTimeout(resolve, 1500).unref?.())]).catch(() => undefined)
  }

  /** The reviewer uses the author's model unless the configuration names another one, and the author's effort unless it names one. */
  function modelPlan(agent) {
    const parent = parentRoute(agent)
    const configured = String(plain(config.model) ?? '').trim()
    if (configured !== '' && parseModel(configured) === undefined) {
      logger.warn(`review: the configured reviewer model "${configured}" is neither provider/model nor a model name, so it is ignored`)
    }
    const requested = { ...parseModel(configured) }
    const effort = String(plain(config.reasoningEffort) ?? '').trim()
    if (effort !== '') requested.reasoningEffort = effort
    const routeChanged = (requested.provider ?? parent.provider) !== parent.provider || (requested.model ?? parent.model) !== parent.model
    const effective = { ...parent, ...requested }
    // Another model has its own scale of efforts, so the author's does not carry over to it; one that was asked for does.
    if (routeChanged && requested.reasoningEffort === undefined) delete effective.reasoningEffort
    return { requested: Object.keys(requested).length > 0 ? requested : undefined, effective }
  }

  // -- preparing and starting ------------------------------------------------

  async function prepare(run) {
    const { agent } = run
    const say = t(run.zh)
    const signal = run.controller.signal
    run.phase = 'preparing'

    const cwd = cwdOf(agent)
    const dossier = await buildDossier({
      messages: agent.session.deriveMessages(),
      turns: turnsFrom(config.maxTurns),
      cwd,
      budget: REVIEW_BUDGET,
      signal,
    })
    if (!dossier.ok) throw new ReviewError('nothing-to-review')
    signal.throwIfAborted()
    run.dossier = dossier
    run.root = dossier.root
    run.before = dossier.git?.available ? dossier.git.fingerprint : undefined

    const plan = modelPlan(agent)
    run.model = routeLabel(plan.effective)
    if (plan.requested !== undefined) {
      const llm = ctx.get('llm')
      if (llm?.resolveCallConfig !== undefined) {
        try {
          await llm.resolveCallConfig({ ...plan.effective }, signal)
        } catch (error) {
          if (signal.aborted) throw error
          throw new ReviewError(say(`the reviewer model ${routeLabel(plan.effective)} is not usable: ${errorText(error)}`, `审查用的模型 ${routeLabel(plan.effective)} 用不了：${errorText(error)}`))
        }
      }
    }

    // The reviewer's workspace, with a copy of the work tree in it.
    signal.throwIfAborted()
    const reviewer = { workspace: await makeWorkspace(), childId: undefined, activation: undefined, copy: undefined, setup: undefined, name: undefined }
    run.reviewer = reviewer
    signal.throwIfAborted()
    const git = dossier.git
    if (git?.available) {
      reviewer.copy = await snapshot(git.root, reviewer.workspace.work, { signal })
    } else {
      reviewer.copy = { ok: false, reason: 'the project is not a git repository, so there is no list of files to copy' }
    }

    // Prove the containment before trusting it.
    const projectDir = git?.available ? git.root : cwd
    const probed = await probe({
      shell: ctx.shell,
      policy: () => ({ mode: 'workspace-write', workspaceRoot: reviewer.workspace.scratch }),
      workspace: reviewer.workspace,
      projectDir,
      signal,
      fs: fsApi,
    })
    if (probed.ok) {
      const gaps = probed.gaps ?? []
      if (config.requireSandbox && !isFullEnforcement(probed.enforcement)) {
        const why = gaps.join('; ') || say('it reports partial enforcement', '它自己报告只部分生效')
        throw new ReviewError(say(
          `this review needs an operating-system sandbox that confines every file write, and the one here falls short: ${why}`,
          `已设置必须使用能限制所有写文件操作的系统沙箱，而这里的沙箱做不到：${why}`,
        ))
      }
      run.containment = 'sandbox'
      run.enforcement = probed.enforcement
      run.gaps = gaps
      if (!isFullEnforcement(probed.enforcement)) logger.info(`review: the sandbox enforces only in part (${gaps.join('; ')}); the reviewer also runs behind the command filter`)
    } else {
      if (config.requireSandbox) {
        throw new ReviewError(say(
          `this review needs an operating-system sandbox and none is usable here: ${probed.reason}`,
          `已设置必须使用系统沙箱，而这里没有可用的：${probed.reason}`,
        ))
      }
      run.containment = 'guard'
      run.containmentWhy = probed.reason
      logger.info(`review: no usable sandbox (${probed.reason}); the reviewer runs behind the command filter`)
    }

    const steps = stepsFrom(plain(config.maxSteps))
    reviewer.setup = {
      steps,
      stallMs: stallMsFrom(plain(config.stallMinutes)),
      onStall: (info) => onStall(run, info),
      clock,
      zh: run.zh,
      budget: undefined, // made with the reviewer, by applyContainment
      workspace: reviewer.workspace,
      containment: run.containment,
      enforcement: run.enforcement,
      gaps: run.gaps,
      copy: reviewer.copy,
      root: run.root,
      projectDir,
      git: Boolean(git?.available),
      section: reviewerSection({
        paths: { root: projectDir, work: reviewer.workspace.work, scratch: reviewer.workspace.scratch },
        contained: { containment: run.containment, enforcement: run.enforcement },
        copy: reviewer.copy,
        git: Boolean(git?.available),
        zh: run.zh,
        steps,
        extraInstructions: config.extraInstructions,
      }),
    }
    run.plan = plan
  }

  /**
   * Names are unique per author for good: the runtime writes every child's name into the author's catalog and never takes
   * one out, so the name of an earlier review (finished, stopped or failed, and across a session resume) is not free
   * again. Count up past the taken ones; a session that has used up a hundred gets a name no earlier review can have.
   */
  async function startNamed(spec, base) {
    for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt += 1) {
      const name = attempt === 1 ? base : `${base}-${attempt}`.slice(0, 32)
      try {
        return { activation: await ctx.subagents.startActivation({ ...spec, name }), name }
      } catch (error) {
        if (error?.code !== 'DUPLICATE_AGENT_NAME') throw error
      }
    }
    const name = `${base}-${randomUUID().slice(0, 8)}`.slice(0, 32)
    return { activation: await ctx.subagents.startActivation({ ...spec, name }), name }
  }

  async function start(run) {
    const { agent, reviewer } = run
    const signal = run.controller.signal
    signal.throwIfAborted()
    const childId = newReviewerId()
    reviewer.childId = childId
    pending.set(childId, reviewer.setup)
    reviewer.startedAt = now()
    const started = await startNamed({
      provider: 'spawn',
      label: t(run.zh)('Review', '审查'),
      prompt: [{ type: 'text', text: taskPrompt({ dossier: run.dossier.text, focus: run.args.focus }) }],
      parent: agent,
      signal,
      delivery: 'caller',
      childId,
      cwd: reviewer.workspace.work,
      ...run.plan.requested === undefined ? {} : { agentOptions: { ...run.plan.requested } },
      outputSchema: REVIEW_SCHEMA,
    }, 'review')
    reviewer.activation = started.activation
    reviewer.name = started.name
    run.phase = 'running'
    run.startedAt = now()
  }

  // -- waiting and delivering --------------------------------------------------

  /** The reviewer's outcome as a record: its report, or why there is none. */
  async function settle(run) {
    const { reviewer } = run
    const say = t(run.zh)
    const signal = run.controller.signal
    // A stopped review must not wait for a result that may never be settled.
    const stopped = new Promise((resolve) => {
      if (signal.aborted) resolve(STOPPED)
      else signal.addEventListener('abort', () => resolve(STOPPED), { once: true })
    })
    // A reviewer that went quiet was interrupted (onStall): it gets a few seconds to settle with whatever it had, and no
    // more, since one stuck in a request that cannot be abandoned would never answer even that.
    const quiet = run.quiet.promise.then(() => new Promise((resolve) => { setTimeout(resolve, stallGraceMs, STALLED).unref?.() }))
    try {
      const result = await Promise.race([reviewer.activation.result, stopped, quiet])
      if (result === STOPPED) return toRecord({ error: say('the review was stopped', '审查已被停止') })
      // The reason is the silence, whatever the reviewer's own result says about the interruption; what it said last is kept.
      if (run.stall !== undefined) return result === STALLED ? { ok: false, error: stallReason(run, say) } : toRecord({ result, reason: stallReason(run, say) })
      // A reviewer that was told, more than once, that its steps were running out and still handed nothing in is stopped by
      // the budget. What it said last is kept either way: as a partial report when it reads like one, else in the failure.
      const budget = reviewer.setup?.budget
      const reason = budget?.halted() ? say(`the reviewer used all ${budget.limit} steps without handing in a report`, `审查员用完了 ${budget.limit} 步，仍没有交出报告`) : undefined
      return toRecord({ result, reason, halted: budget?.halted() === true })
    } catch (error) {
      return run.stall !== undefined ? { ok: false, error: stallReason(run, say) } : toRecord({ error: errorText(error) })
    } finally {
      reviewer.setup?.watch?.stop() // it has settled: nothing more can go quiet
    }
  }

  /** What the review covered, in a few words, for the report's header. */
  function scopeText(run) {
    const say = t(run.zh)
    const { rounds, edits, files, commands, compacted } = run.dossier.stats
    if (rounds === 0) {
      return [say('the work tree as it stands', '工作区的现状'), compacted ? say('session was compacted', '会话曾被压缩') : undefined].filter(Boolean).join(' · ')
    }
    const work = edits === 0 && commands === 0
      ? say('no edits or commands', '没有编辑和命令')
      : say(`${plural(edits, 'edit')} in ${plural(files, 'file')} · ${plural(commands, 'command')}`, `${edits} 次编辑（${files} 个文件）· ${commands} 条命令`)
    return [say(plural(rounds, 'round'), `${rounds} 个回合`), work, compacted ? say('session was compacted', '会话曾被压缩') : undefined].filter(Boolean).join(' · ')
  }

  async function finish(run) {
    try {
      run.phase = 'waiting'
      const say = t(run.zh)
      const records = [await settle(run)]
      if (run.stopped || lifecycle.signal.aborted) return
      run.phase = 'delivering'
      const warnings = []
      if (run.before !== undefined) {
        const after = await fingerprint(run.root).catch(() => undefined)
        if (run.stopped || lifecycle.signal.aborted) return // a stop, a closed session or a disposed plugin landed while git was read
        if (after !== undefined && after !== run.before) {
          warnings.push(run.containment === 'sandbox' && isFullEnforcement(run.enforcement)
            ? say(
              'The work tree changed while the review ran (you or the user kept working), so findings may describe an earlier state.',
              '审查期间工作区又有改动（你或用户在继续工作），所以这些发现描述的可能是更早的状态。',
            )
            : say(
              'The work tree changed while the review ran. Nothing here fully enforced that the reviewer stayed read-only, so run `git status` and check that the change is yours before trusting this.',
              '审查期间工作区有改动。这里没有任何机制完全保证审查员只读，请先运行 `git status` 确认这些改动是你们自己的，再采信这份报告。',
            ))
        }
      }
      if (run.containment === 'sandbox' && !isFullEnforcement(run.enforcement)) {
        const gaps = (run.gaps ?? []).join('; ') || say('partial enforcement', '部分生效')
        warnings.push(say(
          `The operating-system sandbox enforced file writes only in part here (${gaps}), so the reviewer was held back by it together with a command filter.`,
          `这里的系统沙箱只部分限制了写文件（${gaps}），所以审查员同时受到命令过滤的约束。`,
        ))
      }
      if (run.containment === 'guard') {
        warnings.push(say(
          `No usable operating-system sandbox, so the reviewer was held back by a command filter only (${run.containmentWhy}).`,
          `没有可用的系统沙箱，审查员只受命令过滤的约束（${run.containmentWhy}）。`,
        ))
      }
      const payload = composeDelivery({
        record: mergeRecords(records),
        records,
        meta: {
          model: run.model,
          scope: scopeText(run),
          containment: run.containment,
          enforcement: run.enforcement,
          gaps: run.gaps,
          durationMs: now() - run.startedAt,
          warnings,
          zh: run.zh,
        },
      })
      await deliver(run, payload)
    } catch (error) {
      logger.warn(`review: delivery failed: ${errorText(error)}`)
    } finally {
      await cleanupRun(run)
    }
  }

  /** The review could not get going after the command returned (it was queued). */
  async function failLate(run, error) {
    if (run.stopped || lifecycle.signal.aborted) return
    const say = t(run.zh)
    const reason = error instanceof ReviewError ? explain(error, run.zh) : errorText(error)
    const payload = composeDelivery({
      record: undefined,
      records: [{ ok: false, error: reason }],
      meta: { model: run.model, scope: say('not started', '未开始'), containment: run.containment ?? 'guard', durationMs: now() - run.createdAt, warnings: [], zh: run.zh },
    })
    await deliver(run, payload)
  }

  function explain(error, zh) {
    if (error.message === 'nothing-to-review') {
      return t(zh)(
        'Nothing to review yet: no conversation so far, and no uncommitted changes in the work tree.',
        '还没有可审查的内容：没有对话记录，工作区里也没有未提交的改动。',
      )
    }
    return error.message
  }

  // -- the command -------------------------------------------------------------

  async function handle(invocation) {
    const { agent, rawInput } = invocation
    const zh = languageOf(agent, rawInput)
    const say = t(zh)
    try {
      const args = parseArgs(rawInput)
      if (args.action === 'help') return { kind: 'success', text: `${usage(zh)}\n\n${describe(agent, say)}` }
      if (args.action === 'stop') {
        const run = runs.get(agent.id)
        if (run === undefined) return { kind: 'success', text: say('No review is running.', '当前没有正在进行的审查。') }
        await stopRun(run, 'stopped by the user')
        await cleanupRun(run)
        return { kind: 'success', text: say('Review stopped. Nothing will be delivered.', '审查已停止，不会再有报告。') }
      }
      return await startReview(invocation, args, zh, say)
    } catch (error) {
      logger.warn(`review: command failed: ${errorText(error)}`)
      return { kind: 'error', text: say(`The review could not start: ${errorText(error)}`, `无法启动审查：${errorText(error)}`) }
    }
  }

  function describe(agent, say) {
    const run = runs.get(agent.id)
    const last = finished.get(agent.id)
    const lines = []
    if (run !== undefined) {
      const phase = {
        queued: say('waiting for the current turn to end', '等待当前回合结束'),
        preparing: say('preparing the evidence', '正在准备证据'),
        running: say('the reviewer is working', '审查员正在工作'),
        waiting: say('the reviewer is working', '审查员正在工作'),
        delivering: say('delivering the report', '正在送回报告'),
      }[run.phase] ?? run.phase
      const budget = run.reviewer?.setup?.budget
      const watch = run.reviewer?.setup?.watch
      const steps = budget !== undefined && budget.used() > 0 ? say(` · step ${Math.min(budget.used(), budget.limit)} of ${budget.limit}`, ` · 第 ${Math.min(budget.used(), budget.limit)}/${budget.limit} 步`) : ''
      // How long it has shown nothing, once that is long enough to matter, and when it will be stopped for it.
      const quiet = watch !== undefined && watch.quietMs() >= QUIET_SHOWN_MS
        ? say(` · quiet for ${formatDuration(watch.quietMs())}, stopped at ${formatDuration(watch.limitMs())}`, ` · 已无动静 ${formatDuration(watch.quietMs())}，到 ${formatDuration(watch.limitMs())} 会被停止`)
        : ''
      const progress = steps + quiet
      lines.push(say(`A review is running (${formatDuration(now() - run.createdAt)}${progress}): ${phase}.`, `审查进行中（已 ${formatDuration(now() - run.createdAt)}${progress}）：${phase}。`))
    } else {
      lines.push(say('No review is running.', '当前没有正在进行的审查。'))
    }
    if (last !== undefined) lines.push(say(`Last review (${formatDuration(now() - last.at)} ago): ${last.summary}`, `上一次审查（${formatDuration(now() - last.at)}前）：${last.summary}`))
    return lines.join('\n')
  }

  async function startReview(invocation, args, zh, say) {
    const { agent } = invocation
    if (agent.session.header.origin === 'subagent') {
      return { kind: 'error', text: say('A subagent cannot start a review.', '子代理不能发起审查。') }
    }
    if (typeof agent.session.deriveMessages !== 'function') {
      return { kind: 'error', text: say('This version of DSH cannot read the session history, so /review is unavailable.', '当前 DSH 版本无法读取会话历史，/review 不可用。') }
    }
    const existing = runs.get(agent.id)
    if (existing !== undefined) {
      return { kind: 'error', text: say(`A review is already running (${formatDuration(now() - existing.createdAt)}). /review stop cancels it.`, `已有审查在进行（${formatDuration(now() - existing.createdAt)}）。/review stop 可取消。`) }
    }

    const run = {
      agent, args, zh,
      controller: new AbortController(),
      createdAt: now(),
      phase: 'preparing',
      reviewer: undefined,
      stopped: false,
      stall: undefined, // set when the reviewer went quiet (onStall)
      quiet: Promise.withResolvers(),
    }
    runs.set(agent.id, run)

    const queued = agent.status !== 'idle'
    if (queued) {
      run.phase = 'queued'
      void queueStart(run)
      return { kind: 'success', text: say('The current turn is still running. The review starts when it ends (/review stop cancels).', '当前回合还在进行，结束后会自动开始审查（/review stop 可取消）。') }
    }

    // Idle: prepare while the command is pending, so a failure is the command's own error.
    const forward = () => run.controller.abort(invocation.signal.reason)
    invocation.signal.addEventListener('abort', forward, { once: true })
    try {
      await prepare(run)
      await start(run)
    } catch (error) {
      await cleanupRun(run)
      if (run.stopped) return { kind: 'success', text: say('Review stopped.', '审查已停止。') }
      if (isAbort(error) || invocation.signal.aborted) return { kind: 'error', text: say('The review was cancelled before it started.', '审查在开始前被取消。') }
      const reason = explain(error instanceof ReviewError ? error : new ReviewError(errorText(error)), zh)
      return { kind: 'error', text: say(`The review could not start: ${reason}`, `无法启动审查：${reason}`) }
    } finally {
      invocation.signal.removeEventListener('abort', forward)
    }
    void finish(run)
    return { kind: 'success', text: startedText(run, say) }
  }

  async function queueStart(run) {
    try {
      await Promise.race([
        run.agent.whenIdle(),
        new Promise((_, reject) => run.controller.signal.addEventListener('abort', () => reject(run.controller.signal.reason), { once: true })),
      ])
      await sleep(0)
      await prepare(run)
      await start(run)
      void finish(run)
    } catch (error) {
      await cleanupRun(run)
      if (!isAbort(error) && !run.stopped) await failLate(run, error)
    }
  }

  /**
   * The command's row in the conversation. A row of several lines is collapsed to one and opens on a click, and the collapsed
   * line is all the lines run together and cut off: so the first line says what matters (it runs in the background, the
   * report comes back here, how to stop it) and fits on its own, and what was looked at comes after it.
   */
  function startedText(run, say) {
    const scope = scopeText(run)
    const lines = [
      say('Review running in the background · the report comes back here · /review stop cancels', '审查在后台进行 · 报告会回到这里 · /review stop 取消'),
      say(`Scope: ${scope}`, `范围：${scope}`),
    ]
    // A sandbox that holds is the normal case and goes unsaid; one that does not is said, here and again in the report.
    if (run.containment !== 'sandbox') lines.push(say('Sandbox: none usable, command filter only', '沙箱：没有可用的系统沙箱，仅命令过滤'))
    else if (!isFullEnforcement(run.enforcement)) lines.push(say('Sandbox: enforces only in part, command filter beside it', '沙箱：仅部分生效，另有命令过滤'))
    if (run.args.focus !== '') lines.push(say(`Focus: ${oneLine(run.args.focus, 200)}`, `重点：${oneLine(run.args.focus, 200)}`))
    return lines.join('\n')
  }

  // Leftovers of a crashed run are swept once, at start-up.
  void sweepStaleWorkspaces().catch(() => undefined)

  return { handle, dispose, runs, pending }
}
