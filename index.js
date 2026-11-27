// Review: an independent reviewer for the work your agent just did.
//
// `/review [what to look at]` starts a fresh subagent that is handed ground truth
// (what you asked, what the agent claimed, what it really ran, the git diff), lets
// it run the project's tests on a private copy of the work tree, and keeps it
// unable to change the project. It works in the background, so the conversation
// stays free, and its report comes back to the agent, which checks each finding
// and tells you. See docs/DETAIL.md.

import { access, rm } from 'node:fs/promises'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { DEFAULT_STEPS, MAX_STEPS, MIN_STEPS } from './host/budget.js'
import { createReviews } from './host/review.js'
import { DEFAULT_STALL_MINUTES, MAX_STALL_MINUTES } from './host/watchdog.js'

export const inject = ['commands', 'subagents', 'tools', 'systemPrompt', 'shell']

export const Config = z.object({
  // The first four are read when a review starts, so they are `volatile`: changing them (on this plugin's settings page)
  // takes effect at once and does not restart the plugin, which would cancel a review that is running.
  model: z.string().default('').volatile()
    .description('Model for the reviewer as provider/model (for example anthropic/claude-sonnet-5). Empty uses the model the agent is on.'),
  reasoningEffort: z.string().default('').volatile()
    .description('Reasoning effort for the reviewer, as its model names it (for example low or high). Empty keeps the model\'s own default, or the agent\'s effort when the reviewer uses the agent\'s model.'),
  maxSteps: z.number().min(MIN_STEPS).max(MAX_STEPS).default(DEFAULT_STEPS).volatile()
    .description('How many steps (model requests) the reviewer may take. This is a safety net against a reviewer that never finishes, not a way to shorten reviews, so the default is generous. At three quarters it is asked to wrap up, and once they are used up it can only hand in its report. There is no time limit.'),
  stallMinutes: z.number().min(0).max(MAX_STALL_MINUTES).default(DEFAULT_STALL_MINUTES).volatile()
    .description('How many minutes the reviewer may show no sign of life (nothing from its model, no step or tool call starting or finishing) before it is stopped and the review is reported as failed. While a command runs it is given up to ten minutes more. The host gives up on a model request that streams nothing for five minutes and by default tries again, up to five times, so a dead connection could hold a review for half an hour; this stops it sooner. 0 turns it off. How long a review takes in all is not limited.'),
  maxTurns: z.number().min(1).max(10).default(2)
    .description('How many recent rounds (a request and the work that answered it) a review looks at.'),
  requireSandbox: z.boolean().default(false)
    .description('Refuse to review unless an operating-system sandbox that confines every file write can be verified, instead of falling back to the command filter. A sandbox that enforces only in part (a shared temp directory, permissions it does not govern, or its own report of partial enforcement) counts as unavailable.'),
  extraTools: z.array(z.string()).default([])
    .description('Additional tools the reviewer may use, by name (for example web_fetch). The reviewer always gets read, glob, grep and its own shell; nothing else unless listed here. Tools that write files, run commands or start, message or schedule agents (bash, write, edit, subagent, send_message, workflow, team and schedule tools) are never given to a reviewer, even when listed: an agent it started would not be held by its restrictions.'),
  extraInstructions: z.string().role('textarea').default('')
    .description('Extra review guidance appended to the reviewer\'s instructions, such as house rules or areas to always check.'),
}).i18n({
  zh: {
    model: '审查员用的模型，格式 provider/model（例如 anthropic/claude-sonnet-5）。留空则用助手当前的模型。',
    reasoningEffort: '审查员的推理强度，用它所用模型自己的叫法（例如 low、high）。留空则用该模型的默认值；审查员沿用助手的模型时，则沿用助手的强度。',
    maxSteps: '审查员最多可以走多少步（一步 = 一次模型请求）。这只是防止审查员停不下来的保险，不是为了缩短审查，所以默认值给得很宽。走到四分之三时会被要求收尾，用完后只能提交报告。没有时间限制。',
    stallMinutes: '审查员连续多少分钟毫无动静（模型没有任何输出，也没有步骤或工具调用开始或结束）就停止它，并按失败报告。有命令在运行时，最多再多给十分钟。宿主会放弃静默五分钟的模型请求，并默认再试最多五次，所以连接彻底断掉时，一次审查可能被拖上半小时；这一项让它更早停下。0 表示关闭。审查整体花多长时间不受限制。',
    maxTurns: '一次审查回看最近几个回合（一个回合 = 一条用户请求加上为它做的工作）。',
    requireSandbox: '必须能验证有一个限制所有写文件操作的系统沙箱才审查，否则拒绝，而不是退回到命令过滤。只部分生效的沙箱（共享临时目录、管不到的权限，或它自己报告部分生效）算作不可用。',
    extraTools: '审查员可额外使用的工具名（例如 web_fetch）。审查员始终有 read、glob、grep 和自己的 shell，其余的默认没有。会写文件、执行命令、或启动/联系/调度其他智能体的工具（bash、write、edit、subagent、send_message、workflow、团队与定时任务工具）即使列在这里也永远不会给审查员：它启动的智能体不会受到它这套限制。',
    extraInstructions: '附加给审查员的审查要求，例如团队规范或每次都要查的方面。',
  },
})

/**
 * What the menu shows for the command. The host takes these as plain strings (only its own built-in commands are translated),
 * so they are written for the people who use it most and keep an English word beside it: `/review help` answers in the
 * language of the conversation.
 */
export const COMMAND_DESCRIPTION = '让独立审查员检查最近的工作 · Independent review'
/** The command's name. The Web menu's row for it (client.js) is found by this name too, and a test compares the two. */
export const COMMAND_NAME = 'review'
export const COMMAND_HINT = '[重点 focus]  ·  stop 取消'

const fsApi = {
  exists: (path) => access(path).then(() => true, () => false),
  remove: (path) => rm(path, { force: true }),
}

export function apply(ctx, config) {
  const reviews = createReviews({
    ctx,
    config,
    deps: { createUserMessage, defineTool, setSandboxMode, fsApi },
  })
  ctx.effect(() => () => reviews.dispose())
  ctx.effect(() => ctx.commands.register({
    name: COMMAND_NAME,
    description: COMMAND_DESCRIPTION,
    input: { hint: COMMAND_HINT },
    handler: (invocation) => reviews.handle(invocation),
  }))
}
