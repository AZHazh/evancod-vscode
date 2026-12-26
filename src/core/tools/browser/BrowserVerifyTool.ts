import type { Locator, Page } from 'playwright-core'
import type { ScreenshotRef } from '../../../types'
import { performanceLog } from '../../../utils/performanceLogger'
import { Tool, type ToolDefinition, type ToolExecutionContext, type ToolResult } from '../base/Tool'
import { captureScreenshot, locateTarget, performAction } from './BrowserActions'
import {
  browserInput,
  browserParameters,
  hashRoute,
  scriptInput,
  NAVIGATION_TIMEOUT,
  type BrowserInput,
} from './BrowserInput'
import {
  assertRoute,
  assertStep,
  describeStepFailure,
  inspectDocument,
  observePage,
  safeRoute,
  waitForContent,
} from './BrowserInspector'
import { BrowserBlockedError, type BrowserManager } from './BrowserManager'
import { ScreenshotStorage } from './ScreenshotStorage'

export class BrowserVerifyTool extends Tool {
  readonly name = 'browser_verify'
  readonly description =
    '用 url 和 steps 验证本地页面。复杂环境可单独用 prepareScript 准备临时验证目录，经 bash 执行脚本后用 importScreenshots 导入截图。'

  constructor(
    private readonly manager?: BrowserManager,
    private readonly task?: object,
    private readonly archiveDirectory?: string
  ) {
    super()
  }

  getDefinition(): ToolDefinition {
    return {
      name: this.name,
      description: this.description,
      input_schema: { type: 'object', properties: browserParameters, required: [] },
    }
  }

  async execute(args: unknown, context?: ToolExecutionContext): Promise<ToolResult> {
    const scriptMode =
      args && typeof args === 'object' && ('prepareScript' in args || 'importScreenshots' in args)
    const parsed = scriptMode ? scriptInput.safeParse(args) : browserInput.safeParse(args)
    if (!parsed.success) {
      if (scriptMode)
        return {
          success: false,
          outcome: 'retryable_error',
          error:
            '单独传 {"prepareScript":true} 或 {"importScreenshots":[{"file":"list.png","label":"列表（模拟数据）"}]}，限 1 至 3 个 PNG 文件名，不含目录。',
        }
      const issue = parsed.error.issues[0]
      const [section, step, ...fields] = issue.path
      const location =
        section === 'steps' && typeof step === 'number'
          ? `第 ${step + 1} 步${fields.length ? `.${fields.join('.')}` : ''}`
          : issue.path.join('.') || '输入'
      const detail =
        issue.code === 'invalid_union' &&
        fields.some(field => field === 'target' || field === 'scope')
          ? '定位字段互斥，请检查 target/scope 的结构'
          : issue.message
      return { success: false, error: `${location} ${detail}`, outcome: 'retryable_error' }
    }
    if (!this.manager || !this.task || !this.archiveDirectory)
      return this.blocked('扩展宿主未配置浏览器验证')
    const startedAt = performance.now()
    const storage = new ScreenshotStorage(this.archiveDirectory)
    try {
      if ('prepareScript' in parsed.data || 'importScreenshots' in parsed.data) {
        return await this.manager.runScriptIO(this.task, parsed.data, storage, context?.signal)
      }
      const input = parsed.data
      const result = await this.manager.run(this.task, input, context?.signal, (page, signal) =>
        this.verify(page, signal, input, storage)
      )
      performanceLog('browser.batch', {
        durationMs: Math.round(performance.now() - startedAt),
        steps: parsed.data.steps.length,
        screenshots: result.screenshots?.length ?? 0,
        success: result.success,
      })
      return result
    } catch (error) {
      await storage.discard()
      if (context?.signal?.aborted)
        return { success: false, error: '浏览器验证已取消', outcome: 'cancelled' }
      if (error instanceof BrowserBlockedError) return this.blocked(error.message)
      if (scriptMode)
        return this.blocked(
          '临时目录或截图不可用，请确认本任务已准备目录，文件是目录内有效、未链接且不超过 8 MB、2560 × 1600 的 PNG。'
        )
      if (error instanceof Error && error.message.includes('45 秒预算'))
        return this.blocked(error.message)
      return this.blocked('浏览器进程或页面连接已中断，请检查宿主后重试')
    }
  }

  private async verify(
    page: Page,
    signal: AbortSignal,
    input: BrowserInput,
    storage: ScreenshotStorage
  ): Promise<ToolResult> {
    const observation = observePage(page)
    try {
      return await this.verifySteps(page, signal, input, storage, observation)
    } finally {
      observation.dispose()
    }
  }

