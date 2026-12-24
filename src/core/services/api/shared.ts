/**
 * API 客户端共享层
 *
 * 三家协议（Anthropic messages / OpenAI chat completions / OpenAI responses）
 * 各自的实现拆分到独立文件，这里只放它们都要用到的东西：
 *  - 对外契约类型（ApiClientConfig / ApiClientResponse / ApiClient 等）
 *  - 流式请求的重试策略
 *  - fetch 层的 URL / header / 错误构造
 *  - 协议无关的小工具
 *
 * 判断某个函数该不该放这里的标准很简单：是否被两个以上客户端使用。
 * 只服务单一协议的转换逻辑（如 convertAnthropicMessages）留在各自文件里。
 */

import Anthropic from '@anthropic-ai/sdk'
import type { EffortLevel, Message, Provider, TokenUsage } from '../../../types'

export interface ApiClientConfig {
  provider: Provider
  model: string
  systemPrompt?: string
  maxTokens?: number
  temperature?: number
  verbose?: boolean
  /** 推理程度，用于决定 thinking 参数 */
  effortLevel?: EffortLevel
  sessionId?: string
  promptCacheKey?: string
}

export type StreamCallback = (delta: string, type: 'start' | 'delta' | 'end' | 'thinking') => void

/**
 * 原生生图事件（路线二：图片走独立通道，不进入文本内容/LLM 上下文）。
 * - start：上游开始生成图片（image_generation_call 出现），前端可展示骨架图。
 * - complete：图片就绪，携带 base64 + mime。
 */
export interface ImageStreamEvent {
  imageId: string
  phase: 'start' | 'complete'
  base64?: string
  mime?: string
}

export type ImageStreamCallback = (event: ImageStreamEvent) => void

export interface ApiClientResponse {
  content: string
  toolCalls?: any[]
  usage?: TokenUsage
  /** 上游返回的原始停止原因，例如 end_turn / tool_use / max_tokens / length。 */
  stopReason?: string
  /** 输出被限长截断，或流在明确完成事件之前结束。 */
  incomplete?: boolean
}

export interface ApiClientOptions {
  signal?: AbortSignal
  onRetry?: (attempt: number, maxAttempts: number) => void
  /** 强制模型返回工具调用；计划模式在审批前使用。 */
  toolChoice?: 'required' | 'none'
  /** 原生生图事件回调（目前仅 OpenAI Responses 路径产生） */
  onImageEvent?: ImageStreamCallback
}

export interface ApiClient {
  sendMessage(messages: Message[]): Promise<string>
  sendMessageStream(messages: Message[], onStream: StreamCallback, tools?: any[], options?: ApiClientOptions): Promise<ApiClientResponse>
  testConnection(): Promise<boolean>
}

/**
 * 计算单次请求的上下文用量。
 * OpenAI 将缓存输入作为 input_tokens 的子集返回；Anthropic 则把缓存输入拆成独立字段。
 */
export function normalizeRequestUsage(
  usage: TokenUsage | undefined,
  cacheIncludedInInput: boolean
): TokenUsage | undefined {
  if (!usage) return undefined

  const input = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0
  const cacheRead = typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0
  const cacheWrite = typeof usage.cacheWriteTokens === 'number' ? usage.cacheWriteTokens : 0
  const output = typeof usage.outputTokens === 'number' ? usage.outputTokens : 0
  const promptTokens = cacheIncludedInInput ? input : input + cacheRead + cacheWrite

  return {
    ...usage,
    lastPromptTokens: promptTokens,
    lastCacheReadTokens: cacheRead,
    lastCacheWriteTokens: cacheWrite,
    lastOutputTokens: output,
    lastTotalTokens: promptTokens + output,
  }
}

export function normalizeOpenAIUsage(usage: any): TokenUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined

  return normalizeRequestUsage(
    {
      inputTokens: usage.prompt_tokens ?? usage.input_tokens,
      outputTokens: usage.completion_tokens ?? usage.output_tokens,
      cacheReadTokens:
        usage.prompt_tokens_details?.cached_tokens ??
        usage.input_tokens_details?.cached_tokens ??
        usage.input_token_details?.cached_tokens,
      cacheWriteTokens:
        usage.cache_creation_input_tokens ??
        usage.cache_write_input_tokens ??
        usage.input_tokens_details?.cache_write_tokens,
    },
    true
  )
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('Query cancelled')
  }
}

/** 重试配置：最多重试 3 次，指数退避 1s / 2s / 4s。 */
const STREAM_MAX_RETRIES = 3
const STREAM_RETRY_BASE_DELAY = 1000

/**
 * 判断流式请求的错误是否可重试。
 *
 * 可重试：网络类错误（连接被断、超时、DNS）、以及上游 429 / 5xx。
 * 不可重试：用户主动取消（AbortSignal）、鉴权失败（401/403）、参数错误（4xx）。
 */
