import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import type { WorkspaceFileChange } from '../../../types'
import { mapLimit } from '../../../utils/concurrency'

interface WorkspaceSnapshot {
  files: Map<string, string>
  unreadable: Set<string>
}

async function snapshotWorkspace(root: string): Promise<WorkspaceSnapshot> {
  const files = new Map<string, string>()
  const unreadable = new Set<string>()
  const performanceLog = path.join(root, '.evancod', 'performance.log')
  let entries = [{ filename: root, directory: true }]
  function handleError(filename: string, error: unknown) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') unreadable.add(filename)
  }

  while (entries.length) {
    const batch = entries
    entries = []
    await mapLimit(batch, 32, async ({ filename, directory }) => {
      try {
        if (directory) {
          for (const entry of await readdir(filename, { withFileTypes: true })) {
            // Git 管理数据不属于工作区文件，即使仓库嵌套在另一个仓库里。
            if (entry.name.toLowerCase() === '.git') continue
            const entryPath = path.join(filename, entry.name)
            if (entryPath === performanceLog) continue
            if (entry.isDirectory() || entry.isFile() || entry.isSymbolicLink()) {
              entries.push({ filename: entryPath, directory: entry.isDirectory() })
            }
          }
        } else {
          // 使用 lstat，记录符号链接本身的变化，不遍历其目标。
          const stat = await lstat(filename, { bigint: true })
          if (stat.isFile() || stat.isSymbolicLink()) {
            files.set(filename, `${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`)
          }
        }
      } catch (error) {
        handleError(filename, error)
      }
    })
  }
  return { files, unreadable }
}

export async function trackWorkspaceFileChanges(
  cwd: string
): Promise<() => Promise<WorkspaceFileChange[]>> {
  const root = path.resolve(cwd)
  const before = await snapshotWorkspace(root)

  return async () => {
    const after = await snapshotWorkspace(root)
    const unreadable = [...before.unreadable, ...after.unreadable]
    const changes: WorkspaceFileChange[] = []
    for (const filename of new Set([...before.files.keys(), ...after.files.keys()])) {
      const previous = before.files.get(filename)
      const current = after.files.get(filename)
      if (previous === current) continue
      if (unreadable.some(directory =>
        filename === directory || filename.startsWith(directory + path.sep)
      )) continue
      changes.push({
        path: filename,
        kind: current === undefined ? 'deleted' : previous === undefined ? 'created' : 'edited',
      })
    }
    return changes.sort((a, b) => a.path.localeCompare(b.path))
  }
}
