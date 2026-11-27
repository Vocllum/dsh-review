// The private copy of the work tree a reviewer runs tests in: exactly what git would commit after `git add -A`,
// as it is on disk now, symlinks and exec bits kept, limits honoured, and nothing ever written outside the
// destination. Real temporary repositories; the one test that needs a hostile file list uses a fake `git`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { snapshotWorktree } from '../../host/snapshot.js'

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
const exists = (path) => lstat(path).then(() => true, () => false)
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function temp(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-review-snap-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function put(root, files) {
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name)
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, content)
  }
}

/** A repository (with one commit of `files`) and an empty destination next to it. */
async function setup(t, files = { 'a.txt': 'one\n' }) {
  const holder = await temp(t)
  const root = join(holder, 'repo')
  const dest = join(holder, 'copy')
  await mkdir(root)
  git(root, 'init', '-q', '-b', 'main')
  await put(root, files)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'initial')
  return { holder, root, dest }
}

/** Every path under `dir` (files, links and directories), relative and sorted; links are not followed. */
async function listing(dir, prefix = '') {
  const out = []
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    out.push(rel)
    if (entry.isDirectory()) out.push(...await listing(dir, rel))
  }
  return out.sort()
}
const filesOnly = async (dir) => {
  const all = await listing(dir)
  const keep = []
  for (const rel of all) { if (!(await lstat(join(dir, rel))).isDirectory()) keep.push(rel) }
  return keep
}

// ------------------------------------------------------------------ what is copied

test('the copy holds the tracked files with their content', async (t) => {
  const { root, dest } = await setup(t, { 'a.txt': 'alpha\n', 'src/deep/b.js': 'export {}\n', 'c.md': '# c\n' })
  const result = await snapshotWorktree(root, dest)
  assert.deepEqual(result, { ok: true, files: 3, bytes: 'alpha\n'.length + 'export {}\n'.length + '# c\n'.length, skippedLarge: 0 })
  assert.deepEqual(await filesOnly(dest), ['a.txt', 'c.md', 'src/deep/b.js'])
  assert.equal(await readFile(join(dest, 'src/deep/b.js'), 'utf8'), 'export {}\n')
})

test('the copy has the content the files have now: edits, staged changes and brand new files, not what HEAD says', async (t) => {
  const { root, dest } = await setup(t, { 'edited.txt': 'old\n', 'staged.txt': 'old\n', 'untouched.txt': 'same\n' })
  await put(root, { 'edited.txt': 'new, unstaged\n', 'staged.txt': 'new, staged\n' })
  git(root, 'add', 'staged.txt')
  await put(root, { 'staged.txt': 'newer than the index\n', 'fresh.txt': 'never committed\n', 'sub/fresh2.txt': 'also new\n' })
  git(root, 'add', 'sub/fresh2.txt')
  await snapshotWorktree(root, dest)
  assert.equal(await readFile(join(dest, 'edited.txt'), 'utf8'), 'new, unstaged\n')
  assert.equal(await readFile(join(dest, 'staged.txt'), 'utf8'), 'newer than the index\n', 'the work tree wins over the index')
  assert.equal(await readFile(join(dest, 'untouched.txt'), 'utf8'), 'same\n')
  assert.equal(await readFile(join(dest, 'fresh.txt'), 'utf8'), 'never committed\n', 'untracked')
  assert.equal(await readFile(join(dest, 'sub/fresh2.txt'), 'utf8'), 'also new\n', 'added but not committed')
})

test('files deleted from the work tree are not in the copy, though git still tracks them', async (t) => {
  const { root, dest } = await setup(t, { 'keep.txt': 'k\n', 'gone.txt': 'g\n', 'dir/also-gone.txt': 'g\n' })
  await unlink(join(root, 'gone.txt'))
  await rm(join(root, 'dir'), { recursive: true })
  const result = await snapshotWorktree(root, dest)
  assert.equal(result.ok, true)
  assert.deepEqual(await filesOnly(dest), ['keep.txt'])
  assert.equal(result.files, 1)
})

