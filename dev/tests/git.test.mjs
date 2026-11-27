// The repository facts the reviewer starts from, against real temporary git repositories: what a work-tree
// diff contains (staged, unstaged, untracked), how it is budgeted, and the fingerprint that tells whether the
// work tree moved while a review ran. Nothing here touches the network or any repository but its own.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { budgetDiff, fingerprint, gitFacts, runGit, splitDiff } from '../../host/git.js'

// Hermetic git: neither the machine's nor the user's configuration may leak into (or out of) these tests.
const HERMETIC = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.test' }
const SAVED = Object.fromEntries(Object.keys(HERMETIC).map((key) => [key, process.env[key]]))
Object.assign(process.env, HERMETIC)
process.on('exit', () => {
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

/** A fresh temporary directory (physical path) that is removed when the test ends. */
async function temp(t, label = 'dsh-review-git') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), `${label}-`)))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** A repository with one commit holding `files` ({ name: content }). */
async function repoWith(t, files = { 'a.txt': 'one\n', 'b.txt': 'two\n' }) {
  const root = await temp(t)
  git(root, 'init', '-q', '-b', 'main')
  await put(root, files)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'initial')
  return root
}

async function put(root, files) {
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name)
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, content)
  }
}

const bump = (path, seconds) => utimes(path, new Date(Date.now() + seconds * 1000), new Date(Date.now() + seconds * 1000))

// ------------------------------------------------------------------ runGit

test('runGit resolves with the output of a git command', async (t) => {
  const root = await repoWith(t)
  const result = await runGit(['rev-parse', '--show-toplevel'], { cwd: root })
  assert.equal(result.ok, true)
  assert.equal(result.stdout.trim(), root)
  assert.equal(result.truncated, false)
})

test('runGit resolves with ok false, never throws, when git fails', async (t) => {
  const dir = await temp(t)
  const outside = await runGit(['rev-parse', '--show-toplevel'], { cwd: dir })
  assert.equal(outside.ok, false, 'not a repository')
  assert.equal(outside.stdout, '')
  assert.equal((await runGit(['log', '-1'], { cwd: dir })).ok, false, 'git exits 128 for "fatal"')
  assert.equal((await runGit(['--version'], { cwd: join(dir, 'does-not-exist') })).ok, false, 'a directory that is not there')
})

test('runGit counts exit code 1 as a result, which is what keeps a repository without commits readable', async (t) => {
  const root = await temp(t)
  git(root, 'init', '-q', '-b', 'main')
  // `rev-parse --verify -q HEAD` exits 1 on an unborn branch, quietly: that is an answer ("no HEAD"), not a failure.
  const head = await runGit(['rev-parse', '--short=12', '--verify', '-q', 'HEAD'], { cwd: root })
  assert.deepEqual(head, { ok: true, stdout: '', truncated: false })
  // ...while "fatal" errors, which exit 128, are failures.
  assert.equal((await runGit(['diff', 'HEAD'], { cwd: root })).ok, false)
})

test('runGit resolves with ok false when git is not installed', async (t) => {
  const dir = await temp(t)
  const path = process.env.PATH
  process.env.PATH = join(dir, 'no-binaries-here')
  try {
    assert.deepEqual(await runGit(['--version'], { cwd: dir }), { ok: false, stdout: '', truncated: false })
  } finally {
    process.env.PATH = path
  }
})

test('runGit gives up on a command that never finishes instead of waiting for it', async (t) => {
  const dir = await temp(t)
  const started = Date.now()
  // `hash-object --stdin` waits for input that never arrives.
  const result = await runGit(['hash-object', '--stdin'], { cwd: dir, timeoutMs: 300 })
  assert.equal(result.ok, false)
  assert.ok(Date.now() - started < 5000, 'the timeout is honoured')
})

test('runGit resolves with ok false for a signal that is already aborted', async (t) => {
  const dir = await temp(t)
  const controller = new AbortController()
  controller.abort()
  assert.equal((await runGit(['--version'], { cwd: dir, signal: controller.signal })).ok, false)
})

test('runGit resolves with ok false when the signal is not a signal at all', async (t) => {
  const dir = await temp(t)
  const result = await runGit(['--version'], { cwd: dir, signal: 'nope' })
  assert.equal(result.ok, false)
})

test('runGit keeps the output it got and says so when the output exceeds the buffer', async (t) => {
  const root = await repoWith(t)
  const result = await runGit(['log', '-p', '-n', '5'], { cwd: root, maxBuffer: 40 })
  assert.equal(result.truncated, true)
  assert.equal(result.ok, true, 'a long output is not a failure')
  assert.ok(result.stdout.startsWith('commit '))
  assert.ok(result.stdout.length > 0 && result.stdout.length <= 80)
})

test('runGit treats exit code 1 as a result, the way git diff --no-index reports "files differ"', async (t) => {
  const dir = await temp(t)
  await put(dir, { 'x.txt': 'x\n', 'y.txt': 'y\n' })
  const result = await runGit(['diff', '--no-index', '--no-color', '--', 'x.txt', 'y.txt'], { cwd: dir })
  assert.equal(result.ok, true)
  assert.match(result.stdout, /^diff --git /)
})

