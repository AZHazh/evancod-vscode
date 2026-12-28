import type { ScreenshotRef, UIMessage } from '../types'
import { base64ToDataUrl, type GalleryImage } from './imageAttachments'

export interface ToolActivityGroup {
  id: string
  type: 'tool_activity_group'
  messages: UIMessage[]
  details?: ImageViewGroup
}

export interface ImageViewGroup {
  id: string
  type: 'image_view_group'
  diagnostic?: boolean
  images: Array<{ label: string; screenshot?: ScreenshotRef; inline?: GalleryImage }>
}

export type ActivityItem = UIMessage | ToolActivityGroup | ImageViewGroup

export function readFilePreviews(result: unknown): GalleryImage[] {
  try {
    const parsed = typeof result === 'string' ? JSON.parse(result) : result
    const previews: unknown = parsed?.metadata?._webviewOnly?.previews
    return Array.isArray(previews) ? previews.flatMap(preview => typeof preview?.base64 === 'string'
      ? [{ src: base64ToDataUrl(preview.base64, preview.mime), name: preview.name || '图片文件' }]
      : []) : []
  } catch { return [] }
}

type CaptureMessage = Extract<UIMessage, { type: 'tool_use' | 'tool_result' }>

// 从后向前选取每轮、每个场景最后的有效结果。重新打开会话时也按同一规则投影。
function visibleScreenshots(messages: UIMessage[]) {
  const selected = new Set<ScreenshotRef>()
  const scenes = new Set<string>()
  const seen = new Set<string>()
  const inputs = new Map(messages.flatMap(message => message.type === 'tool_use'
    ? [[message.toolUseId, message.input] as const] : []))
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.type === 'user_text' || (message.type === 'assistant_text' && message.phase === 'final')) {
      scenes.clear()
      seen.clear()
    }
    if (message.type !== 'tool_use' && message.type !== 'tool_result') continue
    if (!message.screenshots?.length) continue
    const failed = message.type === 'tool_result'
      ? message.isError
      : message.executionStatus === 'failed' || message.executionStatus === 'cancelled' ||
        ('resultError' in message && message.resultError)
    if (failed) continue
    const input = inputs.get(message.toolUseId) as { steps?: Array<{ action?: string }> } | undefined
    for (const image of [...message.screenshots].reverse()) {
      if (image.failure || image.presentation === 'diagnostic') continue
      // 旧版单独截图也标作 passed，缺少内容断言的记录只留在详情。
      if (!image.presentation && Array.isArray(input?.steps) &&
        !input.steps.slice(0, image.step - 1).some(step =>
          ['assertVisible', 'assertText', 'assertCount', 'assertSize', 'assertNoOverflow'].includes(step?.action || '')
        )) continue
      if (image.scene && scenes.has(image.scene)) continue
      if (image.scene) scenes.add(image.scene)
      const key = image.fingerprint || image.id
      if (seen.has(key)) continue
      seen.add(key)
      selected.add(image)
    }
  }
  return selected
}

function captures(message: CaptureMessage) {
  return message.screenshots?.map(screenshot => ({ label: screenshot.label, screenshot })) || []
}

/** 只投影展示，保留原始工具、结果及授权记录；正文和交互始终是分组边界。 */
export function groupToolActivity(messages: UIMessage[]): ActivityItem[] {
  const visible = visibleScreenshots(messages)
  const items: ActivityItem[] = []
  let group: ToolActivityGroup | undefined
  let images: ImageViewGroup | undefined
  const flushImages = () => {
    if (!images) return
    items.push(images)
    images = undefined
    group = undefined
  }
  for (const message of messages) {
    if (message.type === 'permission_request') continue
    if (message.type === 'tool_use' || message.type === 'tool_result') {
      const all = captures(message)
      const captured = all.filter(image => visible.has(image.screenshot))
      const read = message.type === 'tool_use' && message.toolName === 'read_file'
        ? (message.imagePreviews ?? readFilePreviews('result' in message ? message.result : undefined))
          .map(inline => ({ label: inline.name, inline }))
        : []
      if (captured.length || read.length) {
        images ??= { id: `images:${message.id}`, type: 'image_view_group', images: [] }
        images.images.push(...captured, ...read)
      } else {
        flushImages()
      }
      if (!group) {
        group = { id: `activity:${message.id}`, type: 'tool_activity_group', messages: [] }
        items.push(group)
      }
      group.messages.push(message)
      for (const image of all) {
        if (visible.has(image.screenshot)) continue
        group.details ??= {
          id: `details:${group.id}`, type: 'image_view_group', diagnostic: true, images: [],
        }
        if (!group.details.images.some(item => item.screenshot?.id === image.screenshot.id)) {
          group.details.images.push(image)
        }
      }
    } else {
      flushImages()
      group = undefined
      items.push(message)
    }
  }
  flushImages()
  return items
}

/** 仅根据真实工具事件汇总状态；没有结果的历史记录不推断成功。 */
export function summarizeToolActivity(messages: UIMessage[]) {
  const tools = messages.filter(
    (message): message is Extract<UIMessage, { type: 'tool_use' }> => message.type === 'tool_use'
  )
  const results = messages.filter(
    (message): message is Extract<UIMessage, { type: 'tool_result' }> =>
      message.type === 'tool_result'
  )
  const errors = new Set(results.filter(result => result.isError).map(result => result.toolUseId))
  let running = 0
  let cancelled = 0
  for (const tool of tools) {
    if (tool.isPending) running++
    if (
      tool.executionStatus === 'cancelled' ||
      tool.bash?.status === 'cancelled' ||
      tool.notification?.status === 'stopped'
    ) cancelled++
    if (
      tool.bash?.status === 'error' ||
      tool.bash?.status === 'timeout' ||
      tool.executionStatus === 'failed' ||
      tool.notification?.status === 'failed' ||
      ('resultError' in tool && tool.resultError)
    ) {
      errors.add(tool.toolUseId)
    }
  }
  const categories: string[] = []
  const labels: Record<string, string> = {
    read_file: '读取',
    grep: '搜索',
    glob: '搜索',
    edit_file: '编辑',
    write_file: '写入',
    bash: '命令',
    agent: 'Agent',
    image_gen: '图片',
    browser_verify: '页面验证',
    visual_preview: '效果预览',
  }
  for (const tool of tools) {
    const label = labels[tool.toolName] || (tool.toolName.startsWith('task_') ? '任务' : tool.toolName)
    if (!categories.includes(label)) categories.push(label)
  }
  const count = tools.length || new Set(results.map(result => result.toolUseId)).size
  return { count, running, cancelled, errors: errors.size, categories }
}
