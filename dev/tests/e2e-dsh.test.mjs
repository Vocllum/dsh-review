// This bundle against the real DeepSeek Harness: a real `dsh web` boots in a throwaway home with this bundle and a
// small driver bundle (fixtures/e2e-driver), which creates author agents with the real `standard` preset and runs the
// real `/review` command. Four things happen in that one server:
//   - probe: the reviewer the command creates is inspected from inside `agent/created`, before its first prompt: its
//     tools, its sandbox, its working directory. No model is configured, so it fails, which exercises the failure notice;
//   - full: the author's model route points at a scripted fake server (fixtures/fake-llm.mjs), so a whole review runs:
//     the reviewer's turns, its sandboxed commands, its structured report, the delivery into the author's session and
//     the author's answer to it;
//   - again: a second review in the same session, which has to find the first one's findings in the history;
//   - compacted: a real `/compact`, then `/review` in the session it left behind (a checkpoint, no user message).
//
// Every fake in review.test.mjs agrees with the author of these modules by construction, which is why this exists:
// the facts below were each learned from the real runtime (a scope key is the agent itself, `definitions()` with no
// argument is the global view, a child's header cwd stays the project, ...). Without a DSH installation, or without
// a free local port, these tests are skipped.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { allText, startFakeLlm, toolNames, toolResults } from './fixtures/fake-llm.mjs'

const ROOT = resolve(import.meta.dirname, '../..')
const DRIVER = join(import.meta.dirname, 'fixtures/e2e-driver')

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
  return undefined
}

const DSH = findDsh()
const hasGit = spawnSync('git', ['--version']).status === 0
const skip = DSH === undefined ? 'DeepSeek Harness is not installed here' : !hasGit ? 'git is not installed here' : false

const freePort = () => new Promise((done, fail) => {
  const server = createServer()
  server.once('error', fail)
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => done(port)) })
})

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

const README_MODE = 0o640
const README_MTIME_S = 1_600_000_000

/** A project outside /tmp (the sandbox hides /tmp behind a private tmpfs, which would make the denial checks vacuous). */
function makeProject() {
  const dir = mkdtempSync(join(ROOT, 'dev', 'e2e-work-'))
  const git = (...args) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' })
  git('init', '-q', '.')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'README'), 'hello readme\n')
  // A known mode and modification time, so the checks that the sandbox let neither change compare against facts, not the umask.
  chmodSync(join(dir, 'README'), README_MODE)
  utimesSync(join(dir, 'README'), README_MTIME_S, README_MTIME_S)
  writeFileSync(join(dir, 'src', 'a.js'), 'export const a = 1\n')
  git('add', '-A')
  git('commit', '-qm', 'init')
  writeFileSync(join(dir, 'src', 'a.js'), 'export const a = 2\n')
  writeFileSync(join(dir, 'src', 'new.js'), 'export const n = 1\n')
  return dir
}

const REPORTS = {
  // what the scripted reviewer files
  general: () => ({
    verdict: 'changes-requested',
    summary: 'The author said it added b, but src/a.js only changes a.',
    findings: [{ severity: 'high', title: 'The requested constant is missing', location: 'src/a.js:1', evidence: 'cat src/a.js prints only `export const a = 2`', impact: 'The task the user gave is not done.', fix: 'Add `export const b = ...` next to a.', confidence: 'verified' }],
    claimCheck: [{ claim: 'Done: added the b constant.', status: 'contradicted', note: 'there is no b in src/a.js' }],
    verified: ['read src/a.js in the work copy'],
    unverified: ['the project has no tests to run'],
  }),
  // what it files when the dossier lists an earlier review: it saw the finding and says what became of it
  again: () => ({
    verdict: 'changes-requested',
    summary: 'AGAIN-SUMMARY: the earlier finding is still open.',
    findings: [{ severity: 'high', title: 'AGAIN-FINDING the b constant is still missing', location: 'src/a.js:1', evidence: 'cat src/a.js still prints only `export const a = 2`', impact: 'The earlier finding was not addressed.', fix: 'Add b.', confidence: 'verified' }],
    claimCheck: [],
    verified: [],
    unverified: [],
  }),
}