test('runGit ignores the git configuration of the user for the settings that would change how its output is read', async (t) => {
  const root = await repoWith(t, { 'café.txt': 'one\n' })
  await put(root, { 'café.txt': 'two\n' })
  // Each of these changes the shape of `git diff` or `git status` output; none may reach us.
  for (const [key, value] of [['core.quotePath', 'true'], ['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['color.ui', 'always'], ['color.status', 'always']]) git(root, 'config', key, value)
  const diff = await runGit(['diff', 'HEAD', '--no-color'], { cwd: root })
  assert.match(diff.stdout, /^diff --git a\/café\.txt b\/café\.txt$/m)
  const status = await runGit(['status', '--short', '--branch'], { cwd: root })
  assert.equal(status.stdout.includes('\u001b'), false, 'no colour escapes')
  assert.match(status.stdout, /^ M café\.txt$/m, 'a non-ASCII name is not octal-quoted')
})

// ------------------------------------------------------------------ splitDiff

const SAMPLE = [
  'diff --git a/src/one.js b/src/one.js',
  'index 111..222 100644',
  '--- a/src/one.js',
  '+++ b/src/one.js',
  '@@ -1 +1 @@',
  '-old',
  '+new',
  'diff --git a/two.txt b/two.txt',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/two.txt',
  '@@ -0,0 +1 @@',
  '+hello',
  '',
].join('\n')

test('splitDiff cuts a diff into one chunk per file and keeps every header and hunk with its own file', () => {
  const chunks = splitDiff(SAMPLE)
  assert.deepEqual(chunks.map((chunk) => chunk.file), ['src/one.js', 'two.txt'])
  assert.ok(chunks[0].text.startsWith('diff --git a/src/one.js b/src/one.js\nindex 111..222'))
  assert.ok(chunks[0].text.endsWith('-old\n+new'))
  assert.ok(chunks[1].text.endsWith('+hello'), 'trailing blank lines are trimmed')
  assert.equal(chunks.map((chunk) => chunk.text).join('\n') + '\n', SAMPLE, 'nothing is lost or duplicated')
})

test('splitDiff of nothing, of text without headers, or of a non-string is an empty list', () => {
  assert.deepEqual(splitDiff(''), [])
  assert.deepEqual(splitDiff('no diff here\nat all'), [])
  assert.deepEqual(splitDiff(undefined), [])
  assert.deepEqual(splitDiff(null), [])
})

test('splitDiff reads names with spaces, and a changed line that looks like a header does not start a new chunk', () => {
  const text = ['diff --git a/with space.txt b/with space.txt', '@@ -1 +1 @@', '-diff --git a/fake b/fake', '+ diff --git a/fake b/fake'].join('\n')
  const chunks = splitDiff(text)
  assert.equal(chunks.length, 1, 'a removed line is prefixed with "-", so it cannot be mistaken for a header')
  assert.equal(chunks[0].file, 'with space.txt')
})

test('splitDiff takes the new name of a renamed file and remembers the old one', () => {
  const text = ['diff --git a/old name.txt b/new name.txt', 'similarity index 90%', 'rename from old name.txt', 'rename to new name.txt'].join('\n')
  const [chunk] = splitDiff(text)
  assert.equal(chunk.file, 'new name.txt')
  assert.equal(chunk.from, 'old name.txt')
})

test('splitDiff reads quoted names: escaped quotes, tabs, backslashes and octal-escaped UTF-8', () => {
  const header = (a, b = a) => `diff --git ${a} ${b}`
  assert.equal(splitDiff(header('"a/we\\"ird.txt"', '"b/we\\"ird.txt"'))[0].file, 'we"ird.txt')
  assert.equal(splitDiff(header('"a/tab\\tname.txt"', '"b/tab\\tname.txt"'))[0].file, 'tab\tname.txt')
  assert.equal(splitDiff(header('"a/back\\\\slash.txt"', '"b/back\\\\slash.txt"'))[0].file, 'back\\slash.txt')
  assert.equal(splitDiff(header('"a/caf\\303\\251.txt"', '"b/caf\\303\\251.txt"'))[0].file, 'café.txt')
  assert.equal(splitDiff(header('"a/\\346\\226\\207\\346\\241\\243.md"', '"b/\\346\\226\\207\\346\\241\\243.md"'))[0].file, '文档.md')
  // only one side quoted (the other name needs no quoting)
  assert.equal(splitDiff(header('a/plain.txt', '"b/new\\tname.txt"'))[0].file, 'new\tname.txt')
})

test('splitDiff leaves the name empty for a header it cannot read, and still keeps the chunk', () => {
  const [chunk] = splitDiff('diff --git something unexpected\n@@ -1 +1 @@\n+x')
  assert.equal(chunk.file, '')
  assert.ok(chunk.text.includes('+x'))
})

// ------------------------------------------------------------------ budgetDiff

const chunkOf = (file, lines, extra = '') => ({
  file,
  text: [`diff --git a/${file} b/${file}`, '@@ -1 +1 @@', ...Array.from({ length: lines }, (_, i) => `+line ${i} ${extra}`)].join('\n'),
})

test('budgetDiff shows everything that fits, in the order it came', () => {
  const out = budgetDiff([chunkOf('a.js', 3), chunkOf('b.js', 3)], { maxChars: 5000, perFile: 2000 })
  assert.deepEqual(out.shown, ['a.js', 'b.js'])
  assert.deepEqual([out.clipped, out.omitted, out.generated], [[], [], []])
  assert.ok(out.text.indexOf('a.js') < out.text.indexOf('b.js'))
})

test('budgetDiff puts the files the author touched first, others after', () => {
  const out = budgetDiff([chunkOf('x.js', 2), chunkOf('y.js', 2), chunkOf('mine.js', 2)], { maxChars: 5000, perFile: 2000, priority: new Set(['mine.js']) })
  assert.deepEqual(out.shown, ['mine.js', 'x.js', 'y.js'])
})

test('budgetDiff keeps the order within the priority files and within the rest (a stable sort)', () => {
  const chunks = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => chunkOf(`${name}.js`, 1))
  const out = budgetDiff(chunks, { maxChars: 5000, perFile: 2000, priority: new Set(['d.js', 'b.js']) })
  assert.deepEqual(out.shown, ['b.js', 'd.js', 'a.js', 'c.js', 'e.js', 'f.js'])
})

test('budgetDiff summarizes lockfiles and generated files with their +/- counts instead of showing them', () => {
  const lock = {
    file: 'package-lock.json',
    text: ['diff --git a/package-lock.json b/package-lock.json', '--- a/package-lock.json', '+++ b/package-lock.json', '@@ -1,3 +1,4 @@', '-  "a": 1', '-  "b": 2', '+  "a": 3', '+  "b": 4', '+  "c": 5', ' unchanged'].join('\n'),
  }
  const out = budgetDiff([lock, chunkOf('src/app.js', 2)], { maxChars: 5000, perFile: 2000 })
  assert.deepEqual(out.generated, ['package-lock.json (+3 -2)'], 'the +++/--- header lines are not counted')
  assert.deepEqual(out.shown, ['src/app.js'])
  assert.equal(out.text.includes('package-lock.json'), false, 'nothing of it is shown')
})

test('budgetDiff recognizes the usual lockfiles, minified bundles, source maps and snapshots as generated, at any depth', () => {
  const generated = ['package-lock.json', 'sub/pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock', 'poetry.lock', 'go.sum', 'dist/app.min.js', 'x.min.css', 'dist/app.js.map', '__snapshots__/a.snap', 'deep/er/Gemfile.lock', 'composer.lock', 'flake.lock', 'bun.lockb']
  const ordinary = ['src/package-lock.json.js', 'lockfile.txt', 'minimal.js', 'notes/go.sum.md', 'map.js', 'snap.ts', 'my-yarn.lock.bak']
  const out = budgetDiff([...generated, ...ordinary].map((name) => chunkOf(name, 1)), { maxChars: 100000, perFile: 2000 })
  assert.deepEqual(out.generated.map((entry) => entry.replace(/ \(.*/, '')).sort(), [...generated].sort())
  assert.deepEqual([...out.shown].sort(), [...ordinary].sort())
})

test('budgetDiff clips a file that is over its own limit and says which', () => {
  const out = budgetDiff([chunkOf('big.js', 400, 'x'.repeat(40))], { maxChars: 50000, perFile: 1000 })
  assert.deepEqual(out.clipped, ['big.js'])
  assert.deepEqual(out.shown, ['big.js'])
  assert.ok(out.text.length <= 1000)
  assert.match(out.text, /chars omitted/)
  assert.ok(out.text.startsWith('diff --git a/big.js b/big.js'), 'the header survives the cut')
})

test('budgetDiff stops showing files when the total budget runs out and lists what it left out', () => {
  const chunks = ['a', 'b', 'c', 'd', 'e'].map((name) => chunkOf(`${name}.js`, 40, 'y'.repeat(30)))
  const out = budgetDiff(chunks, { maxChars: 2200, perFile: 1500 })
  assert.ok(out.shown.length >= 1 && out.shown.length < 5)
  assert.equal(out.shown.length + out.omitted.length, 5, 'every file is either shown or listed as omitted')
  assert.deepEqual(out.omitted, ['a', 'b', 'c', 'd', 'e'].map((name) => `${name}.js`).slice(out.shown.length), 'the files that did not fit come last in order')
  assert.ok(out.text.length <= 2200, `the text (${out.text.length}) stays inside the budget`)
})

test('budgetDiff never lets the touched files be pushed out by earlier untouched ones', () => {
  const chunks = [...['a', 'b', 'c', 'd'].map((name) => chunkOf(`${name}.js`, 40, 'y'.repeat(30))), chunkOf('mine.js', 5)]
  const out = budgetDiff(chunks, { maxChars: 1800, perFile: 1500, priority: new Set(['mine.js']) })
  assert.equal(out.shown[0], 'mine.js')
  assert.equal(out.omitted.includes('mine.js'), false)
})

test('budgetDiff with a budget of nothing omits every ordinary file and still summarizes generated ones', () => {
  const out = budgetDiff([chunkOf('a.js', 1), chunkOf('yarn.lock', 1)], { maxChars: 0, perFile: 100 })
  assert.deepEqual(out.omitted, ['a.js'])
  assert.deepEqual(out.shown, [])
  assert.equal(out.generated.length, 1)
  assert.equal(out.text, '')
})

test('budgetDiff of no chunks is empty', () => {
  assert.deepEqual(budgetDiff([], { maxChars: 1000, perFile: 100 }), { text: '', shown: [], clipped: [], omitted: [], generated: [] })
})

test('budgetDiff does not change the list it was given', () => {
  const chunks = [chunkOf('b.js', 1), chunkOf('a.js', 1)]
  const copy = JSON.stringify(chunks)
  budgetDiff(chunks, { maxChars: 5000, perFile: 2000, priority: new Set(['a.js']) })
  assert.equal(JSON.stringify(chunks), copy)
})

// ------------------------------------------------------------------ gitFacts: where it works

test('gitFacts of something that is not a repository, or not a directory at all, is "not available"', async (t) => {
  const dir = await temp(t)
  assert.deepEqual(await gitFacts(dir), { available: false, cwd: dir })
  const missing = join(dir, 'nope')
  assert.deepEqual(await gitFacts(missing), { available: false, cwd: missing })
})

test('gitFacts of a bare repository or of a .git directory is "not available" too, as there is no work tree to look at', async (t) => {
  const dir = await temp(t)
  git(dir, 'init', '-q', '--bare', 'bare.git')
  assert.equal((await gitFacts(join(dir, 'bare.git'))).available, false)
  const root = await repoWith(t)
  assert.equal((await gitFacts(join(root, '.git'))).available, false)
})

test('gitFacts reports the repository, branch, HEAD and the subject of the last commit', async (t) => {
  const root = await repoWith(t)
  const facts = await gitFacts(root)
  assert.equal(facts.available, true)
  assert.equal(facts.root, root)
  assert.equal(facts.cwd, root)
  assert.equal(facts.branch, 'main')
  assert.match(facts.head, /^[0-9a-f]{12}$/)
  assert.equal(facts.head, git(root, 'rev-parse', '--short=12', 'HEAD').trim())
  assert.equal(facts.headSubject, 'initial')
  assert.match(facts.recent, /initial/)
  assert.match(facts.status, /^## main/)
})

test('gitFacts of a clean work tree has an empty diff, no changed files and no untracked files', async (t) => {
  const root = await repoWith(t)
  const facts = await gitFacts(root)
  assert.equal(facts.diff.text, '')
  assert.deepEqual([facts.diff.shown, facts.diff.clipped, facts.diff.omitted, facts.diff.generated], [[], [], [], []])
  assert.deepEqual(facts.changedFiles, [])
  assert.equal(facts.changedFileCount, 0)
  assert.deepEqual(facts.untracked, [])
  assert.equal(facts.untrackedShown, 0)
  assert.equal(facts.stat, '')
  assert.equal(facts.diffTruncated, false)
})

test('gitFacts shows staged, unstaged and untracked changes together against HEAD', async (t) => {
  const root = await repoWith(t, { 'staged.txt': 'a\n', 'unstaged.txt': 'b\n', 'both.txt': 'c\n', 'gone.txt': 'd\n' })
  await put(root, { 'staged.txt': 'a2\n', 'unstaged.txt': 'b2\n', 'both.txt': 'c2\n' })
  git(root, 'add', 'staged.txt', 'both.txt')
  await put(root, { 'both.txt': 'c3\n', 'fresh.txt': 'brand new\n' })
  await unlink(join(root, 'gone.txt'))

  const facts = await gitFacts(root)
  assert.deepEqual([...facts.changedFiles].sort(), ['both.txt', 'fresh.txt', 'gone.txt', 'staged.txt', 'unstaged.txt'])
  assert.equal(facts.changedFileCount, 5)
  assert.deepEqual(facts.untracked, ['fresh.txt'])
  assert.deepEqual([...facts.diff.shown].sort(), ['both.txt', 'fresh.txt', 'gone.txt', 'staged.txt', 'unstaged.txt'])
  assert.match(facts.diff.text, /\+c3/, 'the work tree state of a file that is also staged')
  assert.doesNotMatch(facts.diff.text, /\+c2\n/, 'one diff against HEAD, not the staged intermediate')
  assert.match(facts.diff.text, /^-d$/m, 'a deleted file shows what was removed')
  assert.match(facts.stat, /5 files changed|4 files changed/)
})

test('gitFacts renders an untracked file as a new-file diff, named, with its whole content', async (t) => {
  const root = await repoWith(t)
  await put(root, { 'src/new.js': 'export const x = 1\nexport const y = 2\n' })
  const facts = await gitFacts(root)
  assert.deepEqual(facts.untracked, ['src/new.js'])
  assert.deepEqual(facts.diff.shown, ['src/new.js'])
  assert.match(facts.diff.text, /^diff --git a\/src\/new\.js b\/src\/new\.js$/m)
  assert.match(facts.diff.text, /^new file mode 100644$/m)
  assert.match(facts.diff.text, /^\+export const x = 1$/m)
  assert.match(facts.diff.text, /^\+export const y = 2$/m)
  assert.deepEqual(facts.changedFiles, ['src/new.js'])
  assert.equal(facts.untrackedShown, 1)
})

test('gitFacts lists untracked files that are not ignored and leaves ignored ones out', async (t) => {
  const root = await repoWith(t, { '.gitignore': 'node_modules/\n*.log\n', 'a.txt': 'a\n' })
  await put(root, { 'node_modules/dep/index.js': 'x\n', 'debug.log': 'x\n', 'kept.txt': 'x\n' })
  const facts = await gitFacts(root)
  assert.deepEqual(facts.untracked, ['kept.txt'])
  assert.deepEqual(facts.changedFiles, ['kept.txt'])
})

test('gitFacts names a file with spaces, unicode and a leading dash correctly, tracked or not', async (t) => {
  const names = ['sp ace.txt', 'café.txt', '文档.md', '-dash.txt']
  const root = await repoWith(t, Object.fromEntries(names.map((name) => [name, 'one\n'])))
  await put(root, Object.fromEntries(names.map((name) => [name, 'two\n'])))
  await put(root, { 'new café.txt': 'n\n', '-new-dash.txt': 'n\n' })
  const facts = await gitFacts(root)
  assert.deepEqual([...facts.changedFiles].sort(), [...names, 'new café.txt', '-new-dash.txt'].sort())
  assert.equal(facts.changedFileCount, 6)
  assert.deepEqual([...facts.diff.shown].sort(), [...names, 'new café.txt', '-new-dash.txt'].sort())
  assert.equal(facts.diff.shown.includes(''), false, 'no chunk is left without a name')
})

test('gitFacts names files whose names git has to quote (a double quote, a tab)', async (t) => {
  const names = ['we"ird.txt', 'tab\tname.txt']
  const root = await repoWith(t, Object.fromEntries(names.map((name) => [name, 'one\n'])))
  await put(root, Object.fromEntries(names.map((name) => [name, 'two\n'])))
  const facts = await gitFacts(root)
  assert.deepEqual([...facts.changedFiles].sort(), [...names].sort())
  assert.equal(facts.changedFileCount, 2)
})

test('gitFacts still names every file when the user has diff.noprefix, diff.mnemonicPrefix or quotePath set', async (t) => {
  for (const [key, value] of [['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['core.quotePath', 'true']]) {
    const root = await repoWith(t, { 'café.txt': 'one\n', 'plain.txt': 'one\n' })
    git(root, 'config', key, value)
    await put(root, { 'café.txt': 'two\n', 'plain.txt': 'two\n', 'fresh.txt': 'x\n' })
    const facts = await gitFacts(root)
    assert.deepEqual([...facts.diff.shown].sort(), ['café.txt', 'fresh.txt', 'plain.txt'], key)
    assert.deepEqual([...facts.changedFiles].sort(), ['café.txt', 'fresh.txt', 'plain.txt'], key)
  }
})

test('gitFacts reports a renamed file under both its names, with the diff under the new one', async (t) => {
  const root = await repoWith(t, { 'old.txt': 'line1\nline2\nline3\nline4\nline5\n' })
  git(root, 'mv', 'old.txt', 'new.txt')
  const facts = await gitFacts(root)
  assert.deepEqual([...facts.changedFiles].sort(), ['new.txt', 'old.txt'])
  assert.equal(facts.changedFileCount, 1)
  assert.deepEqual(facts.diff.shown, ['new.txt'])
  assert.match(facts.diff.text, /^rename from old\.txt$/m)
})

test('gitFacts of a work tree in the middle of a conflicted merge still lists the files', async (t) => {
  const root = await repoWith(t, { 'a.txt': 'base\n', 'b.txt': 'base\n' })
  git(root, 'checkout', '-q', '-b', 'side')
  await put(root, { 'a.txt': 'side\n' })
  git(root, 'commit', '-q', '-am', 'side')
  git(root, 'checkout', '-q', 'main')
  await put(root, { 'a.txt': 'main\n' })
  git(root, 'commit', '-q', '-am', 'main')
  assert.throws(() => git(root, 'merge', 'side'), /exit|status|CONFLICT|Command failed/i)
  await put(root, { 'b.txt': 'edited\n' })
  const facts = await gitFacts(root)
  assert.equal(facts.available, true)
  assert.deepEqual([...facts.changedFiles].sort(), ['a.txt', 'b.txt'])
  assert.match(facts.diff.text, /<<<<<<<|=======/, 'the conflict markers are in the diff')
})

test('gitFacts of a repository with no commits yet uses the index as the baseline and still sees everything', async (t) => {
  const root = await temp(t)
  git(root, 'init', '-q', '-b', 'main')
  await put(root, { 'staged.txt': 'staged\n' })
  git(root, 'add', 'staged.txt')
  await put(root, { 'staged.txt': 'staged\nmore\n', 'loose.txt': 'loose\n' })
  const facts = await gitFacts(root)
  assert.equal(facts.available, true)
  assert.equal(facts.branch, 'main')
  assert.equal(facts.head, undefined)
  assert.equal(facts.headSubject, undefined)
  assert.match(facts.status, /No commits yet/)
  assert.deepEqual([...facts.changedFiles].sort(), ['loose.txt', 'staged.txt'])
  assert.equal(facts.changedFileCount, 2, 'a file that is both staged and edited counts once')
  assert.match(facts.diff.text, /^\+staged$/m)
  assert.match(facts.diff.text, /^\+more$/m)
  assert.match(facts.diff.text, /^\+loose$/m)
  assert.equal(facts.stat, '')
  assert.equal(typeof facts.fingerprint, 'string', 'an unborn branch is not an unreadable one')
})

test('gitFacts on a detached HEAD says so and names the commit', async (t) => {
  const root = await repoWith(t)
  await put(root, { 'a.txt': 'two\n' })
  git(root, 'commit', '-q', '-am', 'second')
  git(root, 'checkout', '-q', '--detach', 'HEAD~1')
  const facts = await gitFacts(root)
  assert.equal(facts.branch, '(detached HEAD)')
  assert.equal(facts.headSubject, 'initial')
  assert.equal(facts.head, git(root, 'rev-parse', '--short=12', 'HEAD').trim())
})

test('gitFacts from a subdirectory reports the repository root and the paths relative to it', async (t) => {
  const root = await repoWith(t, { 'pkg/a.js': 'one\n', 'other.js': 'one\n' })
  await put(root, { 'pkg/a.js': 'two\n', 'pkg/new.js': 'n\n', 'other.js': 'two\n' })
  const sub = join(root, 'pkg')
  const facts = await gitFacts(sub)
  assert.equal(facts.root, root)
  assert.equal(facts.cwd, sub, 'cwd is the one that was asked about')
  assert.deepEqual([...facts.changedFiles].sort(), ['other.js', 'pkg/a.js', 'pkg/new.js'])
  assert.deepEqual(facts.untracked, ['pkg/new.js'])
  assert.match(facts.diff.text, /^diff --git a\/pkg\/a\.js b\/pkg\/a\.js$/m)
})

test('gitFacts reads a repository through a symlink to it as that repository', async (t) => {
  const root = await repoWith(t)
  await put(root, { 'a.txt': 'two\n' })
  const holder = await temp(t)
  await symlink(root, join(holder, 'link'))
  const facts = await gitFacts(join(holder, 'link'))
  assert.equal(facts.available, true)
  assert.equal(facts.root, root, 'git reports the physical location')
  assert.deepEqual(facts.changedFiles, ['a.txt'])
})

test('gitFacts never changes the repository: not the index, not the refs, whatever git would like to refresh', async (t) => {
  const root = await repoWith(t)
  // Make every file's cached stat data stale, which is exactly what makes git want to rewrite the index.
  await bump(join(root, 'a.txt'), 3600)
  await bump(join(root, 'b.txt'), 7200)
  const digest = async () => createHash('sha1').update(await readFile(join(root, '.git', 'index'))).digest('hex')
  const before = await digest()
  const refs = git(root, 'for-each-ref')
  await gitFacts(root)
  await fingerprint(root)
  assert.equal(await digest(), before, '.git/index is byte for byte the same')
  assert.equal(git(root, 'for-each-ref'), refs)
  assert.equal(git(root, 'status', '--porcelain'), '', 'and the work tree is as clean as it was')
})

test('gitFacts is not thrown off by a GIT_EXTERNAL_DIFF or diff.external that would replace the diff', async (t) => {
  const root = await repoWith(t)
  const marker = join(root, '..', `${root.split('/').pop()}-ran-external`)
  const script = join(await temp(t), 'external.sh')
  await writeFile(script, `#!/bin/sh\necho ran > '${marker}'\nexit 0\n`, { mode: 0o755 })
  await put(root, { 'a.txt': 'changed\n' })
  git(root, 'config', 'diff.external', script)
  const previous = process.env.GIT_EXTERNAL_DIFF
  process.env.GIT_EXTERNAL_DIFF = script
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_EXTERNAL_DIFF
    else process.env.GIT_EXTERNAL_DIFF = previous
    return rm(marker, { force: true })
  })
  // control: this is what would have happened without --no-ext-diff
  git(root, 'diff')
  assert.equal((await readFile(marker, 'utf8').catch(() => '')).trim(), 'ran', 'the external program is wired up')
  await rm(marker)

  const facts = await gitFacts(root)
  assert.match(facts.diff.text, /^\+changed$/m, 'the real diff is still produced')
  assert.deepEqual(facts.changedFiles, ['a.txt'])
  assert.equal(await readFile(marker, 'utf8').catch(() => 'never ran'), 'never ran', 'the external program was never started')
})

test('gitFacts finds git state through GIT_PAGER, locale and prompt settings that would otherwise hang or garble it', async (t) => {
  const root = await repoWith(t)
  await put(root, { 'a.txt': 'two\n' })
  const saved = { GIT_PAGER: process.env.GIT_PAGER, PAGER: process.env.PAGER, LANG: process.env.LANG }
  Object.assign(process.env, { GIT_PAGER: 'false', PAGER: 'false', LANG: 'de_DE.UTF-8' })
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value } })
  const facts = await gitFacts(root)
  assert.match(facts.diff.text, /^\+two$/m)
  assert.match(facts.status, /^## main/)
})

// ------------------------------------------------------------------ gitFacts: the author's files

test('gitFacts puts the files the author edited first, an untracked one included', async (t) => {
  const root = await repoWith(t, { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' })
  await put(root, { 'a.txt': 'a2\n', 'b.txt': 'b2\n', 'c.txt': 'c2\n', 'z-mine.txt': 'new\n', 'y-other.txt': 'new\n' })
  const facts = await gitFacts(root, { authorFiles: [join(root, 'c.txt'), join(root, 'z-mine.txt')] })
  assert.deepEqual(facts.priority.sort(), ['c.txt', 'z-mine.txt'])
  assert.deepEqual(facts.diff.shown.slice(0, 2).sort(), ['c.txt', 'z-mine.txt'], 'the two files the author touched are first')
  assert.deepEqual(facts.diff.shown.slice(2).sort(), ['a.txt', 'b.txt', 'y-other.txt'])
})

test('gitFacts reads the author files as absolute paths, or relative to the author cwd, or through a symlinked directory; paths outside the repository are ignored', async (t) => {
  const root = await repoWith(t, { 'pkg/a.js': 'one\n', 'top.js': 'one\n' })
  const outside = await temp(t)
  const holder = await temp(t)
  await symlink(root, join(holder, 'link'))
  const cwd = join(root, 'pkg')
  const facts = await gitFacts(cwd, {
    authorFiles: ['a.js', join(root, 'top.js'), join(holder, 'link', 'pkg', 'a.js'), join(outside, 'x.js'), '../../escape.js', '', 42, null],
  })
  assert.deepEqual([...facts.priority].sort(), ['pkg/a.js', 'top.js'], 'relative to the cwd (a.js is pkg/a.js), absolute, through the symlink; the outsiders are gone')
})

test('gitFacts through a symlinked cwd still matches the paths the author used under that same symlink', async (t) => {
  const root = await repoWith(t, { 'a.txt': 'one\n', 'b.txt': 'one\n' })
  await put(root, { 'a.txt': 'two\n', 'b.txt': 'two\n' })
  const holder = await temp(t)
  const link = join(holder, 'link')
  await symlink(root, link)
  const facts = await gitFacts(link, { authorFiles: [join(link, 'b.txt')] })
  assert.deepEqual(facts.priority, ['b.txt'])
  assert.equal(facts.diff.shown[0], 'b.txt')
})

test('gitFacts accepts a file called "..name" as inside the repository, not as an escape from it', async (t) => {
  const root = await repoWith(t, { '..hidden': 'one\n' })
  await put(root, { '..hidden': 'two\n' })
  const facts = await gitFacts(root, { authorFiles: ['..hidden'] })
  assert.deepEqual(facts.priority, ['..hidden'])
})

test('gitFacts with no author files has no priority list, and with files that git does not know about it keeps them in the list anyway', async (t) => {
  const root = await repoWith(t)
  assert.deepEqual((await gitFacts(root)).priority, [])
  const facts = await gitFacts(root, { authorFiles: [join(root, 'never-existed.txt')] })
  assert.deepEqual(facts.priority, ['never-existed.txt'])
})

// ------------------------------------------------------------------ gitFacts: budgets

test('gitFacts summarizes a changed lockfile with its +/- counts and does not show it', async (t) => {
  const lines = (prefix, n) => Array.from({ length: n }, (_, i) => `  "${prefix}${i}": ${i},`).join('\n') + '\n'
  const root = await repoWith(t, { 'package-lock.json': lines('old', 4), 'src/app.js': 'one\n' })
  await put(root, { 'package-lock.json': lines('new', 7), 'src/app.js': 'two\n' })
  const facts = await gitFacts(root)
  assert.deepEqual(facts.diff.generated, ['package-lock.json (+7 -4)'])
  assert.deepEqual(facts.diff.shown, ['src/app.js'])
  assert.equal(facts.diff.text.includes('package-lock'), false)
  assert.ok(facts.changedFiles.includes('package-lock.json'), 'but it is still a changed file')
  assert.equal(facts.changedFileCount, 2)
})

test('gitFacts clips a file over its per-file limit and lists the files that did not fit the total', async (t) => {
  const big = (tag) => Array.from({ length: 200 }, (_, i) => `${tag} line ${i} ${'q'.repeat(30)}`).join('\n') + '\n'
  const root = await repoWith(t, { 'a.txt': 'x\n', 'b.txt': 'x\n', 'c.txt': 'x\n', 'd.txt': 'x\n' })
  await put(root, { 'a.txt': big('a'), 'b.txt': big('b'), 'c.txt': big('c'), 'd.txt': big('d') })
  const facts = await gitFacts(root, { maxDiffChars: 3000, perFileDiffChars: 1200, authorFiles: [join(root, 'd.txt')] })
  assert.equal(facts.diff.shown[0], 'd.txt')
  assert.ok(facts.diff.clipped.includes('d.txt'))
  assert.ok(facts.diff.omitted.length >= 1, 'a total of 3000 cannot hold four 1200-character files')
  assert.equal(facts.diff.shown.length + facts.diff.omitted.length, 4)
  assert.ok(facts.diff.text.length <= 3000)
  assert.equal(facts.changedFileCount, 4, 'every changed file is counted, shown or not')
  assert.deepEqual([...facts.changedFiles].sort(), ['a.txt', 'b.txt', 'c.txt', 'd.txt'])
})

test('gitFacts renders at most maxUntracked untracked files and counts the rest as not shown', async (t) => {
  const root = await repoWith(t)
  await put(root, Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`new${i}.txt`, `content ${i}\n`])))
  const facts = await gitFacts(root, { maxUntracked: 3 })
  assert.equal(facts.untracked.length, 7, 'all seven are known and listed')
  assert.equal(facts.untrackedShown, 3)
  assert.equal(facts.diff.shown.length, 3)
  assert.equal(facts.changedFileCount, 7)
})

test('gitFacts renders the untracked files the author created before the others when the cap bites', async (t) => {
  const root = await repoWith(t)
  await put(root, Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`a${i}.txt`, 'x\n'])))
  await put(root, { 'zzz-mine.txt': 'mine\n' })
  const facts = await gitFacts(root, { maxUntracked: 2, authorFiles: [join(root, 'zzz-mine.txt')] })
  assert.ok(facts.diff.shown.includes('zzz-mine.txt'), 'a name that sorts last still gets its diff')
  assert.equal(facts.diff.shown[0], 'zzz-mine.txt')
})

