// A private, writable copy of the work tree for the reviewer.
//
// The project itself is read-only to the reviewer (see containment.js), but the
// best evidence a reviewer can produce is "I ran the tests on the changed code".
// Tests habitually write caches and build output next to the sources, so the
// reviewer runs them here instead. The copy is exactly what git would commit
// if you said `git add -A`: tracked files plus untracked files that are not
// ignored. Dependency folders (node_modules, .venv, target…) are ignored by
// git and therefore not copied; the reviewer symlinks them when it needs them.

import { copyFile, lstat, mkdir, readlink, symlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { runGit } from './git.js'

const MiB = 1024 * 1024

/**
 * Run `work` over `items`, `size` at a time. When one of them fails, the others of its batch are
 * still allowed to finish before the failure is thrown, so nothing keeps writing into the
 * destination after the caller has been told it failed (and may be deleting it).
 */
async function inBatches(items, size, work) {
  for (let i = 0; i < items.length; i += size) {
    const settled = await Promise.allSettled(items.slice(i, i + size).map(work))
    const failed = settled.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
  }
}

/**
 * @param {string} root repository top level (read-only source)
 * @param {string} dest empty directory the copy is written into
 * @param {{ maxBytes?: number, maxFiles?: number, maxFileBytes?: number, signal?: AbortSignal }} [limits]
 * @returns {Promise<{ ok: true, files: number, bytes: number, skippedLarge: number } | { ok: false, reason: string }>}
 */
export async function snapshotWorktree(root, dest, limits = {}) {
  const { maxBytes = 150 * MiB, maxFiles = 20000, maxFileBytes = 5 * MiB, signal } = limits
  const listed = await runGit(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root, signal, timeoutMs: 15000, maxBuffer: 32 * MiB,
  })
  if (!listed.ok || listed.truncated) return { ok: false, reason: 'could not list the files git knows about' }
  const names = [...new Set(listed.stdout.split('\0').filter(Boolean))]
  if (names.length > maxFiles) return { ok: false, reason: `too many files (${names.length} > ${maxFiles})` }

  const target = resolve(dest)
  const entries = []
  let bytes = 0
  let skippedLarge = 0
  await inBatches(names, 64, async (name) => {
    if (isAbsolute(name) || name.split(/[\\/]/).includes('..')) return
    const from = join(root, name)
    const to = resolve(target, name)
    const rel = relative(target, to)
    if (rel === '' || rel.split(sep)[0] === '..' || isAbsolute(rel)) return
    let info
    try { info = await lstat(from) } catch { return } // deleted but still tracked: absent from the work tree too
    if (info.isSymbolicLink()) entries.push({ from, to, link: true, size: 0 })
    else if (info.isFile()) {
      if (info.size > maxFileBytes) { skippedLarge += 1; return }
      bytes += info.size
      entries.push({ from, to, link: false, size: info.size })
    }
  })
  if (bytes > maxBytes) return { ok: false, reason: `work tree is too large to copy (${Math.round(bytes / MiB)} MiB > ${Math.round(maxBytes / MiB)} MiB)` }

  try {
    await mkdir(target, { recursive: true })
    await inBatches(entries, 32, async (entry) => {
      signal?.throwIfAborted()
      await mkdir(dirname(entry.to), { recursive: true })
      if (entry.link) await symlink(await readlink(entry.from), entry.to)
      else await copyFile(entry.from, entry.to)
    })
  } catch (error) {
    if (signal?.aborted) throw error
    return { ok: false, reason: `copy failed: ${error?.code ?? error?.message ?? error}` }
  }
  return { ok: true, files: entries.length, bytes, skippedLarge }
}
