import type { ContentBlock, Message, Provider } from '../../../types'
import { estimateImageTokens } from '../../../services/context/ContextBudgetManager'
import { resizeScreenshot, ScreenshotStorage } from './ScreenshotStorage'

const MAX_IMAGES = 4
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

export function supportsScreenshotVision(provider: Provider, model: string): boolean {
  const capabilities = provider.modelCapabilities?.[model] || []
  if (capabilities.includes('vision')) return true
  return (
    provider.apiFormat !== 'openai_image' &&
    !capabilities.includes('text_only') &&
    !/^(?:gpt-3\.5|text-|deepseek-(?:chat|reasoner)|claude-2)/i.test(model)
  )
}

export async function prepareScreenshotVision(
  messages: Message[],
  pending: ReadonlySet<string>,
  storage: ScreenshotStorage,
  tokens: number,
  supported: boolean,
  signal: AbortSignal
): Promise<{ messages: Message[]; sent: string[] }> {
  if (!pending.size) return { messages, sent: [] }
  const sources = messages.filter(message => pending.has(message.id) && message.screenshots?.length)
  const candidates = sources.flatMap(message =>
    (message.screenshots || []).map((shot, index) => ({ message, shot, index }))
  )
  // 先挑失败现场，再按原有步骤顺序组装；每个结果保留自己的工具调用 ID。
  candidates.sort(
    (left, right) => Number(Boolean(right.shot.failure)) - Number(Boolean(left.shot.failure))
  )
  const selected = new Map<string, Map<number, ContentBlock>>()
  const sent: string[] = []
  let bytes = MAX_IMAGE_BYTES
  if (supported)
    for (const { message, shot, index } of candidates) {
      if (sent.length >= MAX_IMAGES || tokens < 256 || bytes <= 0) break
      signal.throwIfAborted()
      try {
        const original = await storage.read(shot.id)
        for (const size of [1600, 960, 640]) {
          const png = await resizeScreenshot(original, size)
          if (png.length > bytes) continue
          const block: ContentBlock = {
            type: 'image',
            source: { type: 'base64', media_type: shot.mime, data: png.toString('base64') },
          }
          const cost = estimateImageTokens(block) + 80
          if (cost > tokens) continue
          tokens -= cost
          bytes -= png.length
          const blocks = selected.get(message.id) || new Map<number, ContentBlock>()
          blocks.set(index, block)
          selected.set(message.id, blocks)
          sent.push(shot.id)
          break
        }
      } catch {
        /* 缺图时继续处理同批其他截图 */
      }
    }

  const models = new Map(
    sources.map(message => {
      const blocks = selected.get(message.id)
      const unsent = message.screenshots!.length - (blocks?.size ?? 0)
      const content =
        message.content + (unsent ? `\n${unsent} 张截图未随本次请求发送，相关视觉检查未完成。` : '')
      if (!blocks?.size) return [message.id, { ...message, content }]
      const contentBlocks: ContentBlock[] = [{ type: 'text', text: content }]
      for (const [index, shot] of message.screenshots!.entries()) {
        const block = blocks.get(index)
        if (!block) continue
        contentBlocks.push({ type: 'text', text: `第 ${shot.step} 步截图 ${shot.label}` }, block)
      }
      return [message.id, { ...message, content, contentBlocks }]
    })
  )
  return { messages: messages.map(message => models.get(message.id) || message), sent }
}

export function isUnsupportedImageInput(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return (
    /image|图片|vision|multimodal/i.test(message) &&
    /unsupported|not supported|does not support|only text|not allowed|invalid (?:image|type)|不支持/i.test(
      message
    )
  )
}