test('files git ignores and the .git directory are not copied, so dependency folders stay out', async (t) => {
  const { root, dest } = await setup(t, { '.gitignore': 'node_modules/\n*.log\nbuild/\n', 'src/a.js': 'x\n' })
  await put(root, { 'node_modules/dep/index.js': 'x\n', 'debug.log': 'x\n', 'build/out.js': 'x\n', 'src/trace.log': 'x\n', 'notes.txt': 'kept\n' })
  const result = await snapshotWorktree(root, dest)
  assert.equal(result.ok, true)
  assert.deepEqual(await filesOnly(dest), ['.gitignore', 'notes.txt', 'src/a.js'])
  assert.equal(await exists(join(dest, '.git')), false)
  assert.equal(await exists(join(dest, 'node_modules')), false)
})

test('an empty repository gives an empty, successful copy', async (t) => {
  const holder = await temp(t)
  const root = join(holder, 'repo')
  await mkdir(root)
  git(root, 'init', '-q', '-b', 'main')
  const result = await snapshotWorktree(root, join(holder, 'copy'))
  assert.deepEqual(result, { ok: true, files: 0, bytes: 0, skippedLarge: 0 })
  assert.deepEqual(await listing(join(holder, 'copy')), [])
})

test('a repository with no commits yet is copied from the index and the untracked files', async (t) => {
  const holder = await temp(t)
  const root = join(holder, 'repo')
  await mkdir(root)
  git(root, 'init', '-q', '-b', 'main')
  await put(root, { 'added.txt': 'a\n', 'loose.txt': 'l\n' })
  git(root, 'add', 'added.txt')
  const result = await snapshotWorktree(root, join(holder, 'copy'))
  assert.equal(result.ok, true)
  assert.deepEqual(await filesOnly(join(holder, 'copy')), ['added.txt', 'loose.txt'])
})

test('a file in a conflicted merge is copied once, with its conflict markers', async (t) => {
  const { root, dest } = await setup(t, { 'a.txt': 'base\n', 'b.txt': 'base\n' })
  git(root, 'checkout', '-q', '-b', 'side')
  await put(root, { 'a.txt': 'side\n' })
  git(root, 'commit', '-q', '-am', 'side')
  git(root, 'checkout', '-q', 'main')
  await put(root, { 'a.txt': 'main\n' })
  git(root, 'commit', '-q', '-am', 'main')
  assert.throws(() => git(root, 'merge', 'side'))
  const result = await snapshotWorktree(root, dest)
  assert.equal(result.ok, true)
  assert.equal(result.files, 2, 'git lists a conflicted path under three index stages; it is one file')
  assert.match(await readFile(join(dest, 'a.txt'), 'utf8'), /<<<<<<< /)
})

test('names with spaces, unicode, quotes, a leading dash and even a newline are copied under the same name', async (t) => {
  const names = ['with space.txt', 'café.txt', '文档/说明.md', '-dash.txt', '--also-dash.txt', 'quote"d.txt', "apostrophe's.txt", 'tab\there.txt', 'new\nline.txt', 'dir with space/inner file.txt']
  const { root, dest } = await setup(t, { 'seed.txt': 's\n' })
  await put(root, Object.fromEntries(names.map((name) => [name, `content of ${JSON.stringify(name)}\n`])))
  const result = await snapshotWorktree(root, dest)
  assert.deepEqual(result, { ok: true, files: names.length + 1, bytes: result.bytes, skippedLarge: 0 })
  for (const name of names) assert.equal(await readFile(join(dest, name), 'utf8'), `content of ${JSON.stringify(name)}\n`, name)
})

test('a file whose name merely starts with two dots is copied: it is not an escape from the destination', async (t) => {
  const { root, dest } = await setup(t, { '..hidden': 'dots\n', 'dir/..also': 'dots\n' })
  const result = await snapshotWorktree(root, dest)
  assert.equal(result.ok, true)
  assert.equal(await readFile(join(dest, '..hidden'), 'utf8'), 'dots\n')
  assert.equal(await readFile(join(dest, 'dir/..also'), 'utf8'), 'dots\n')
})

test('a work tree with more files than the copy batches are wide is copied completely', async (t) => {
  const files = Object.fromEntries(Array.from({ length: 230 }, (_, i) => [`d${i % 7}/e${i % 3}/f${i}.txt`, `file ${i}\n`]))
  const { root, dest } = await setup(t, files)
  const result = await snapshotWorktree(root, dest)
  assert.equal(result.ok, true)
  assert.equal(result.files, 230)
  assert.equal((await filesOnly(dest)).length, 230)
  for (const i of [0, 77, 229]) assert.equal(await readFile(join(dest, `d${i % 7}/e${i % 3}/f${i}.txt`), 'utf8'), `file ${i}\n`)
})

