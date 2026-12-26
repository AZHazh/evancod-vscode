import { z } from 'zod'
import type { ToolParameter } from '../base/Tool'

export const STEP_TIMEOUT = 5_000
export const NAVIGATION_TIMEOUT = 15_000
export const BATCH_TIMEOUT = 45_000
const MAX_STEPS = 24
const MAX_SCREENSHOTS = 3

// 只保留形如 #/path 的路由，忽略普通锚点、嵌套片段和查询参数。
export function hashRoute(url: URL): string {
  return /^#\/(?!\/)/.test(url.hash) ? url.hash.slice(1).split(/[?#]/, 1)[0] : ''
}

export function safePath(path: string): string {
  return path
    .split('/')
    .map(segment => (/^[\p{L}_-]{1,32}$/u.test(segment) ? segment : segment ? '…' : ''))
    .join('/')
}

export function routeForDisplay(url: URL): string {
  const hash = hashRoute(url)
  return url.origin + safePath(url.pathname) + (hash ? '#' + safePath(hash) : '')
}

export function isLoopbackUrl(url: URL): boolean {
  return (
    ['http:', 'https:'].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    (['localhost', '[::1]'].includes(url.hostname) || /^127(?:\.\d{1,3}){3}$/.test(url.hostname))
  )
}

export function browserInputForDisplay(input: unknown): unknown {
  if (!input || typeof input !== 'object') return input
  const value = input as Record<string, unknown>
  let url: string | undefined
  if (typeof value.url === 'string') {
    try {
      const address = new URL(value.url)
      if (isLoopbackUrl(address)) url = routeForDisplay(address)
    } catch {
      /* 无效 URL 可能包含凭据 */
    }
  }
  return {
    ...value,
    url,
    steps: Array.isArray(value.steps)
      ? value.steps.map(step => (step?.action === 'fill' ? { ...step, value: '[已隐藏]' } : step))
      : undefined,
  }
}

const text = z.string().trim().min(1).max(500)
const localPath = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^\/(?!\/)[^?#]*$/, '必须是以 / 开头的路径')
const response = z.strictObject({
  path: localPath,
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']).default('GET'),
  status: z.number().int().min(100).max(599).default(200),
})
const selectors = [
  z.strictObject({ role: text, name: text.optional() }),
  z.strictObject({ label: text }),
  z.strictObject({ testId: text }),
  z.strictObject({ css: text }),
] as const
const selector = z.union(selectors)
const scope = { scope: selector.optional() }
const target = z.union([
  selectors[0].extend(scope),
  selectors[1].extend(scope),
  selectors[2].extend(scope),
  selectors[3].extend(scope),
])
const route = z
  .string()
  .min(1)
  .max(2048)
  .refine(value => {
    try {
      return isLoopbackUrl(new URL(value))
    } catch {
      return false
    }
  }, '必须是不含凭据的 HTTP(S) 回环地址')
const viewport = z.strictObject({
  width: z.number().int().min(240).max(2560),
  height: z.number().int().min(200).max(1600),
})

const step = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('click'), target, response: response.optional() }),
  z.strictObject({ action: z.literal('fill'), target, value: z.string().max(10_000) }),
  z.strictObject({
    action: z.literal('press'),
    target: target.optional(),
    key: text,
    response: response.optional(),
  }),
  z.strictObject({
    action: z.literal('assertRoute'),
    path: z
      .string()
      .max(2048)
      .regex(/^(?:\/?#)?\/(?!\/)[^?#]*$/, '路径示例 /list 或 #/list，不含查询参数'),
  }),
  z.strictObject({ action: z.literal('inspect') }),
  z.strictObject({ action: z.literal('assertVisible'), target }),
  z.strictObject({ action: z.literal('assertHidden'), target }),
  z.strictObject({ action: z.literal('assertText'), target, expected: text }),
  z.strictObject({
    action: z.literal('assertCount'),
    target,
    expected: z.number().int().min(0).max(10_000),
  }),
  z.strictObject({ action: z.literal('assertNoOverflow'), target, axis: z.enum(['x', 'y']) }),
  z.strictObject({
    action: z.literal('assertSize'),
    target,
    axis: z.enum(['x', 'y']),
    expected: z.number().positive().max(10_000),
    tolerance: z.number().min(0).max(100).default(2),
  }),
  z.strictObject({ action: z.literal('screenshot'), target: target.optional(), label: text }),
])

export const browserInput = z
  .strictObject({
    url: route,
    viewport: viewport.default({ width: 1280, height: 800 }),
    reusePage: z.boolean().default(false),
    steps: z.array(step).min(1).max(MAX_STEPS),
    captureOnFailure: z.boolean().default(true),
    mask: z.array(target).max(12).default([]),
  })
  .superRefine((input, context) => {
    const shots = input.steps.filter(item => item.action === 'screenshot')
    if (shots.length > MAX_SCREENSHOTS) {
      context.addIssue({
        code: 'custom',
        path: ['steps'],
        message: `每批最多 ${MAX_SCREENSHOTS} 张主动截图，请分批验证`,
      })
    }
  })

