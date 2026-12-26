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

function mergeFileChange(changes: Map<string, FileChange>, incoming: FileChange) {
  const key = pathKey(incoming.path)
  const previous = changes.get(key)
  const change = { ...incoming }
  if (change.kind === 'edited' && previous && previous.kind !== 'deleted') {
    change.kind = previous.kind
    change.counts = previous.counts && change.counts && {
      added: previous.counts.added + change.counts.added,
      removed: previous.counts.removed + change.counts.removed,
    }
  }
  changes.set(key, change)
}

export function collectFileChangesByAnswer(
  messages: UIMessage[],
  finalAnswerIds: ReadonlySet<string>
): Map<string, FileChange[]> {
  const roundsByAnswer = new Map<string, Map<string, FileChange>>()
  const roundsByTool = new Map<string, Map<string, FileChange>>()
  const results = new Map<string, Extract<UIMessage, { type: 'tool_result' }>>()
  for (const message of messages) {
    if (message.type === 'tool_result') results.set(message.toolUseId, message)
  }

  let changes = new Map<string, FileChange>()
  for (const message of messages) {
    if (finalAnswerIds.has(message.id)) {
      roundsByAnswer.set(message.id, changes)
      changes = new Map()
    } else if (message.type === 'user_text' && !message.steering) {
      changes = new Map()
    } else if (message.type === 'tool_use') {
      // 后台子 Agent 可能在下一轮开始后才调用工具，变更仍归入发起它的轮次。
      const target = (message.parentToolUseId && roundsByTool.get(message.parentToolUseId)) || changes
      roundsByTool.set(message.toolUseId, target)
      const result = results.get(message.toolUseId)
      const direct = result && !result.isError && fileTools.has(message.toolName)
        ? readFileChange(message.toolName, result.content)
        : undefined
      const directPath = direct && pathKey(direct.change.path)
      const sourcePath = direct?.source && pathKey(direct.source)
      for (const change of message.workspaceFileChanges || []) {
        const key = pathKey(change.path)
        if (key !== directPath && key !== sourcePath) mergeFileChange(target, change)
      }
      if (direct) {
        if (sourcePath) target.delete(sourcePath)
        mergeFileChange(target, direct.change)
      }
    }
  }
  const changesByAnswer = new Map<string, FileChange[]>()
  for (const [id, round] of roundsByAnswer) {
    if (round.size) changesByAnswer.set(id, [...round.values()])
  }
  return changesByAnswer
}