test('a nested repository and a directory of untracked files are handled without failing the copy', async (t) => {
  const { root, dest } = await setup(t)
  const nested = join(root, 'vendor', 'lib')
  await mkdir(nested, { recursive: true })
  git(nested, 'init', '-q')
  await put(nested, { 'inner.txt': 'inner\n' })
  await put(root, { 'plain/x.txt': 'x\n' })
  const result = await snapshotWorktree(root, dest)
  assert.equal(result.ok, true, 'git lists a nested repository as a directory; it is skipped, the rest is copied')
  assert.equal(await readFile(join(dest, 'plain/x.txt'), 'utf8'), 'x\n')
  assert.equal(await exists(join(dest, 'vendor/lib/inner.txt')), false)
})

// ------------------------------------------------------------------ symlinks and modes

test('symlinks are copied as symlinks, with the target they had: relative, absolute and dangling', async (t) => {
  const { holder, root, dest } = await setup(t, { 'a.txt': 'one\n', 'real/data.txt': 'd\n' })
  const outside = join(holder, 'outside.txt')
  await writeFile(outside, 'outside\n')
  await symlink('a.txt', join(root, 'link-rel'))
  await symlink(outside, join(root, 'link-abs'))
  await symlink('nowhere/at/all', join(root, 'link-dangling'))
  await symlink('real', join(root, 'link-dir'))
  git(root, 'add', 'link-rel')
  const result = await snapshotWorktree(root, dest)
  assert.equal(result.ok, true)
  for (const [name, target] of [['link-rel', 'a.txt'], ['link-abs', outside], ['link-dangling', 'nowhere/at/all'], ['link-dir', 'real']]) {
    assert.equal((await lstat(join(dest, name))).isSymbolicLink(), true, `${name} is still a link`)
    assert.equal(await readlink(join(dest, name)), target, `${name} keeps its target`)
  }
  assert.equal(result.files, 2 + 4, 'links count as files...')
  assert.equal(result.bytes, 'one\n'.length + 'd\n'.length, '...and add no bytes')
})

test('a symlink to a directory is not followed: the directory behind it is not copied through it', async (t) => {
  const { holder, root, dest } = await setup(t)
  const shared = join(holder, 'shared')
  await put(shared, { 'big.bin': 'x'.repeat(1000), 'sub/y.txt': 'y\n' })
  await symlink(shared, join(root, 'node_modules'))
  const result = await snapshotWorktree(root, dest)
  assert.equal(result.ok, true)
  assert.equal((await lstat(join(dest, 'node_modules'))).isSymbolicLink(), true)
  assert.equal(result.bytes, 'one\n'.length)
  assert.deepEqual(await listing(shared), ['big.bin', 'sub', 'sub/y.txt'], 'nothing was written into the target of the link')
})

test('the exec bit is kept, and a plain file stays plain', async (t) => {
  const { root, dest } = await setup(t, { 'run.sh': '#!/bin/sh\necho hi\n', 'data.txt': 'd\n', 'bin/tool': '#!/bin/sh\n' })
  await chmod(join(root, 'run.sh'), 0o755)
  await chmod(join(root, 'bin/tool'), 0o700)
  await put(root, { 'fresh.sh': '#!/bin/sh\n' })
  await chmod(join(root, 'fresh.sh'), 0o755)
  await snapshotWorktree(root, dest)
  const mode = async (name) => (await stat(join(dest, name))).mode & 0o777
  assert.equal(await mode('run.sh'), 0o755)
  assert.equal(await mode('bin/tool'), 0o700)
  assert.equal(await mode('fresh.sh'), 0o755, 'untracked files too')
  assert.equal((await mode('data.txt')) & 0o111, 0)
})

// ------------------------------------------------------------------ limits

test('files over maxFileBytes are skipped and counted, the others are copied', async (t) => {
  const { root, dest } = await setup(t, { 'small.txt': 'small\n', 'edge.txt': 'x'.repeat(100), 'big.bin': 'y'.repeat(101), 'bigger.bin': 'z'.repeat(5000) })
  await put(root, { 'untracked-big.bin': 'u'.repeat(500) })
  const result = await snapshotWorktree(root, dest, { maxFileBytes: 100 })
  assert.deepEqual(result, { ok: true, files: 2, bytes: 'small\n'.length + 100, skippedLarge: 3 })
  assert.deepEqual(await filesOnly(dest), ['edge.txt', 'small.txt'], 'a file of exactly the limit is copied')
})