test('gitFacts with maxUntracked 0 renders none of the untracked files but still lists them', async (t) => {
  const root = await repoWith(t)
  await put(root, { 'new.txt': 'x\n' })
  const facts = await gitFacts(root, { maxUntracked: 0 })
  assert.deepEqual(facts.untracked, ['new.txt'])
  assert.equal(facts.untrackedShown, 0)
  assert.deepEqual(facts.diff.shown, [])
})

test('gitFacts counts an untracked file as shown only when it really got a diff (an empty file does, a very large one does not)', async (t) => {
  const root = await repoWith(t)
  await put(root, { 'empty.txt': '', 'huge.txt': 'x'.repeat(250 * 1024), 'ok.txt': 'fine\n' })
  const facts = await gitFacts(root)
  assert.deepEqual([...facts.untracked].sort(), ['empty.txt', 'huge.txt', 'ok.txt'])
  assert.deepEqual(facts.diff.shown, ['empty.txt', 'ok.txt'], 'an empty new file is shown as a header: it exists, and that is the news')
  assert.match(facts.diff.text, /^new file mode 100644$/m)
  assert.equal(facts.untrackedShown, 2)
  assert.equal(facts.untracked.length - facts.untrackedShown, 1, 'the dossier says "1 more untracked file not shown", and that is huge.txt')
})