  private async verifySteps(
    page: Page,
    signal: AbortSignal,
    input: BrowserInput,
    storage: ScreenshotStorage,
    observation: ReturnType<typeof observePage>
  ): Promise<ToolResult> {
    const navigationAt = performance.now()
    const viewport = page.viewportSize()
    const sameViewport =
      viewport?.width === input.viewport.width && viewport.height === input.viewport.height
    try {
      if (!sameViewport) await page.setViewportSize(input.viewport)
      const requested = new URL(input.url)
      const current = new URL(page.url())
      const useCurrentPage = input.reusePage && sameViewport && current.href === requested.href
      // 仅切换片段时 Chrome 不会重载文档，可能把上一页仍可见的内容当成新页面。
      if (
        !useCurrentPage &&
        (current.hash || requested.hash) &&
        current.href.split('#')[0] === requested.href.split('#')[0]
      ) {
        await page.goto('about:blank', { timeout: NAVIGATION_TIMEOUT })
      }
      const response = useCurrentPage
        ? null
        : await page.goto(input.url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT })
      if (response && response.status() >= 400)
        return this.blocked(`入口返回 HTTP ${response.status()}（${safeRoute(page.url())}）`)
      const arrived = new URL(page.url())
      const currentPath = hashRoute(arrived) || arrived.pathname
      if (
        currentPath !== (hashRoute(requested) || requested.pathname) &&
        (/\/(?:login|signin|sign-in|sso)(?:\/|$)/i.test(currentPath) ||
          (await page.locator('input[type=password]').count()))
      ) {
        return this.blocked(
          `导航进入登录页，需要测试账号或已登录的前置状态（${safeRoute(page.url())}）`
        )
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      const status = observation.navigationStatus
      const reason =
        status && status >= 400
          ? `入口返回 HTTP ${status}`
          : message.includes('ERR_BLOCKED_BY_CLIENT')
            ? '入口被重定向到禁止访问的文档地址'
            : message.includes('ERR_HTTP_RESPONSE_CODE_FAILURE')
              ? '入口返回 HTTP 错误响应'
              : '本地页面无法在 15 秒内完成导航'
      return this.blocked(`${reason}（${safeRoute(input.url)}）`)
    }
    performanceLog('browser.navigation', {
      durationMs: Math.round(performance.now() - navigationAt),
    })

    const screenshots: ScreenshotRef[] = []
    const masks = [...input.mask]
    const inspections = []
    let needsContent = true
    for (const [index, step] of input.steps.entries()) {
      signal.throwIfAborted()
      const number = index + 1
      observation.setStep(number)
      let locator: Locator | undefined
      const startedAt = performance.now()
      try {
        if ('target' in step && step.target) locator = await locateTarget(page, step.target)
        if (
          needsContent &&
          (step.action === 'inspect' ||
            step.action === 'assertRoute' ||
            (step.action === 'screenshot' && !locator))
        ) {
          await waitForContent(page)
          needsContent = false
        }
        switch (step.action) {
          case 'click':
          case 'press':
          case 'fill':
            if (step.action === 'fill') masks.push(step.target)
            await performAction(page, step, locator)
            needsContent = true
            break
          case 'inspect':
            inspections.push({
              step: number,
              route: safeRoute(page.url()),
              dom: await inspectDocument(page),
            })
            break
          case 'screenshot':
            screenshots.push(
              await this.saveScreenshot(page, masks, storage, signal, step.label, number, locator)
            )
            break
          case 'assertRoute':
            await assertRoute(page, step.path, signal, startedAt)
            break
          default:
            await assertStep(step, locator!, signal)
        }
      } catch (error) {
        signal.throwIfAborted()
        const reason = await describeStepFailure(error, step.action, locator)
        let captureFailed = false
        if (input.captureOnFailure && !page.isClosed()) {
          try {
            screenshots.push(
              await this.saveScreenshot(
                page,
                masks,
                storage,
                signal,
                `第 ${number} 步失败现场`,
                number,
                undefined,
                true
              )
            )
          } catch {
            captureFailed = true
          }
        }
        return {
          success: false,
          error: `第 ${number} 步 ${step.action}：${reason}`,
          outcome: 'error',
          screenshots,
          metadata: {
            verification: {
              status: 'failed',
              completedSteps: index,
              failedStep: number,
              reason,
              skippedSteps: input.steps.slice(number).map((_, offset) => number + offset + 1),
              route: safeRoute(page.url()),
              dom: await inspectDocument(page),
              inspections,
              diagnostics: observation.diagnostics,
              screenshots,
              captureFailed: captureFailed || undefined,
            },
          },
        }
      }
    }
    const dom = await inspectDocument(page)
    const asserted = input.steps.some(
      step => step.action.startsWith('assert') && step.action !== 'assertRoute'
    )
    // 未指定页面目标时只报告观察结果，不能用纯色首屏、登录页或 URL 匹配推断业务验收通过。
    const reason = asserted
      ? undefined
      : dom?.blank
        ? '未发现可见文本、控件或媒体，请核对路由模式和资源加载，等待目标控件。'
        : dom?.accessWarning || dom?.passwordField
          ? '页面有权限或登录提示，请核对测试环境。可用独立组件预览和模拟数据校对布局。'
          : dom?.busy
            ? '页面仍在加载，请等待业务目标可见。'
            : undefined
    return {
      success: !reason,
      error: reason,
      outcome: reason ? 'retryable_error' : undefined,
      content: `${asserted ? '指定断言通过' : '仅观察页面，未断言目标内容'}，完成 ${input.steps.length} 步，采集 ${screenshots.length} 张截图。`,
      screenshots,
      metadata: {
        verification: {
          status: reason ? 'blocked' : asserted ? 'passed' : 'observed',
          reason,
          dom,
          inspections,
          completedSteps: input.steps.length,
          route: safeRoute(page.url()),
          diagnostics: observation.diagnostics,
          screenshots,
        },
      },
    }
  }

  private async saveScreenshot(
    page: Page,
    masks: BrowserInput['mask'],
    storage: ScreenshotStorage,
    signal: AbortSignal,
    label: string,
    step: number,
    locator?: Locator,
    failure?: boolean
  ): Promise<ScreenshotRef> {
    const start = performance.now()
    const png = await captureScreenshot(page, masks, locator)
    const image = await storage.save(png, label, step, signal, failure)
    performanceLog('browser.screenshot', {
      durationMs: Math.round(performance.now() - start),
      bytes: png.length,
    })
    return image
  }

  private blocked(reason: string): ToolResult {
    return {
      success: false,
      error: reason,
      outcome: 'retryable_error',
      metadata: { verification: { status: 'blocked', completedSteps: 0, reason, screenshots: [] } },
    }
  }
}
