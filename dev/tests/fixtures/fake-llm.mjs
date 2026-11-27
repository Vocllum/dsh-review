// A stand-in for a model provider: just enough of an OpenAI-compatible `chat/completions` endpoint (streaming and
// not) for the real DeepSeek Harness to run whole agent turns against it. What it answers is decided by a function the
// test passes in, so a "reviewer" can be scripted to run a command, read a file and then file a report, with no model,
// no network beyond loopback and no credentials.
import { createServer } from 'node:http'

/**
 * What an answer may ask for, beyond its `text` and `toolCalls`:
 *   - `delayMs`: stay silent that long before answering (the answer then arrives whole);
 *   - `hang`: never answer at all, and keep the connection open until the client gives up on it;
 *   - `trickle: { parts, everyMs }`: stream the text as these parts, a pause between each (the first one at once), then the tool calls.
 *
 * @param {(request: { body: any, index: number }) => { text?: string, toolCalls?: { name: string, arguments: object }[], delayMs?: number, hang?: boolean, trickle?: { parts: string[], everyMs: number } }} decide
 * @returns {Promise<{ url: string, requests: any[], log: { index: number, stream: boolean, startedAt: number, closedAt?: number, abandoned: boolean }[], open: () => number, close: () => Promise<void> }>}
 *   `log` has one entry per chat request, by the same index as `requests`: when it began, when its connection closed, and
 *   whether that was the client walking away (`abandoned`) rather than the answer being finished.
 */
export async function startFakeLlm(decide) {
  const requests = []
  const log = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', async () => {
      const path = (req.url ?? '').split('?')[0]
      if (req.method === 'GET' && path.endsWith('/models')) return json(res, 200, { object: 'list', data: [{ id: 'fake-1', object: 'model' }] })
      if (req.method !== 'POST' || !path.endsWith('/chat/completions')) return json(res, 404, { error: { message: `no route for ${req.method} ${path}` } })
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return json(res, 400, { error: { message: 'bad json' } }) }
      const index = requests.length
      requests.push(body)
      const entry = { index, stream: body.stream === true, startedAt: Date.now(), closedAt: undefined, abandoned: false }
      log[index] = entry
      res.once('close', () => { entry.closedAt = Date.now(); entry.abandoned = !res.writableFinished })
      let answer
      try { answer = decide({ body, index }) ?? {} } catch (error) { return json(res, 500, { error: { message: String(error?.stack ?? error) } }) }
      // An answer may ask to be slow (`delayMs`), so that a person can watch the agent that is waiting for it.
      if (answer.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, answer.delayMs))
      if (answer.hang === true) return // the connection stays open; the client's own timeout, or its giving up, ends it
      const trickle = answer.trickle
      const toolCalls = (answer.toolCalls ?? []).map((call, at) => ({ index: at, id: `call_${index}_${at}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } }))
      const text = answer.text ?? (trickle !== undefined ? trickle.parts.join('') : toolCalls.length === 0 ? 'ok' : '')
      const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
      const base = { id: `chatcmpl-fake-${index}`, object: 'chat.completion.chunk', created: 1, model: body.model ?? 'fake-1' }
      if (body.stream !== true) {
        return json(res, 200, {
          id: base.id, object: 'chat.completion', created: 1, model: base.model, usage,
          choices: [{ index: 0, finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop', message: { role: 'assistant', content: text, ...toolCalls.length > 0 ? { tool_calls: toolCalls } : {} } }],
        })
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const send = (payload) => res.write(`data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`)
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })
      if (trickle !== undefined) {
        // Gone when the client is: nothing is written, and no timer outlives the connection.
        const pause = (ms) => new Promise((resolve) => {
          const done = () => { clearTimeout(timer); res.off('close', done); resolve() }
          const timer = setTimeout(done, ms)
          res.once('close', done)
        })
        for (let at = 0; at < trickle.parts.length; at += 1) {
          if (at > 0) await pause(trickle.everyMs)
          if (entry.closedAt !== undefined) return
          send({ ...base, choices: [{ index: 0, delta: { content: trickle.parts[at] }, finish_reason: null }] })
        }
      } else if (text !== '') send({ ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })
      if (toolCalls.length > 0) send({ ...base, choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop' }] })
      send({ ...base, choices: [], usage })
      send('[DONE]')
      res.end()
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/v1`,
    port,
    requests,
    log,
    /** Requests whose connection is still open. */
    open: () => log.filter((one) => one.closedAt === undefined).length,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()) }),
  }
}

function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

/** The tools a request offers the model, by name. */
export const toolNames = (body) => (body.tools ?? []).map((tool) => tool.function?.name ?? tool.name)

/** The text of every message in a request, joined (system prompt included). */
export function allText(body) {
  const part = (content) => (typeof content === 'string' ? content : (content ?? []).map((block) => block.text ?? '').join('\n'))
  return (body.messages ?? []).map((message) => part(message.content)).join('\n')
}

/** Text of the tool results in a request, in order. */
export const toolResults = (body) => (body.messages ?? []).filter((message) => message.role === 'tool').map((message) => (typeof message.content === 'string' ? message.content : (message.content ?? []).map((block) => block.text ?? '').join('\n')))