test('gitFacts leaves a nested repository and a symlink out of the rendered diff without failing', async (t) => {
  const root = await repoWith(t)
  const nested = join(root, 'nested')
  await mkdir(nested)
  git(nested, 'init', '-q')
  await put(nested, { 'n.txt': 'n\n' })
  await symlink('a.txt', join(root, 'link-to-a'))
  await put(root, { 'real.txt': 'r\n' })
  const facts = await gitFacts(root)
  assert.deepEqual([...facts.untracked].sort(), ['link-to-a', 'nested/', 'real.txt'])
  assert.deepEqual(facts.diff.shown, ['real.txt'])
})

test('gitFacts says when the diff was larger than what it captures, and still produces a clipped diff and a fingerprint', async (t) => {
  const root = await repoWith(t, { 'big.txt': 'x\n' })
  await put(root, { 'big.txt': Array.from({ length: 300000 }, (_, i) => `line ${i} ${'y'.repeat(12)}`).join('\n') + '\n' })
  const facts = await gitFacts(root)
  assert.equal(facts.diffTruncated, true)
  assert.deepEqual(facts.diff.shown, ['big.txt'])
  assert.deepEqual(facts.diff.clipped, ['big.txt'])
  assert.ok(facts.diff.text.length <= 5000)
  assert.equal(typeof facts.fingerprint, 'string')
})