export function isRetryableStreamError(error: unknown): boolean {
  if (!error) return false

  // 用户取消：不重试
  if (error instanceof Error && error.name === 'AbortError') return false
  const message = error instanceof Error ? error.message : String(error)
  if (/Query cancelled|aborted|The operation was aborted/i.test(message)) return false

  // Anthropic SDK 错误：按状态码判断
  if (error instanceof Anthropic.APIError) {
    const status = error.status
    return status === 429 || status === 408 || (typeof status === 'number' && status >= 500)
  }

  // fetch 抛出的 createFetchError：文案里带 "API 错误 (<status>)"
  const statusMatch = message.match(/API 错误 \((\d{3})\)/)
  if (statusMatch) {
    const status = Number(statusMatch[1])
    return status === 429 || status === 408 || status >= 500
  }

  // 原生 fetch / undici 网络层错误：连接被断、超时、DNS、流中途中断
  const code = (error as { code?: string }).code
  if (code && ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET'].includes(code)) {
    return true
  }
  if (/fetch failed|network|terminated|socket hang up|ECONNRESET|ETIMEDOUT|timeout|premature close/i.test(message)) {
    return true
  }

  return false
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      const error = new Error('Query cancelled')
      error.name = 'AbortError'
      reject(error)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)

    if (signal?.aborted) {
      abort()
    } else {
      signal?.addEventListener('abort', abort, { once: true })
    }
  })
}

export function isOutputLimitStopReason(reason?: string): boolean {
  if (!reason) return false
  return /max[_-]?(?:output[_-]?)?tokens?|length|incomplete/i.test(reason)
}

/**
 * 为流式请求提供有限重试。
 *
 * 断流（网络中断、超时、上游 5xx/429）时自动重连，指数退避。
 * 约束：
 * - 用户主动取消不重试。
 * - 已经向 UI 吐出正文/图片的流不重试（重连会导致内容重复）。
 * - 仅对可重试错误重试；鉴权/参数错误立即抛出。
 */
export async function withStreamRetry(
  attempt: () => Promise<ApiClientResponse>,
  opts: Pick<ApiClientOptions, 'signal' | 'onRetry'> & { hasStreamedContent: () => boolean }
): Promise<ApiClientResponse> {
  let lastError: unknown

  for (let i = 0; i <= STREAM_MAX_RETRIES; i++) {
    try {
      return await attempt()
    } catch (error) {
      lastError = error

      // 用户取消：直接抛出，绝不重试
      if (opts.signal?.aborted) throw error

      const canRetry =
        i < STREAM_MAX_RETRIES &&
        !opts.hasStreamedContent() &&
        isRetryableStreamError(error)

      if (!canRetry) throw error

      const delay = STREAM_RETRY_BASE_DELAY * 2 ** i
      console.warn(
        `[StreamRetry] 流式请求失败（第 ${i + 1}/${STREAM_MAX_RETRIES} 次），${delay}ms 后重试：`,
        error instanceof Error ? error.message : error
      )
      opts.onRetry?.(i + 1, STREAM_MAX_RETRIES)
      await sleep(delay, opts.signal)
    }
  }

  throw lastError
}

export function buildUrl(provider: Provider, endpoint: string): string {
  if (!provider.baseUrl) {
    throw new Error('Provider 缺少 Base URL')
  }

  const baseUrl = provider.baseUrl.replace(/\/+$/, '')
  const normalizedEndpoint = endpoint.replace(/^\/+/, '')
  return `${baseUrl}/${normalizedEndpoint}`
}

export function buildOpenAIHeaders(provider: Provider, sessionId?: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${provider.apiKey}`,
    ...(sessionId ? { session_id: sessionId } : {}),
  }
}

const unsupportedPromptCacheEndpoints = new Set<string>()

/** 中转明确拒绝可选缓存字段时仅降级一次；不对其他错误自动重放请求。 */
export async function fetchOpenAIRequest(
  config: ApiClientConfig, endpoint: string, body: Record<string, unknown>, signal?: AbortSignal
): Promise<Response> {
  const url = buildUrl(config.provider, endpoint)
  const useCacheKey = Boolean(config.promptCacheKey && !unsupportedPromptCacheEndpoints.has(url))
  const requestBody = { ...body, ...(useCacheKey ? { prompt_cache_key: config.promptCacheKey } : {}) }
  const send = () => fetch(url, {
    method: 'POST', headers: buildOpenAIHeaders(config.provider, config.sessionId),
    body: JSON.stringify(requestBody), signal,
  })
  let response = await send()
  if (useCacheKey && (response.status === 400 || response.status === 422)) {
    const detail = await response.clone().text()
    if (/prompt_cache_key/i.test(detail) &&
        /unsupported|unknown|unrecognized|not permitted|extra|不支持/i.test(detail)) {
      unsupportedPromptCacheEndpoints.add(url)
      delete requestBody.prompt_cache_key
      response = await send()
    }
  }
  return response
}

export async function createFetchError(response: Response): Promise<Error> {
  let detail = ''
  try {
    const data: any = await response.json()
    detail = data.error?.message || data.message || JSON.stringify(data)
  } catch {
    detail = await response.text().catch(() => '')
  }

  return new Error(`API 错误 (${response.status}): ${detail || response.statusText}`)
}

export function parseJsonObject(input: string): any {
  try {
    return JSON.parse(input || '{}')
  } catch {
    return {}
  }
}

/**
 * OpenAI Chat Completions 协议要求 role:'tool' 消息的 content 为字符串。
 * 若上游存了数组（Anthropic 风格的 tool_result blocks），这里拍平成纯文本，
 * 避免上游因类型不符而报错或忽略工具结果。
 */
export function stringifyToolResultContent(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }

  if (Array.isArray(content)) {
    return content
      .map(block => {
        if (typeof block === 'string') return block
        if (block && typeof block === 'object' && 'text' in block) {
          return String((block as { text?: unknown }).text ?? '')
        }
        return JSON.stringify(block)
      })
      .join('\n')
  }

  if (content && typeof content === 'object') {
    return JSON.stringify(content)
  }

  return String(content ?? '')
}