test('a work tree with more files than maxFiles is refused, and nothing is written', async (t) => {
  const { root, dest } = await setup(t, Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}.txt`, 'x\n'])))
  const refused = await snapshotWorktree(root, dest, { maxFiles: 9 })
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /too many files \(10 > 9\)/)
  assert.equal(await exists(dest), false, 'not even the destination directory was created')
  assert.equal((await snapshotWorktree(root, dest, { maxFiles: 10 })).ok, true, 'exactly at the limit is fine')
})

test('maxFiles counts untracked files too', async (t) => {
  const { root, dest } = await setup(t, { 'a.txt': 'x\n' })
  await put(root, { 'u1.txt': 'x\n', 'u2.txt': 'x\n' })
  const refused = await snapshotWorktree(root, dest, { maxFiles: 2 })
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /too many files \(3 > 2\)/)
})

test('a work tree over maxBytes is refused with its size in the reason, and nothing is written', async (t) => {
  const mib = 1024 * 1024
  const { root, dest } = await setup(t, { 'a.bin': 'a'.repeat(mib), 'b.bin': 'b'.repeat(mib), 'c.bin': 'c'.repeat(mib) })
  const refused = await snapshotWorktree(root, dest, { maxBytes: 2 * mib })
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /too large to copy \(3 MiB > 2 MiB\)/)
  assert.equal(await exists(dest), false)
  assert.equal((await snapshotWorktree(root, dest, { maxBytes: 3 * mib })).ok, true, 'exactly at the limit is fine')
})

test('skipped files do not count toward maxBytes', async (t) => {
  const { root, dest } = await setup(t, { 'small.txt': 's\n', 'huge.bin': 'h'.repeat(10000) })
  const result = await snapshotWorktree(root, dest, { maxBytes: 100, maxFileBytes: 1000 })
  assert.equal(result.ok, true)
  assert.equal(result.skippedLarge, 1)
})

test('the default limits let an ordinary project through, including a file of a few MiB', async (t) => {
  const { root, dest } = await setup(t, { 'a.txt': 'x\n', 'data.bin': 'd'.repeat(3 * 1024 * 1024) })
  const result = await snapshotWorktree(root, dest)
  assert.equal(result.ok, true)
  assert.equal(result.skippedLarge, 0)
})

// ------------------------------------------------------------------ refusals

test('a directory that is not a repository is refused, and nothing is written', async (t) => {
  const holder = await temp(t)
  await put(holder, { 'plain/a.txt': 'x\n' })
  const dest = join(holder, 'copy')
  const result = await snapshotWorktree(join(holder, 'plain'), dest)
  assert.equal(result.ok, false)
  assert.match(result.reason, /could not list the files git knows about/)
  assert.equal(await exists(dest), false)
})

test('a root that does not exist is refused, not thrown', async (t) => {
  const holder = await temp(t)
  const result = await snapshotWorktree(join(holder, 'missing'), join(holder, 'copy'))
  assert.equal(result.ok, false)
  assert.equal(await exists(join(holder, 'copy')), false)
})

test('a failure while copying is reported with its code instead of thrown', async (t) => {
  const { holder, root, dest } = await setup(t, { 'a.txt': 'x\n' })
  await symlink('a.txt', join(root, 'link'))
  await mkdir(dest)
  await writeFile(join(dest, 'link'), 'in the way')
  const result = await snapshotWorktree(root, dest)
  assert.equal(result.ok, false)
  assert.match(result.reason, /^copy failed: EEXIST$/)
  assert.equal(await readFile(join(holder, 'repo', 'a.txt'), 'utf8'), 'x\n', 'the source is untouched')
})

test('a file that cannot be read fails the copy with a reason, and the source stays as it was', { skip: process.getuid?.() === 0 && 'root can read everything' }, async (t) => {
  const { root, dest } = await setup(t, { 'a.txt': 'x\n', 'secret.txt': 's\n' })
  await chmod(join(root, 'secret.txt'), 0)
  const result = await snapshotWorktree(root, dest)
  assert.equal(result.ok, false)
  assert.match(result.reason, /^copy failed: EACCES$/)
})

// ------------------------------------------------------------------ never outside the destination

test('names that could climb out of the destination are never written, whatever git lists', async (t) => {
  const holder = await temp(t)
  const root = join(holder, 'repo')
  const dest = join(holder, 'deep', 'copy')
  await put(root, { 'ok.txt': 'ok\n', 'sub/ok2.txt': 'ok2\n' })
  await put(holder, { 'outside.txt': 'precious\n' })
  const absolute = join(holder, 'absolute-target.txt')
  await writeFile(absolute, 'precious too\n')

  // A fake `git` that lists hostile names; real git never would, which is why this needs a fake.
  const bin = join(holder, 'bin')
  await mkdir(bin)
  const hostile = ['../outside.txt', absolute, 'sub/../../outside.txt', 'sub/../ok.txt', '..', '.', 'ok.txt', 'sub/ok2.txt', '../../etc/passwd']
  await writeFile(join(bin, 'git'), `#!/bin/sh\nprintf '%s\\0' ${hostile.map((name) => `'${name}'`).join(' ')}\n`, { mode: 0o755 })
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  let result
  try { result = await snapshotWorktree(root, dest) } finally { process.env.PATH = path }

  assert.equal(result.ok, true)
  assert.deepEqual(await filesOnly(dest), ['ok.txt', 'sub/ok2.txt'], 'only the harmless names were copied')
  assert.equal(result.files, 2)
  assert.equal(await readFile(join(holder, 'outside.txt'), 'utf8'), 'precious\n')
  assert.equal(await readFile(absolute, 'utf8'), 'precious too\n')
  assert.deepEqual(await readdir(join(holder, 'deep')), ['copy'], 'nothing next to the destination')
  assert.equal(await exists(join(holder, 'etc')), false)
})