test('gitFacts keeps its status, stat and history texts inside their caps', async (t) => {
  const root = await repoWith(t)
  await put(root, Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`dir/untracked-file-with-a-rather-long-name-${i}.txt`, 'x\n'])))
  for (let i = 0; i < 12; i += 1) {
    await put(root, { 'a.txt': `rev ${i}\n` })
    git(root, 'commit', '-q', '-am', `commit number ${i} ${'s'.repeat(400)}`)
  }
  const facts = await gitFacts(root)
  assert.ok(facts.status.length <= 4000)
  assert.ok(facts.stat.length <= 4000)
  assert.ok(facts.recent.length <= 3000)
  assert.equal(facts.untracked.length, 400)
})

test('gitFacts stops when its signal aborts, reporting nothing rather than throwing', async (t) => {
  const root = await repoWith(t)
  const controller = new AbortController()
  controller.abort()
  const facts = await gitFacts(root, { signal: controller.signal })
  assert.deepEqual(facts, { available: false, cwd: root })
})

// ------------------------------------------------------------------ fingerprint

test('the fingerprint of an unchanged work tree is the same every time, from anywhere in it', async (t) => {
  const root = await repoWith(t, { 'pkg/a.js': 'one\n' })
  await put(root, { 'pkg/a.js': 'two\n', 'new.txt': 'n\n' })
  const first = await fingerprint(root)
  assert.match(first, /^[0-9a-f]{40}$/)
  assert.equal(await fingerprint(root), first)
  assert.equal(await fingerprint(join(root, 'pkg')), first, 'a subdirectory is the same work tree')
  assert.equal((await gitFacts(root)).fingerprint, first, 'gitFacts carries the same value')
  assert.equal((await gitFacts(root, { maxDiffChars: 100, maxUntracked: 0 })).fingerprint, first, 'however little of the diff it renders')
})

