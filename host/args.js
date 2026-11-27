// What the user typed after `/review`.
//
//   /review                       review the recent work
//   /review check the migration   ...and look hard at that
//   /review stop                  cancel the review that is running
//   /review help                  what this command does (never starts a review)
//
// That is the whole surface: everything that is not a lone `stop` or `help` is what to look at, dashes included.

/** Words that, typed alone, cancel the running review. */
const STOP_WORDS = new Set(['stop', 'cancel', '停止', '取消', '终止'])
/** Words that, typed alone, explain the command instead of starting a review (so `/review status` costs nothing). */
const HELP_WORDS = new Set(['help', 'status', '帮助', '状态'])

/** A closing full stop, question mark or exclamation mark is someone typing a sentence, not part of the word. */
const SENTENCE_END = /[.!?。！？]+$/u

/** The longest focus passed on to the reviewer; a pasted log is not a focus. */
export const MAX_FOCUS = 1000

/**
 * @param {string} raw text following the command name
 * @returns {{ action: 'run' | 'stop' | 'help', focus: string }}
 */
export function parseArgs(raw) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim()
  const word = text.replace(SENTENCE_END, '').trim().toLowerCase()
  if (STOP_WORDS.has(word)) return { action: 'stop', focus: '' }
  // A lone question mark asks what this is.
  if (HELP_WORDS.has(word) || (word === '' && /[?？]/u.test(text))) return { action: 'help', focus: '' }
  return { action: 'run', focus: text.slice(0, MAX_FOCUS) }
}

/** The usage text, in the user's language. */
export function usage(zh) {
  return zh
    ? [
        '/review [重点]  让一个独立的审查员检查最近的工作，报告会自动回到这个会话。',
        '例如：/review 重点看有没有漏掉错误处理',
        '审查员在后台运行，可以继续聊天；进度见顶部的「子智能体」。/review stop 取消。',
      ].join('\n')
    : [
        '/review [focus]  Have an independent reviewer check the recent work; the report comes back into this session.',
        'For example: /review look hard at error handling',
        'The reviewer works in the background, so keep chatting; progress is under "subagents" at the top. /review stop cancels.',
      ].join('\n')
}
