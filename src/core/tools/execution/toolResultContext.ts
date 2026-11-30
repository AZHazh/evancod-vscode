import * as crypto from 'crypto'
import * as fs from 'fs/promises'
import * as path from 'path'
import * as os from 'os'
import type { Message } from '../../../types'

const MAX_INLINE_RESULT_BYTES = 24 * 1024
const HEAD_PREVIEW_CHARS = 4_500
const TAIL_PREVIEW_CHARS = 1_500

export interface ContextToolResult {
  content: string
  archivedPath?: string
  originalBytes: number
}

export function getToolResultArchiveDirectory(cwd: string, sessionId?: string, storageRoot?: string): string {
  const scope = crypto.createHash('sha256').update(sessionId || cwd).digest('hex')
  return path.join(storageRoot || os.tmpdir(), 'evancod-tool-results', scope)
}

/**
 * 将超长工具结果完整归档，只把可恢复的头尾预览送回模型。
 * 所有环境都保存原文；归档失败则明确报错，避免撑爆上下文或静默丢失数据。
 */
export async function prepareToolResultForContext(
  cwd: string,
  toolUseId: string,
  toolName: string,
  content: string,
  archiveDirectory = getToolResultArchiveDirectory(cwd)
): Promise<ContextToolResult> {
  const originalBytes = Buffer.byteLength(content, 'utf8')
  if (originalBytes <= MAX_INLINE_RESULT_BYTES) {
    return { content, originalBytes }
  }

  const safeId = toolUseId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100) || 'result'
  const digest = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16)
  const archiveId = `${safeId}-${digest}.txt`
  const absolutePath = path.join(archiveDirectory, archiveId)
  await fs.mkdir(archiveDirectory, { recursive: true })
  await fs.writeFile(absolutePath, content, 'utf8')

  const head = content.slice(0, HEAD_PREVIEW_CHARS)
  const tail = content.slice(-TAIL_PREVIEW_CHARS)
  const errorPattern = /error|failed|exception|错误|失败/gi
  const errorSnippets: string[] = []
  let match: RegExpExecArray | null
  while (errorSnippets.length < 5 && (match = errorPattern.exec(content))) {
    errorSnippets.push(content.slice(Math.max(0, match.index - 80), match.index + 220))
  }
  const errors = errorSnippets.join('\n')
  const bounded = [
    `[${toolName} 结果过长：${originalBytes} 字节；以下仅展示头尾预览。]`,
    `完整原文已归档，archive_id: ${archiveId}（SHA-256: ${digest}）。`,
    '需要更多内容时使用 read_tool_result，传 archive_id、offset、limit 分段读取，不要重新执行原工具。',
    '',
    '--- 结果开头 ---',
    head,
    '--- 错误线索（如有）---',
    errors,
    '',
    '--- 中间内容已省略，可从归档文件读取 ---',
    '',
    '--- 结果结尾 ---',
    tail,
  ].join('\n')

  return { content: bounded, archivedPath: absolutePath, originalBytes }
}

/** 迁移旧会话中的巨型结果，只处理副本，checkpoint 成功前不改原历史。 */
export async function archiveToolResults(
  messages: Message[], cwd: string, archiveDirectory?: string
): Promise<Message[]> {
  const result = structuredClone(messages)
  for (const message of result) {
    if (message.role !== 'tool') continue
    const blockText = message.contentBlocks?.filter(block => block.type === 'text')
      .map(block => block.text || '').join('\n') || ''
    // OpenAI 工具消息使用 content，Anthropic 优先使用 blocks；两条路径都要限量。
    const text = blockText && blockText !== message.content
      ? [message.content, blockText].filter(Boolean).join('\n') : message.content || blockText
    const prepared = await prepareToolResultForContext(
      cwd, message.toolCallId || message.id, message.toolName || 'tool', text, archiveDirectory
    )
    if (!prepared.archivedPath) continue
    message.content = prepared.content
    if (message.contentBlocks?.length) {
      message.contentBlocks = [
        { type: 'text', text: prepared.content },
        ...message.contentBlocks.filter(block => block.type !== 'text'),
      ]
    }
  }
  return result
}
