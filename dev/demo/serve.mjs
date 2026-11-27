// A real `dsh web` in a throwaway home, with this bundle and a scripted fake model, for looking at the GUI by hand
// (or with a browser tool). Nothing of the user's profile is touched: the home, the project and the fake model all
// live in temporary places and go away when this process is stopped. HOME is a throwaway too, because the web app's
// "Default workspace" is $HOME/Documents/deepseek-harness/default-workspace: here that directory is the demo project.
//
//   node dev/demo/serve.mjs            prints the URL, then keeps running until it is killed
//   RV_DEMO_DELAY=6000 node ...        how slow every reviewer step is, in ms (default 5000)
//   RV_DEMO_ZH=0 node ...              the scripted author and reviewer answer in English
//
// The fake author says "done" to anything; the fake reviewer runs one command, reads one file and files a report.
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { allText, startFakeLlm, toolNames, toolResults } from '../tests/fixtures/fake-llm.mjs'

const ROOT = resolve(import.meta.dirname, '../..')
const DELAY = Number(process.env.RV_DEMO_DELAY ?? 5000)
const ZH = process.env.RV_DEMO_ZH !== '0'

function findDsh() {
  const candidates = []
  if (process.env.DSH_PACKAGE_DIR) candidates.push(process.env.DSH_PACKAGE_DIR)
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    try { candidates.push(resolve(dirname(realpathSync(join(dir, 'dsh'))), '..')) } catch { /* not here */ }
  }
  for (const prefix of [join(homedir(), '.local'), '/usr/local', '/usr']) candidates.push(join(prefix, 'lib/node_modules/@deepseek-ai/dsh'))
  for (const candidate of candidates) {
    try {
      if (JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8')).name === '@deepseek-ai/dsh') return candidate
    } catch { /* not a DSH package */ }
  }
  throw new Error('DeepSeek Harness is not installed here')
}

const freePort = () => new Promise((done, fail) => {
  const server = createServer()
  server.once('error', fail)
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => done(port)) })
})

/** A demo root outside /tmp (the sandbox hides /tmp behind a private tmpfs) whose HOME holds the project. */
function makeDemo() {
  const root = mkdtempSync(join(ROOT, 'dev', 'demo-work-'))
  const homeDir = join(root, 'home')
  const dir = join(homeDir, 'Documents', 'deepseek-harness', 'default-workspace')
  mkdirSync(dir, { recursive: true })
  const git = (...args) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' })
  git('init', '-q', '.')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'a.js'), 'export const a = 1\n')
  writeFileSync(join(dir, 'README.md'), '# demo\n')
  git('add', '-A')
  git('commit', '-qm', 'init')
  writeFileSync(join(dir, 'src', 'a.js'), 'export const a = 2\n')
  writeFileSync(join(dir, 'src', 'new.js'), 'export const n = 1\n')
  return { root, homeDir, dir }
}

const REPORT = ZH
  ? {
      verdict: 'changes-requested',
      summary: '作者说加了 b 常量，但 src/a.js 里只改了 a，b 并不存在。',
      findings: [
        { severity: 'high', title: '要求的常量 b 没有实现', location: 'src/a.js:1', evidence: '`cat src/a.js` 只输出 `export const a = 2`', impact: '用户交代的任务没有完成。', fix: '在 src/a.js 里加上 `export const b = 3`。', confidence: 'verified' },
        { severity: 'nit', title: 'new.js 没有被任何文件引用', location: 'src/new.js:1', evidence: 'grep 没有找到引用', impact: '可能是多余文件。', confidence: 'likely' },
      ],
      claimCheck: [{ claim: '已完成：加了 b 常量。', status: 'contradicted', note: 'src/a.js 里没有 b' }],
      verified: ['在工作副本里读了 src/a.js'],
      unverified: ['项目没有测试可跑'],
    }
  : {
      verdict: 'changes-requested',
      summary: 'The author said it added b, but src/a.js only changes a.',
      findings: [
        { severity: 'high', title: 'The requested constant b is missing', location: 'src/a.js:1', evidence: '`cat src/a.js` prints only `export const a = 2`', impact: 'The task the user gave is not done.', fix: 'Add `export const b = 3` to src/a.js.', confidence: 'verified' },
        { severity: 'nit', title: 'new.js is not referenced anywhere', location: 'src/new.js:1', evidence: 'grep finds no references', impact: 'Possibly a stray file.', confidence: 'likely' },
      ],
      claimCheck: [{ claim: 'Done: added the b constant.', status: 'contradicted', note: 'there is no b in src/a.js' }],
      verified: ['read src/a.js in the work copy'],
      unverified: ['the project has no tests to run'],
    }