test('the fingerprint changes when a tracked file is edited, and returns when the edit is undone', async (t) => {
  const root = await repoWith(t)
  const clean = await fingerprint(root)
  await put(root, { 'a.txt': 'edited\n' })
  const edited = await fingerprint(root)
  assert.notEqual(edited, clean)
  await put(root, { 'a.txt': 'edited again\n' })
  assert.notEqual(await fingerprint(root), edited, 'a second edit of the same line')
  await put(root, { 'a.txt': 'one\n' })
  assert.equal(await fingerprint(root), clean, 'the work tree is back where it was')
})

test('the fingerprint changes when a change is staged, even though the content did not change', async (t) => {
  const root = await repoWith(t)
  await put(root, { 'a.txt': 'edited\n' })
  const unstaged = await fingerprint(root)
  git(root, 'add', 'a.txt')
  assert.notEqual(await fingerprint(root), unstaged)
})

test('the fingerprint changes when an untracked file is created, edited (different size) or removed', async (t) => {
  const root = await repoWith(t)
  const clean = await fingerprint(root)
  await put(root, { 'new.txt': 'first\n' })
  const created = await fingerprint(root)
  assert.notEqual(created, clean)
  await put(root, { 'new.txt': 'first and a bit more\n' })
  const edited = await fingerprint(root)
  assert.notEqual(edited, created)
  await put(root, { 'new.txt': 'FIRST AND A BIT MORE\n' })
  await bump(join(root, 'new.txt'), 30)
  assert.notEqual(await fingerprint(root), edited, 'same size, later time')
  await unlink(join(root, 'new.txt'))
  assert.equal(await fingerprint(root), clean)
})

