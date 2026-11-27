// How much work one review may take, counted in steps and not in minutes, and only as a safety net.
//
// The limit is not there to make reviews short. A thorough review of a large change takes many steps (the one that taught
// this module took 72), so the default is generous: 256 (Hermes's per-subagent default is 250, raised there from 50).
// What the limit is for is the reviewer that never converges, which would otherwise keep spending
// requests until someone notices.
//
// A reviewer's time is a poor thing to cap. A model that thinks hard spends minutes on one request, and a clock that
// stops it at some minute throws away everything it found: the review that taught this one ran 25 minutes and 72
// steps, had read all of its evidence, and was killed before it wrote its report. What can run away is the work, a
// reviewer that keeps exploring instead of concluding, so the work is what is counted, and the reviewer is spoken to
// as it goes:
//   - its instructions say how many steps it has, so that it plans for them (prompt.js);
//   - at three quarters it is told to wrap up (a message that enters its next step);
//   - once the steps are used up it is told so again, and every call except the report is refused with the same words;
//   - a few steps later, if it still has not reported, its turn is ended and whatever it said last is kept.
// There is no clock. A long review that is making progress is left alone, and `/review stop` is always there.

export const DEFAULT_STEPS = 256
export const MIN_STEPS = 8
export const MAX_STEPS = 1000

/** Steps a reviewer gets after its budget is used up, to hand in the report with every other tool refused. */
export const GRACE_STEPS = 3

/** The configured budget: a number a user typed, so a fraction is rounded down and nonsense is the default. */
export function stepsFrom(setting) {
  const steps = Math.floor(Number(setting))
  return Number.isFinite(steps) && steps >= MIN_STEPS && steps <= MAX_STEPS ? steps : DEFAULT_STEPS
}

/**
 * One reviewer's budget.
 * @param {object} input
 * @param {number} input.limit steps the reviewer may work for
 * @param {(en: string, zh: string) => string} [input.say] picks the language of what the reviewer is told
 */
export function createBudget({ limit, say = (en) => en }) {
  const warnAt = Math.max(1, Math.floor(limit * 0.75))
  let used = 0
  let warned = false
  let told = false
  let halted = false
  return {
    limit,
    warnAt,
    /** Steps taken so far, counting the one that is about to run. */
    used: () => used,
    /** The steps are used up: from here only the report may be handed in. */
    spent: () => used > limit,
    /** The reviewer was stopped for not handing in a report. */
    halted: () => halted,
    /**
     * The reviewer is about to take one more step.
     * @returns {{ stop?: true, nudge?: string }} `stop`: end its turn; `nudge`: a message that enters this step
     */
    step() {
      used += 1
      if (used > limit + GRACE_STEPS) {
        halted = true
        return { stop: true }
      }
      if (used > limit) {
        if (told) return {}
        told = true
        return { nudge: this.refusal() }
      }
      if (!warned && used >= warnAt) {
        warned = true
        return {
          nudge: say(
            `You are at step ${used} of ${limit}. Stop opening new lines of enquiry: finish the check you are on, then call \`structured_output\` with your review. Whatever you did not get to goes under "unverified". After step ${limit}, every other tool is refused.`,
            `你已走到第 ${used} 步（共 ${limit} 步）。不要再展开新的调查：做完手头的检查，然后调用 \`structured_output\` 提交审查。没来得及查的内容写进 "unverified"。第 ${limit} 步之后，其余工具一律被拒绝。`,
          ),
        }
      }
      return {}
    },
    /** What the reviewer is told once the steps are used up, as a message and as the answer to a refused call. */
    refusal: () => say(
      `This review's ${limit} steps are used up, so every tool except \`structured_output\` is refused. Call \`structured_output\` now with your review, and put whatever you did not check under "unverified".`,
      `这次审查的 ${limit} 步已用完，除 \`structured_output\` 外的工具都会被拒绝。请现在就调用 \`structured_output\` 提交审查，没来得及查的内容写进 "unverified"。`,
    ),
  }
}