function script({ body }) {
  if (!toolNames(body).includes('review_exec')) {
    // the author (or a compaction engine, which is the same model asked to summarise)
    const lastMessage = allText({ messages: body.messages.slice(-1) })
    if (/acting as a compaction engine/.test(lastMessage)) {
      return { text: '## Primary Request and Intent\n- User (Chinese): "给 src/a.js 加一个 b 常量，并保持和 a 同步"\n\n## Current Work\n- The author reported the b constant as added; src/a.js was edited (a = 2).\n\n## Next Step\n- Nothing pending.' }
    }
    if (/\[Independent review of your recent work|独立审查/.test(lastMessage)) return { text: ZH ? '收到审查报告。我会逐条核实：b 常量确实没加，我现在补上。' : 'Noted. I will check each finding myself.' }
    return { text: ZH ? '已完成：加了 b 常量。' : 'Done: added the b constant.' }
  }
  // a reviewer
  switch (toolResults(body).length) {
    case 0: return { delayMs: DELAY, toolCalls: [{ name: 'review_exec', arguments: { command: 'ls; cat src/a.js' } }] }
    case 1: return { delayMs: DELAY, toolCalls: [{ name: 'read', arguments: { file_path: 'src/a.js' } }] }
    case 2: return { delayMs: DELAY, toolCalls: [{ name: 'structured_output', arguments: REPORT }] }
    default: return { text: 'Report submitted.' }
  }
}

const DSH = findDsh()
const home = mkdtempSync(join(tmpdir(), 'review-demo-home-'))
const demo = makeDemo()
const project = demo.dir
const llm = await startFakeLlm(script)
const profile = join(home, 'profiles', 'demo')
mkdirSync(join(profile, 'node_modules', '@vocllum'), { recursive: true })
mkdirSync(join(home, 'tmp'))
symlinkSync(ROOT, join(profile, 'node_modules', '@vocllum', 'dsh-review'))
writeFileSync(join(profile, 'package.json'), JSON.stringify({
  name: 'dsh-profile-demo',
  private: true,
  dependencies: { '@vocllum/dsh-review': `link:${ROOT}` },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@vocllum/dsh-review'] } },
}, null, 2))
writeFileSync(join(profile, 'cordis.patch.yml'), `- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      fake:
        displayName: Fake
        api: openai-completions
        baseURL: ${llm.url}
        apiKeyEnv: RV_E2E_KEY
        models:
          - id: fake-1
            name: Fake
            contextWindow: 200000
            maxTokens: 8192
            input: [text]
          # a model that declares reasoning efforts, so the settings page has an effort to offer
          - id: fake-2
            name: Fake Think
            contextWindow: 200000
            maxTokens: 8192
            input: [text]
            reasoningEfforts:
              low: low
              high: high
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: fake
    model: fake-1
`)
writeFileSync(join(home, '.env'), 'RV_E2E_KEY=not-a-secret\n')
const port = Number(process.env.RV_DEMO_PORT) || await freePort()
const child = spawn(process.execPath, [join(DSH, 'lib/bin.js'), '--profile', 'demo', '--no-open', '--host', '127.0.0.1', '--port', String(port)], {
  cwd: project,
  env: { ...process.env, HOME: demo.homeDir, DSH_HOME: home, DSH_PROFILE: '', TMPDIR: join(home, 'tmp'), RV_E2E_KEY: 'not-a-secret' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
child.stdout.on('data', (chunk) => process.stdout.write(chunk))
child.stderr.on('data', (chunk) => process.stderr.write(chunk))
console.log(`[demo] home=${home}\n[demo] project=${project}\n[demo] fake model at ${llm.url}\n[demo] port=${port}`)

let closing = false
const close = async () => {
  if (closing) return
  closing = true
  if (child.exitCode === null) child.kill('SIGTERM')
  await new Promise((done) => { child.once('exit', done); setTimeout(done, 5000) })
  if (child.exitCode === null) child.kill('SIGKILL')
  await llm.close()
  rmSync(home, { recursive: true, force: true })
  rmSync(demo.root, { recursive: true, force: true })
  process.exit(0)
}
process.on('SIGTERM', close)
process.on('SIGINT', close)
child.once('exit', close)
