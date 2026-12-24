import type { UIMessage } from '../types'

export interface FileChange {
  path: string
  kind: 'created' | 'edited' | 'copied' | 'moved' | 'deleted'
  line?: number
  counts?: { added: number; removed: number }
}

const fileTools = new Set([
  'edit_file', 'write_file', 'notebook_edit', 'copy_file', 'move_file', 'delete_file',
])

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function readFileChange(toolName: string, content: unknown) {
  let result = content
  if (typeof content === 'string') {
    try {
      result = JSON.parse(content)
    } catch {
      return undefined
    }
  }
  const record = asRecord(result)
  const metadata = asRecord(record?.metadata)
  if (record?.success !== true || !metadata || metadata.changed === false) return undefined
  if (metadata.type === 'directory') return undefined

  let kind: FileChange['kind'] = 'edited'
  let fallbackPath = metadata.path ?? metadata.file_path ?? metadata.filePath
  switch (toolName) {
    case 'write_file':
      if (metadata.action === 'created') kind = 'created'
      break
    case 'copy_file':
      kind = 'copied'
      fallbackPath = metadata.destination
      break
    case 'move_file':
      kind = 'moved'
      fallbackPath = metadata.destination
      break
    case 'delete_file':
      kind = 'deleted'
      break
  }
  const path = metadata.absolutePath ?? fallbackPath
  if (typeof path !== 'string' || !path) return undefined

  const change: FileChange = { path, kind }
  const lines = asRecord(metadata.lineChanges)
  if (typeof lines?.added === 'number' && typeof lines?.removed === 'number') {
    change.counts = { added: lines.added, removed: lines.removed }
    if (typeof lines.line === 'number') change.line = lines.line
  }
  const source = metadata.sourcePath ?? metadata.source
  return { change, source: kind === 'moved' && typeof source === 'string' ? source : undefined }
}

function pathKey(path: string): string {
  return /^(?:[a-z]:[/\\]|\\\\)/i.test(path) ? path.replace(/\\/g, '/').toLowerCase() : path
}

export function collectFileChangesByAnswer(
  messages: UIMessage[],
  finalAnswerIds: ReadonlySet<string>
): Map<string, FileChange[]> {
  const changesByAnswer = new Map<string, FileChange[]>()
  const tools = new Map<string, string>()
  const changes = new Map<string, FileChange>()

  for (const message of messages) {
    if (finalAnswerIds.has(message.id)) {
      if (changes.size) changesByAnswer.set(message.id, [...changes.values()])
      tools.clear()
      changes.clear()
    } else if (message.type === 'user_text' && !message.steering) {
      tools.clear()
      changes.clear()
    } else if (message.type === 'tool_use' && fileTools.has(message.toolName)) {
      tools.set(message.toolUseId, message.toolName)
    } else if (message.type === 'tool_result' && !message.isError) {
      const tool = tools.get(message.toolUseId)
      if (!tool) continue
      tools.delete(message.toolUseId)
      const entry = readFileChange(tool, message.content)
      if (!entry) continue

      const { change, source } = entry
      if (source) changes.delete(pathKey(source))
      const key = pathKey(change.path)
      const previous = changes.get(key)
      if (change.kind === 'edited' && previous && previous.kind !== 'deleted') {
        change.kind = previous.kind
        change.counts = previous.counts && change.counts && {
          added: previous.counts.added + change.counts.added,
          removed: previous.counts.removed + change.counts.removed,
        }
      }
      changes.set(key, change)
    }
  }
  return changesByAnswer
}