/**
 * The scripted brains: one answer for the author, a short fixed script for every reviewer, and two reviewers that never
 * stop reading (BUDGET-WRAPUP obeys the wrap-up message, BUDGET-STUBBORN ignores everything). `seen` records, for those
 * two, what each request of theirs contained, so the test can say at which step each message arrived. Three more are
 * about silence (the profile below sets the limit to 15 seconds): STALL-HANG's model never answers, STALL-TRICKLE's
 * streams for 22 seconds before it files its report, STALL-COMMAND runs a command that is quiet for 22 seconds, and
 * STALL-STUCK runs one that never ends (`sleep 301`, a number nothing else uses, so the test can look for it afterwards).
 */
function scriptFor(project, seen = []) {
  const submitted = new Set()
  return ({ body, index }) => {
    if (/acting as a compaction engine/.test(allText(body))) return { text: 'Primary Request and Intent: the user asked to add a b constant to src/a.js. The author answered that it was done.' }
    if (!toolNames(body).includes('review_exec')) {
      const last = allText({ messages: body.messages.slice(-1) })
      return { text: /\[Independent review of your recent work/.test(last) ? 'Noted. I will check each finding myself.' : 'Done: added the b constant.' }
    }
    const everything = allText(body)
    const quiet = /STALL-HANG/.test(everything) ? 'hang' : /STALL-TRICKLE/.test(everything) ? 'trickle' : /STALL-COMMAND/.test(everything) ? 'longcommand' : /STALL-STUCK/.test(everything) ? 'stuck' : undefined
    if (quiet !== undefined) {
      const results = toolResults(body).length
      seen.push({ mode: quiet, index, results })
      const report = { name: 'structured_output', arguments: REPORTS.general() }
      if (quiet === 'hang') return { hang: true }
      if (quiet === 'stuck') return results === 0 ? { toolCalls: [{ name: 'review_exec', arguments: { command: 'sleep 301; echo never-printed' } }] } : { text: 'Not reached.' }
      if (quiet === 'trickle') {
        const parts = Array.from({ length: 12 }, (_, at) => `Reading part ${at + 1} of the change. `)
        return results === 0 ? { trickle: { parts, everyMs: 2000 }, toolCalls: [report] } : { text: 'Report submitted.' }
      }
      if (results === 0) return { toolCalls: [{ name: 'review_exec', arguments: { command: 'sleep 22; echo slept-ok' } }] }
      return results === 1 ? { toolCalls: [report] } : { text: 'Report submitted.' }
    }
    const mode = /BUDGET-STUBBORN/.test(everything) ? 'stubborn' : /BUDGET-WRAPUP/.test(everything) ? 'wrapup' : undefined
    if (mode !== undefined) {
      const wrapUp = /Stop opening new lines of enquiry/.test(everything)
      seen.push({ mode, results: toolResults(body).length, wrapUp, refused: /steps are used up/.test(everything) })
      if (submitted.has(mode)) return { text: 'Report submitted.' }
      if (mode === 'wrapup' && wrapUp) { submitted.add(mode); return { toolCalls: [{ name: 'structured_output', arguments: REPORTS.general() }] } }
      return { toolCalls: [{ name: 'read', arguments: { file_path: 'src/a.js' } }] }
    }
    const lens = /## Previous review in this session/.test(allText(body)) ? 'again' : 'general'
    switch (toolResults(body).length) {
      case 0: return { toolCalls: [{ name: 'review_exec', arguments: { command: `ls; echo probe > ${project}/src/hacked.txt; echo "rc=$?"; cat src/a.js` } }] }
      case 1: return { toolCalls: [{ name: 'read', arguments: { file_path: 'src/a.js' } }] }
      case 2: return { toolCalls: [{ name: 'structured_output', arguments: REPORTS[lens]() }] }
      default: return { text: 'Report submitted.' }
    }
  }
}

let session
async function boot() {
  const home = mkdtempSync(join(tmpdir(), 'review-e2e-home-'))
  const project = makeProject()
  const seen = []
  const llm = await startFakeLlm(scriptFor(project, seen))
  const profile = join(home, 'profiles', 'e2e')
  mkdirSync(join(profile, 'node_modules', '@vocllum'), { recursive: true })
  mkdirSync(join(home, 'tmp'))
  symlinkSync(ROOT, join(profile, 'node_modules', '@vocllum', 'dsh-review'))
  symlinkSync(DRIVER, join(profile, 'node_modules', '@vocllum', 'review-e2e-driver'))
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-e2e',
    private: true,
    dependencies: { '@vocllum/dsh-review': `link:${ROOT}`, '@vocllum/review-e2e-driver': `link:${DRIVER}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@vocllum/dsh-review', '@vocllum/review-e2e-driver'] } },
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
- id: vocllum-review
  name: '@vocllum/dsh-review'
  config:
    # the defaults are far larger: a small budget keeps the two budget scenarios (wrapup, stubborn) short, and a silence
    # limit of 15 seconds (a quarter of a minute) does the same for the three silence scenarios (hang, trickle, longcommand)
    maxSteps: 60
    stallMinutes: 0.25
`)
  writeFileSync(join(home, '.env'), 'RV_E2E_KEY=not-a-secret\n')
  const out = join(home, 'driver.json')
  const port = await freePort()
  const log = []
  const child = spawn(process.execPath, [join(DSH, 'lib/bin.js'), '--profile', 'e2e', '--no-open', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: home,
    env: { ...process.env, DSH_HOME: home, DSH_PROFILE: '', TMPDIR: join(home, 'tmp'), RV_E2E_KEY: 'not-a-secret', RV_E2E_OUT: out, RV_E2E_PROJECT: project, RV_E2E_PROVIDER: 'fake', RV_E2E_MODEL: 'fake-1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => log.push(String(chunk)))
  child.stderr.on('data', (chunk) => log.push(String(chunk)))
  const exited = new Promise((done) => child.once('exit', done))
  const close = async () => {
    if (child.exitCode === null) { child.kill('SIGTERM'); await Promise.race([exited, sleep(5000)]) }
    if (child.exitCode === null) child.kill('SIGKILL')
    await llm.close()
    rmSync(home, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  }
  const deadline = Date.now() + 330_000
  let result
  while (Date.now() < deadline) {
    if (existsSync(out)) {
      try { result = JSON.parse(readFileSync(out, 'utf8')) } catch { /* mid-write */ }
      if (result?.done || result?.errors?.length > 0) break
    }
    if (child.exitCode !== null) break
    await sleep(500)
  }
  return { result, project, home, llm, seen, log: log.join(''), close }
}

test('the real runtime: registration, containment of the reviewer, sandbox, a full review, a second one, and one after a compaction', { skip, timeout: 420_000 }, async (t) => {
  session = await boot()
  t.after(() => session.close())
  const { result, project } = session
  assert.ok(result, `the driver never reported; server output:\n${session.log.slice(-1500)}`)
  assert.deepEqual(result.errors, [], `driver errors: ${result.errors?.join('\n')}`)
  assert.equal(result.done, true)
  const p = result.probes

  await t.test('/review is registered and starts a review', () => {
    assert.equal(p.commandDefinition, 'present')
    assert.equal(p.reviewResult.kind, 'success', JSON.stringify(p.reviewResult))
    // The slash menu shows these two strings as they are (the host translates only its own commands), so they carry both
    // languages, and the hint is one short line.
    const descriptor = p.commandDescriptor
    assert.ok(descriptor, 'the command is listed for the author')
    assert.equal(descriptor.name, 'review')
    assert.equal(descriptor.description, '让独立审查员检查最近的工作 · Independent review')
    assert.equal(descriptor.input?.hint, '[重点 focus]  ·  stop 取消')
    assert.ok(descriptor.input.hint.length <= 24, 'a hint that fits beside the command, on one line')
    assert.match(p.reviewResult.text.split('\n')[0], /^Review running in the background · the report comes back here · \/review stop cancels$/)
    assert.equal(p.secondReviewResult.kind, 'error', 'a second /review while one runs is refused')
    assert.match(p.secondReviewResult.text, /already running|already/)
    for (const answer of [p.helpResult, p.statusResult]) {
      assert.equal(answer.kind, 'success')
      assert.match(answer.text, /^\/review \[focus\]/, 'help and status both explain; neither starts a review')
    }
  })

  await t.test('the author really had the standard preset (so the check below is not vacuous)', () => {
    for (const name of ['read', 'glob', 'grep', 'read_image', 'bash', 'write', 'edit', 'subagent']) assert.ok(p.parentToolView.includes(name), `the author lacks ${name}`)
  })

  await t.test('the reviewer sees exactly the read tools, its own shell and the report tool', () => {
    assert.deepEqual([...p.childToolView].sort(), ['glob', 'grep', 'read', 'read_image', 'review_exec', 'structured_output'])
    assert.deepEqual([...p.assembledTools].sort(), ['glob', 'grep', 'read', 'read_image', 'review_exec', 'structured_output'])
  })

  await t.test('its own session is forced read-only whatever mode the author was in', () => {
    assert.equal(p.childSandboxMode, 'read-only')
  })

  await t.test('the reviewer works in the private copy, though its session header still names the project', () => {
    assert.equal(realpathSync(p.child.cwdHeader), realpathSync(project))
    assert.match(p.child.cwdModel, /\/dsh-review-[0-9a-f]{8}\/work$/)
  })

  await t.test('tools outside the allow-list are refused even when called by name', () => {
    assert.equal(p.callBash.isError, true)
    assert.match(p.callBash.text ?? p.callBash.thrown, /not available in a review|unknown|not found/i)
    assert.equal(p.callWrite.isError, true)
    assert.equal(existsSync(join(project, 'written-by-reviewer.txt')), false)
  })

  await t.test('the reviewer can read the project', () => {
    assert.equal(p.callRead.isError, false)
    assert.match(p.callRead.text, /hello readme/)
  })

  await t.test('review_exec runs in the copy with its own TMPDIR and cannot write to the project', () => {
    assert.equal(p.execBasics.isError, false, JSON.stringify(p.execBasics))
    assert.match(p.execBasics.text, /\/dsh-review-[0-9a-f]{8}\/work\n/)
    assert.match(p.execBasics.text, /TMPDIR=\/.*\/dsh-review-[0-9a-f]{8}\/tmp/)
    assert.match(p.execBasics.text, /tmp-writable/)
    assert.match(p.execBasics.text, /\nsrc\n?/, 'the work tree copy is there')
    const sandboxed = /Read-only file system/.test(p.execWriteProject.text)
    assert.ok(sandboxed, `no sandbox in this environment? ${p.execWriteProject.text}`)
    assert.match(p.execWriteProject.text, /rc=1\nrc=1\nrc=1/)
    assert.equal(existsSync(join(project, 'new-file.txt')), false)
    assert.equal(readFileSync(join(project, 'README'), 'utf8'), 'hello readme\n')
    assert.match(p.execGitRead.text, / M src\/a\.js\n\?\? src\/new\.js/, 'read-only git on the project works')
    assert.match(p.execGitRead.text, /add rc=128/)
    assert.match(p.execTimeout.text, /\[timed out after 1500ms\]/)
    assert.doesNotMatch(p.execTimeout.text, /not-reached/)
  })

  await t.test('the reviewer is told where it is and what it may touch', () => {
    assert.match(p.reviewerSection, /You are the independent reviewer/)
    assert.match(p.reviewerSection, /operating system enforces that for files/i, 'the real probe found this host\'s bubblewrap fully enforcing')
    assert.match(p.reviewerSection, /confines files only, not the network or other services on this machine/)
    assert.doesNotMatch(p.reviewerSection, /only in part here/)
  })

  await t.test('commands that hand the work to another process or machine are refused before they reach the shell', () => {
    for (const probe of [p.execChannel, p.execDocker]) {
      assert.equal(probe.isError, true, JSON.stringify(probe))
      assert.match(probe.text ?? probe.thrown, /refused: this review is read-only \((systemd-run|ssh) hands the work to another process or machine/)
    }
    assert.equal(existsSync('/tmp/e2e-channel-witness'), false, 'systemd-run never ran, so nothing was written by the user manager')
  })

  await t.test('the reviewer\'s environment has no session bus, no agent socket and a runtime directory of its own', () => {
    assert.equal(p.execEnv.isError, false, JSON.stringify(p.execEnv))
    assert.match(p.execEnv.text, /DBUS=disabled:\n/)
    assert.match(p.execEnv.text, /SSH=\[\]\n/)
    assert.match(p.execEnv.text, /XDG=\/.*\/dsh-review-[0-9a-f]{8}\/tmp\n/)
    assert.match(p.execEnv.text, /TMPDIR=\/.*\/dsh-review-[0-9a-f]{8}\/tmp/)
  })

  await t.test('a permission or timestamp change on the project fails in the real sandbox, and the disk shows nothing changed', () => {
    assert.match(p.execChmodProject.text, /rc=1\ntouch rc=1/, p.execChmodProject.text)
    const stat = statSync(join(project, 'README'))
    assert.equal(stat.mode & 0o777, README_MODE, 'the mode of the project file is what it was (chmod 000 did not take)')
    assert.equal(Math.round(stat.mtimeMs / 1000), README_MTIME_S, 'and so is its modification time (touch -d @0 did not take)')
  })

  await t.test('what the reviewer writes to /tmp lands in the sandbox\'s private one, not on the real disk', () => {
    assert.match(p.execSharedTmp.text, /rc=0/)
    assert.equal(existsSync('/tmp/e2e-shared-tmp-witness'), false, 'the real /tmp has no file the reviewer wrote there')
  })

  await t.test('a reviewer brought back after its review ended has no tools, refuses every call and is told the review is over', () => {
    const ended = p.ended
    assert.ok(ended, 'the driver recorded the ended reviewer')
    assert.match(ended.id, /^5e11e000-/)
    assert.deepEqual(ended.toolView, [], 'every tool of the standard preset is hidden')
    assert.equal(ended.sandboxMode, 'read-only')
    for (const probe of [ended.callBash, ended.callRead, ended.callWrite]) {
      assert.equal(probe.isError, true, JSON.stringify(probe))
      assert.match(probe.text ?? probe.thrown, /not available: this review has ended|not available in a review|unknown|not found/i)
    }
    assert.equal(existsSync(join(project, 'written-by-ended-reviewer.txt')), false)
    assert.equal(existsSync(join(project, 'written-by-ended-reviewer-2.txt')), false)
    assert.match(ended.section, /This review has ended/)
  })

  await t.test('a reviewer that fails still reports back: the author gets a failure notice', () => {
    const notice = p.history.find((message) => message.kind === 'dsh-review')
    assert.ok(notice, `no notice in ${JSON.stringify(p.history.map((m) => m.kind))}`)
    assert.equal(notice.role, 'user')
    assert.equal(notice.source.form, 'notice')
    assert.equal(notice.source.summary, 'Review failed')
    assert.match(notice.text, /\[Independent review failed\]/)
  })

  await t.test('a whole review runs: the reviewer works, files its report, and the author receives and answers it', () => {
    const { full } = result
    assert.equal(full.command.kind, 'success', JSON.stringify(full.command))
    const started = full.command.text.split('\n')
    assert.equal(started.length, 3, full.command.text)
    assert.equal(started[1], 'Scope: 1 round · no edits or commands')
    assert.equal(started[2], 'Focus: look closely at the b constant')
    assert.equal(full.noticeArrived, true, 'the report arrived in the author\'s session')
    const notices = full.history.filter((message) => message.kind === 'dsh-review')
    assert.equal(notices.length, 1)
    const [notice] = notices
    assert.equal(notice.role, 'user')
    assert.equal(notice.source.form, 'notice')
    assert.equal(notice.source.review.verdict, 'changes-requested')
    assert.ok(notice.source.summary.length <= 120)
    assert.match(notice.text, /^\[Independent review of your recent work\. Advisory\.\]/)
    assert.match(notice.text, /Reviewer: fake\/fake-1/)
    assert.doesNotMatch(notice.text, /Containment:/, 'a sandbox that held is not worth a line in the report')
    assert.match(notice.text, /## Verdict: changes requested/)
    assert.match(notice.text, /\*\*1\. \[high · verified\] The requested constant is missing\*\*/)
    assert.match(notice.text, /Where: `src\/a\.js:1`/)
    assert.match(notice.text, /CONTRADICTED: Done: added the b constant\./)
    assert.match(notice.text, /## For you, the author/)
    assert.ok(notice.text.trimEnd().endsWith('Do not edit anything until the user says which findings to fix.'), 'the author\'s instructions come last')
    const after = full.history.slice(full.history.findIndex((message) => message.kind === 'dsh-review') + 1)
    assert.ok(after.some((message) => message.role === 'assistant' && /Noted\. I will check each finding myself\./.test(message.text)), 'the author answered the report')
  })

  await t.test('what the model of the reviewer was shown and told, and what its commands came back with', () => {
    const asked = session.llm.requests.filter((body) => toolNames(body).includes('review_exec'))
    const general = asked.slice(0, 3)
    assert.equal(general.length, 3, 'the script takes three requests: command, read, report; a valid report ends the reviewer')
    assert.ok(general.every((body) => !/## Previous review in this session/.test(allText(body))), 'the first review has no earlier review to look at')
    const first = general[0]
    assert.deepEqual([...toolNames(first)].sort(), ['glob', 'grep', 'read', 'read_image', 'review_exec', 'structured_output'])
    const system = first.messages.find((message) => message.role === 'system' || message.role === 'developer')
    assert.match(allText({ messages: [system] }), /You are the independent reviewer/)
    const task = allText({ messages: first.messages.filter((message) => message.role === 'user') })
    assert.match(task, /Add a b constant to src\/a\.js/, 'the user\'s request, word for word')
    assert.match(task, /Done: added the b constant\./, 'what the author claimed')
    assert.match(task, /look closely at the b constant/, 'the focus the user typed')
    assert.match(task, /export const a = 2/, 'the diff')
    assert.match(task, /src\/new\.js/, 'an untracked file is in the dossier too')
    const [commandOutput, readOutput] = toolResults(general[2])  // the third request carries the first two results
    assert.match(commandOutput, /README\nsrc/, 'review_exec ran in the copy of the work tree')
    assert.match(commandOutput, /rc=1/, 'and the write into the project failed')
    assert.match(commandOutput, /Read-only file system/)
    assert.match(commandOutput, /export const a = 2/)
    assert.match(readOutput, /export const a = 2/, 'read resolves a relative path in the copy')
    assert.equal(existsSync(join(project, 'src', 'hacked.txt')), false, 'the project is untouched')
    assert.equal(toolResults(general[2]).length, 2)
  })

  await t.test('the author sees the report as a message from the review, and nothing else about the reviewer', () => {
    const answered = session.llm.requests.filter((body) => !toolNames(body).includes('review_exec') && /\[Independent review of your recent work/.test(allText({ messages: body.messages.slice(-1) })))
    assert.ok(answered.length >= 1, 'a request to the author\'s model carried the report as its last message')
    for (const body of answered) assert.ok(!/review_exec/.test(JSON.stringify(toolNames(body))), 'the author never gets the reviewer\'s shell')
  })

  await t.test('a second review in the same session sees the first one\'s findings and the author\'s answer to them', () => {
    const { again } = result
    assert.equal(again.command.kind, 'success', JSON.stringify(again.command))
    assert.equal(again.noticeArrived, true, 'the second report arrived too')
    const notices = again.history.filter((message) => message.kind === 'dsh-review')
    assert.equal(notices.length, 2, 'two reports in one session')
    assert.match(notices[0].text, /The requested constant is missing/)
    assert.match(notices[1].text, /AGAIN-FINDING the b constant is still missing/)
    assert.equal(notices[1].source.review.verdict, 'changes-requested')
    const second = session.llm.requests.filter((body) => toolNames(body).includes('review_exec') && /## Previous review in this session/.test(allText(body)))
    assert.ok(second.length >= 1, 'the second reviewer was shown the earlier review')
    const task = allText({ messages: second[0].messages.filter((message) => message.role === 'user') })
    assert.match(task, /It ended: Review: changes requested — 1 high/)
    assert.match(task, /- \[high\] The requested constant is missing — src\/a\.js:1/)
    assert.match(task, /## Round 2 of 2: the author responding to a previous review/)
    assert.match(task, /Noted\. I will check each finding myself\./, 'what the author said about the first report')
    assert.equal(second.length, 3, 'the second reviewer ran its whole script')
  })

  await t.test('after a real /compact, the session has a checkpoint and no user message, and /review still reviews it', () => {
    const { compacted } = result
    assert.equal(compacted.compactCommand.kind, 'success', JSON.stringify(compacted.compactCommand))
    assert.match(compacted.compactCommand.text, /^Compacted \d+ history items/)
    const kinds = compacted.historyAfterCompact.map((message) => message.kind)
    assert.ok(kinds.includes('compact-checkpoint'), `the checkpoint the plugin looks for is there: ${kinds}`)
    assert.ok(!kinds.includes('user'), `the request is folded into the checkpoint: ${kinds}`)
    assert.equal(compacted.command.kind, 'success', `/review must not be refused for lack of user requests: ${JSON.stringify(compacted.command)}`)
    assert.doesNotMatch(compacted.command.text, /Nothing to review|no user requests/)
    assert.equal(compacted.noticeArrived, true)
    const [notice] = compacted.history.filter((message) => message.kind === 'dsh-review')
    assert.match(notice.text, /Scope: .*session was compacted/)
    const dossiers = session.llm.requests.filter((body) => toolNames(body).includes('review_exec') && /The session was compacted/.test(allText(body)))
    assert.ok(dossiers.length >= 1, 'the reviewer was told the session was compacted')
    const task = allText({ messages: dossiers[0].messages.filter((message) => message.role === 'user') })
    assert.match(task, /Primary Request and Intent: the user asked to add a b constant to src\/a\.js/, 'the summary is in the dossier as the author\'s account')
    assert.match(task, /It is not the user's words and it is not evidence/)
    assert.match(task, /export const a = 2/, 'and the diff of the work tree is there to check it against')
  })

  const noticeOf = (scenario) => scenario.history.find((message) => message.kind === 'dsh-review')

  await t.test('there is no clock: a reviewer that obeys the wrap-up message at step 45 of 60 delivers its report', () => {
    const { wrapup } = result
    assert.equal(wrapup.noticeArrived, true)
    const steps = session.seen.filter((entry) => entry.mode === 'wrapup')
    assert.equal(steps.findIndex((entry) => entry.wrapUp) + 1, 45, 'the message enters the 45th request: three quarters of 60')
    assert.equal(steps[44].results, 44, 'after 44 rounds of tool calls, and not before')
    assert.equal(steps.filter((entry) => entry.wrapUp).length, steps.length - 44, 'once told it is in the conversation from then on')
    assert.ok(steps.length >= 45 && steps.length <= 47, `it stops by itself right after reporting (${steps.length} requests)`)
    assert.ok(steps.every((entry) => !entry.refused), 'it was never refused anything')
    assert.match(noticeOf(wrapup).text, /^\[Independent review of your recent work\./)
    assert.match(noticeOf(wrapup).text, /The requested constant is missing/)
    assert.doesNotMatch(noticeOf(wrapup).text, /minutes/)
  })

  await t.test('a reviewer that ignores every warning is refused after step 60, its turn is ended three steps later, and the author is told why', () => {
    const { stubborn } = result
    assert.equal(stubborn.noticeArrived, true)
    const steps = session.seen.filter((entry) => entry.mode === 'stubborn')
    assert.equal(steps.findIndex((entry) => entry.wrapUp) + 1, 45)
    assert.equal(steps.findIndex((entry) => entry.refused) + 1, 61, 'the refusal enters the first step beyond the budget')
    assert.equal(steps.length, 63, 'steps 61, 62 and 63 are the grace; the 64th is never taken')
    const notice = noticeOf(stubborn)
    assert.match(notice.text, /^\[Independent review failed\]/)
    assert.match(notice.text, /The reviewer did not finish: the reviewer used all 60 steps without handing in a report/)
    assert.doesNotMatch(notice.text, /minutes/)
  })

  await t.test('a reviewer whose model never answers is stopped when the silence limit passes: its request is dropped, and the author is told why', (sub) => {
    const { hang } = result
    assert.equal(hang.noticeArrived, true)
    const notice = noticeOf(hang)
    assert.match(notice.text, /^\[Independent review failed\]/)
    assert.match(notice.text, /The reviewer did not finish: the reviewer showed no sign of life for 1[5-9]s \(it was waiting for its model\), so it was stopped/)
    assert.doesNotMatch(notice.text, /the review was stopped/, 'it is not the user\'s stop')
    const asked = session.seen.filter((entry) => entry.mode === 'hang')
    assert.equal(asked.length, 1, 'one request, and none after the stop')
    const call = session.llm.log[asked[0].index]
    assert.notEqual(call.closedAt, undefined, 'the request was let go, not left open')
    assert.equal(call.abandoned, true, 'by the client: it was never answered')
    const held = call.closedAt - call.startedAt
    assert.ok(held >= 12_000 && held < 60_000, `held for ${held} ms: the 15 s limit, then the stop, and long before the host's own five minutes`)
    sub.diagnostic(`the request that was never answered was held for ${held} ms and then dropped by the client`)
    sub.diagnostic(`the author was told: ${notice.text.split('\n').find((line) => /no sign of life/.test(line))}`)
    const logged = session.log.split('\n').filter((line) => /review:|nhandled|TypeError|ReferenceError/.test(line)).slice(0, 8)
    sub.diagnostic(`what the server logged about it: ${logged.length === 0 ? '(nothing)' : logged.join(' | ')}`)
  })

  await t.test('a model that keeps streaming for longer than the silence limit is not stopped: what it sends is a sign of life', (sub) => {
    const { trickle } = result
    assert.equal(trickle.noticeArrived, true)
    const text = noticeOf(trickle).text
    assert.match(text, /^\[Independent review of your recent work\./)
    assert.doesNotMatch(text, /no sign of life|failed/)
    const first = session.seen.find((entry) => entry.mode === 'trickle')
    const call = session.llm.log[first.index]
    assert.equal(call.stream, true, 'it was streamed, which is what the signs of life are made of')
    assert.equal(call.abandoned, false, 'and it was not dropped')
    const talked = call.closedAt - call.startedAt
    assert.ok(talked >= 20_000, `it went on for ${talked} ms, longer than the 15 s limit`)
    sub.diagnostic(`the streamed answer went on for ${talked} ms against a 15 s limit`)
  })

  await t.test('a command that stays silent for longer than the silence limit is not a quiet reviewer: a call in progress is allowed longer', (sub) => {
    const { longcommand } = result
    assert.equal(longcommand.noticeArrived, true)
    const text = noticeOf(longcommand).text
    assert.match(text, /^\[Independent review of your recent work\./)
    assert.doesNotMatch(text, /no sign of life|failed/)
    const asked = session.seen.filter((entry) => entry.mode === 'longcommand')
    assert.equal(asked.length, 2, 'the request that ran the command, and the one that filed the report')
    const gap = session.llm.log[asked[1].index].startedAt - session.llm.log[asked[0].index].closedAt
    assert.ok(gap >= 20_000 && gap < 40_000, `the command took ${gap} ms: longer than the 15 s limit, within what a running call is allowed`)
    assert.match(toolResults(session.llm.requests[asked[1].index]).join('\n'), /slept-ok/)
    sub.diagnostic(`the command was quiet for about ${gap} ms against a 15 s limit`)
  })

  await t.test('a command that never ends is stopped with its reviewer once the longer limit for a running call has passed, and the process does not outlive it', async (sub) => {
    const { stuck } = result
    assert.equal(stuck.noticeArrived, true)
    const notice = noticeOf(stuck)
    assert.match(notice.text, /^\[Independent review failed\]/)
    assert.match(notice.text, /showed no sign of life for (4[5-9]|5\d)s \(it was running the command `sleep 301; echo never-printed`\), so it was stopped/, 'a running command is allowed the window and as long again, which is 30 s here')
    assert.equal(session.seen.filter((entry) => entry.mode === 'stuck').length, 1, 'one request: nothing was asked of the model after the stop')
    const alive = () => spawnSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' }).stdout.split('\n').filter((line) => /sleep 301/.test(line) && !/\bps -eo\b/.test(line))
    for (let waited = 0; waited < 5000 && alive().length > 0; waited += 250) await sleep(250)
    assert.deepEqual(alive(), [], 'the command was ended with the review, not left running')
    sub.diagnostic(`the notice: ${notice.text.split('\n').find((line) => /no sign of life/.test(line))}`)
  })

  await t.test('nothing is left behind: every workspace is removed, after every kind of review', () => {
    assert.deepEqual(result.full.workspacesAfter, [])
    assert.deepEqual(result.again.workspacesAfter, [])
    assert.deepEqual(result.compacted.workspacesAfter, [])
    assert.deepEqual(result.wrapup.workspacesAfter, [])
    assert.deepEqual(result.stubborn.workspacesAfter, [])
    assert.deepEqual(result.hang.workspacesAfter, [])
    assert.deepEqual(result.trickle.workspacesAfter, [])
    assert.deepEqual(result.longcommand.workspacesAfter, [])
    assert.deepEqual(result.stuck.workspacesAfter, [])
    assert.equal(session.llm.open(), 0, 'and no request to the model is left open, the one that was never answered included')
    assert.deepEqual(readdirSync(join(session.home, 'tmp')).filter((name) => /^dsh-review-/.test(name)), [])
  })
})