export type BrowserInput = z.infer<typeof browserInput>
export type BrowserStep = z.infer<typeof step>
export type BrowserTarget = z.infer<typeof target>
export type BrowserSelector = z.infer<typeof selector>

export const scriptInput = z.union([
  z.strictObject({ prepareScript: z.literal(true) }),
  z.strictObject({
    importScreenshots: z
      .array(
        z.strictObject({
          file: z
            .string()
            .max(100)
            .regex(/^[\p{L}\d_-][\p{L}\d_.-]*\.png$/iu),
          label: text,
        })
      )
      .min(1)
      .max(MAX_SCREENSHOTS),
  }),
])
export type ScriptInput = z.infer<typeof scriptInput>

const selectorParameter: ToolParameter = {
  type: 'object',
  description: '使用且仅使用 role（可配精确 name）、label、testId、css 中的一种定位方式',
  properties: {
    role: { type: 'string', description: 'ARIA 角色，如 button、heading、dialog、row' },
    name: { type: 'string', description: '精确的可访问名称，仅与 role 一起使用' },
    label: { type: 'string', description: '精确的表单标签' },
    testId: { type: 'string', description: 'data-testid 的值' },
    css: { type: 'string', description: 'CSS 选择器，单元素操作要求唯一' },
  },
}
const targetParameter: ToolParameter = {
  ...selectorParameter,
  properties: {
    ...selectorParameter.properties,
    scope: { ...selectorParameter, description: '唯一的祖先元素，用于缩小查找范围' },
  },
}

export const browserParameters: Record<string, ToolParameter> = {
  prepareScript: {
    type: 'boolean',
    description:
      '单独传 true 获取本任务临时目录和内置 Playwright 路径，按需通过 bash 自行编写并运行本地验证脚本',
  },
  importScreenshots: {
    type: 'array',
    description: '单独传此数组，将脚本输出的 1 至 3 张脱敏 PNG 送入聊天和视觉模型',
    minItems: 1,
    maxItems: MAX_SCREENSHOTS,
    items: {
      type: 'object',
      description: '本任务临时目录内的截图',
      required: ['file', 'label'],
      properties: {
        file: { type: 'string', description: '仅文件名，如 list.png' },
        label: { type: 'string', description: '描述场景并标明模拟或真实数据' },
      },
    },
  },
  url: {
    type: 'string',
    description: '常规验证必填。按路由模式选回环地址，如 http://localhost:5173/#/products',
  },
  viewport: {
    type: 'object',
    description: '视口，默认 1280 × 800',
    required: ['width', 'height'],
    properties: {
      width: { type: 'number', description: '宽度，240 至 2560 像素' },
      height: { type: 'number', description: '高度，200 至 1600 像素' },
    },
  },
  reusePage: {
    type: 'boolean',
    description: '仅在本任务上一批已恢复前置状态且地址、视口均相同时复用当前页面。默认重新导航',
  },
  steps: {
    type: 'array',
    description:
      '与 url 同传。建议先 assertVisible 确认页面身份，inspect 获取脱敏 DOM 摘要，每批最多 3 张主动截图',
    minItems: 1,
    maxItems: MAX_STEPS,
    items: {
      type: 'object',
      description: '声明式操作或断言',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          description: '动作类型',
          enum: step.options.map(option => option.shape.action.value),
        },
        target: {
          ...targetParameter,
          description: `${targetParameter.description}。press 和 screenshot 可省略`,
        },
        value: { type: 'string', description: 'fill 必填，使用测试数据' },
        key: { type: 'string', description: 'press 必填，如 Escape 或 Tab' },
        path: {
          type: 'string',
          description:
            'assertRoute 匹配业务路径，如 /products。存在 #/ 路由时以其为准，可用 #/products 明确要求 Hash 模式',
        },
        response: {
          type: 'object',
          description: 'click 或 press 时等待同源指定响应，用后续断言检查业务结果',
          required: ['path'],
          properties: {
            path: { type: 'string', description: '响应的精确 pathname' },
            method: { type: 'string', description: '请求方法，默认 GET' },
            status: { type: 'number', description: '预期 HTTP 状态，默认 200' },
          },
        },
        expected: {
          type: ['string', 'number'],
          description: 'assertText 的精确文本、assertCount 的数量或 assertSize 的尺寸',
        },
        axis: {
          type: 'string',
          description: 'assertNoOverflow 或 assertSize 的方向',
          enum: ['x', 'y'],
        },
        tolerance: { type: 'number', description: 'assertSize 可接受的像素差，默认 2' },
        label: { type: 'string', description: 'screenshot 必填，说明当前状态' },
      },
    },
  },
  captureOnFailure: {
    type: 'boolean',
    description: '是否追加失败截图，默认 true。用户要求无截图时传 false，并省略 screenshot 步骤',
  },
  mask: { type: 'array', description: '截图中需要额外遮罩的敏感元素', items: targetParameter },
}