test('a repository is never modified by taking a copy of it', async (t) => {
  const { root, dest } = await setup(t, { 'a.txt': 'x\n' })
  await put(root, { 'u.txt': 'u\n' })
  const before = git(root, 'status', '--porcelain=v2', '--branch') + await readFile(join(root, '.git', 'index'), 'hex')
  await snapshotWorktree(root, dest)
  assert.equal(git(root, 'status', '--porcelain=v2', '--branch') + await readFile(join(root, '.git', 'index'), 'hex'), before)
  assert.deepEqual(await filesOnly(root).then((all) => all.filter((rel) => !rel.startsWith('.git/'))), ['a.txt', 'u.txt'])
})

// ------------------------------------------------------------------ the signal

test('an already aborted signal copies nothing', async (t) => {
  const { root, dest } = await setup(t)
  const controller = new AbortController()
  controller.abort()
  const outcome = await snapshotWorktree(root, dest, { signal: controller.signal }).then((value) => ({ value }), (error) => ({ error }))
  assert.ok(outcome.error !== undefined || outcome.value.ok === false, 'it refuses or it throws; it does not succeed')
  assert.equal(await exists(dest), false)
})

test('a signal that aborts in the middle of the copy rejects, and nothing is written after the rejection', async (t) => {
  const { root, dest } = await setup(t, Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`dir${i % 4}/f${i}.txt`, `file ${i}\n`])))
  const controller = new AbortController()
  const signal = controller.signal
  const reason = new Error('stop the copy')
  let calls = 0
  const original = signal.throwIfAborted.bind(signal)
  // The copy checks the signal before each file. Abort on the fifth check, so four copies are already under way.
  signal.throwIfAborted = () => {
    calls += 1
    if (calls === 5) controller.abort(reason)
    original()
  }
  await assert.rejects(snapshotWorktree(root, dest, { signal }), (error) => error === reason)
  const atRejection = (await filesOnly(dest)).length
  await sleep(200)
  const later = (await filesOnly(dest)).length
  assert.equal(later, atRejection, 'every copy that had started finished before the failure was reported; none starts or finishes after')
  assert.ok(later < 120, 'and the rest was never copied')
  assert.ok(calls < 120, 'the batches after the abort never ran')
})

test('a signal that never aborts changes nothing', async (t) => {
  const { root, dest } = await setup(t, { 'a.txt': 'x\n', 'b.txt': 'y\n' })
  const result = await snapshotWorktree(root, dest, { signal: new AbortController().signal })
  assert.equal(result.ok, true)
  assert.equal(result.files, 2)
})
