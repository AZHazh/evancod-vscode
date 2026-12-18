/**
 * Anthropic 推理参数形态适配
 *
 * 本项目使用 Provider 配置对象（而非环境变量）管理 API 提供商，
 * 因此这里基于 Provider 配置和模型名称选择 adaptive 或 budget 参数形态。
 * 是否发送推理参数仅由用户档位决定，此处不再维护推理开关白名单。
 */

import type { Provider } from '../../types'
import { getCanonicalName } from './modelStrings'

/** 可覆盖的模型能力 */
export type ModelCapability = 'thinking' | 'adaptive_thinking'

/** 第一方 Anthropic 官方 host 白名单 */
const FIRST_PARTY_HOSTS = ['api.anthropic.com', 'api-staging.anthropic.com']

/**
 * 判断 Provider 是否指向第一方 Anthropic 官方端点
 * - anthropic 类型且未设置 baseUrl（走 SDK 默认）视为第一方
 * - baseUrl host 命中官方白名单也视为第一方
 */
export function isFirstPartyAnthropic(provider: Provider): boolean {
  if (provider.type !== 'anthropic') return false
  if (!provider.baseUrl) return true
  try {
    const host = new URL(provider.baseUrl).host
    return FIRST_PARTY_HOSTS.includes(host)
  } catch {
    return false
  }
}

/**
 * 读取 Provider 上的模型能力覆盖配置
 *
 * 支持在 Provider 上挂载 modelCapabilities 字段，例如：
 * {
 *   "my-model": ["adaptive_thinking"]
 * }
 *
 * 匹配大小写不敏感，key 需与请求时传入的 model 完全一致（归一化前）。
 * 返回 undefined 表示未配置覆盖，交由默认参数形态适配判断。
 */
export function getModelCapabilityOverride(
  provider: Provider,
  model: string,
  capability: ModelCapability
): boolean | undefined {
  const overrides = provider.modelCapabilities
  if (!overrides || typeof overrides !== 'object') return undefined

  const target = model.toLowerCase()
  for (const [rawKey, caps] of Object.entries(overrides)) {
    if (rawKey.toLowerCase() !== target) continue
    if (!Array.isArray(caps)) return undefined
    return caps.map(c => String(c).toLowerCase().trim()).includes(capability)
  }
  return undefined
}

/**
 * 判断模型是否支持自适应思考（adaptive thinking）
 *
 * 自适应思考由模型自主决定思考深度，不设固定 token 预算。
 * 第一方 Anthropic 的 Opus 5+ / Sonnet 5+ 以及使用 Anthropic API 格式的中转服务支持。
 */
export function modelSupportsAdaptiveThinking(provider: Provider, model: string): boolean {
  const override = getModelCapabilityOverride(provider, model, 'adaptive_thinking')
  if (override !== undefined) return override

  const canonical = getCanonicalName(model)

  // custom 兼容端点：如果使用 Anthropic API 格式，根据模型特征判断
  if (provider.type === 'custom' && provider.apiFormat === 'anthropic') {
    // Claude 5+ 系列
    if (canonical.includes('opus-5') || canonical.includes('sonnet-5')) {
      return true
    }

    // GPT o 系列（o1, o3 通常支持自适应推理）
    if (canonical.includes('gpt-') && (
      canonical.includes('-o1') ||
      canonical.includes('-o3') ||
      canonical.includes('-o-') ||
      canonical.match(/^o\d/)
    )) {
      return true
    }

    // DeepSeek R1/R2（推理模型通常支持自适应）
    if (canonical.includes('deepseek') && (
      canonical.includes('reasoner') ||
      canonical.includes('-r1') ||
      canonical.includes('-r2')
    )) {
      return true
    }

    // 其他模型：默认不支持自适应，使用 budget 模式
    return false
  }

  // 第一方 Anthropic
  if (!isFirstPartyAnthropic(provider)) return false

  // 白名单：Opus 5+ / Sonnet 5+
  if (canonical.includes('opus-5') || canonical.includes('sonnet-5')) {
    return true
  }

  // 已知旧模型明确不支持
  if (
    canonical.includes('opus') ||
    canonical.includes('sonnet') ||
    canonical.includes('haiku')
  ) {
    return false
  }

  // 第一方未知新模型：默认视为支持
  return true
}