test('the fingerprint changes with a new commit, even when the work tree stays clean', async (t) => {
  const root = await repoWith(t)
  const before = await fingerprint(root)
  git(root, 'commit', '-q', '--allow-empty', '-m', 'empty')
  assert.notEqual(await fingerprint(root), before)
})

test('the fingerprint changes when a file is added to .gitignore, since git then no longer reports it', async (t) => {
  const root = await repoWith(t)
  await put(root, { 'scratch.txt': 'x\n' })
  const before = await fingerprint(root)
  await put(root, { '.gitignore': 'scratch.txt\n' })
  assert.notEqual(await fingerprint(root), before)
})

test('the fingerprint does not move when only files that git ignores change', async (t) => {
  const root = await repoWith(t, { '.gitignore': 'build/\n', 'a.txt': 'a\n' })
  const before = await fingerprint(root)
  await put(root, { 'build/out.js': 'x\n' })
  assert.equal(await fingerprint(root), before)
})

test('the fingerprint of something that is not a repository is undefined', async (t) => {
  assert.equal(await fingerprint(await temp(t)), undefined)
  assert.equal(await fingerprint(join(await temp(t), 'nope')), undefined)
})

test('the fingerprint is undefined, not a value that cannot be compared, when git cannot read the work tree', async (t) => {
  const root = await repoWith(t)
  await put(root, { 'a.txt': 'two\n' })
  await writeFile(join(root, '.git', 'index'), 'this is not an index')
  const facts = await gitFacts(root)
  assert.equal(facts.available, true, 'the repository is found')
  assert.equal(facts.fingerprint, undefined)
  assert.equal(await fingerprint(root), undefined)
})

test('the fingerprint is the same whatever the user configured for diff prefixes, colours and paging', async (t) => {
  const root = await repoWith(t)
  await put(root, { 'a.txt': 'two\n', 'café.txt': 'new\n' })
  const plain = await fingerprint(root)
  for (const [key, value] of [['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['color.ui', 'always'], ['core.quotePath', 'true']]) git(root, 'config', key, value)
  assert.equal(await fingerprint(root), plain)
})
