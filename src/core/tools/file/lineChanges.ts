import { diffLines } from 'diff'

export const MAX_LINE_DIFF_SIZE = 1024 * 1024

export function getLineChanges(before: string, after: string) {
  if (before.length + after.length > MAX_LINE_DIFF_SIZE || /\0/.test(before) || /\0/.test(after)) {
    return undefined
  }
  const changes = diffLines(before, after, { timeout: 40 })
  if (!changes) return undefined

  let added = 0
  let removed = 0
  let line: number | undefined
  let currentLine = 1
  for (const change of changes) {
    if (change.added || change.removed) line ??= currentLine
    if (change.added) added += change.count
    if (change.removed) removed += change.count
    else currentLine += change.count
  }
  return { added, removed, line }
}
