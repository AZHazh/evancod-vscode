import type { Browser, BrowserContext, Page } from 'playwright-core'
import { performanceLog } from '../../../utils/performanceLogger'
import { BATCH_TIMEOUT, isLoopbackUrl, type BrowserInput, type ScriptInput } from './BrowserInput'
import { BrowserScriptWorkspace } from './BrowserScriptWorkspace'
import type { ScreenshotStorage } from './ScreenshotStorage'

type Channel = 'msedge' | 'chrome'
interface BrowserSite {
  context: Promise<BrowserContext>
  page?: Promise<Page>
}
interface BrowserTask {
  scripts?: BrowserScriptWorkspace
  controller: AbortController
  sites: Map<string, BrowserSite>
  tail: Promise<unknown>
  releasing?: Promise<void>
}

export class BrowserBlockedError extends Error {}

function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export class BrowserManager {
  private browser?: Browser
  private launching?: Promise<Browser>
  private channel: Channel = 'chrome'
  private readonly tasks = new Map<object, BrowserTask>()
  private idle?: ReturnType<typeof setTimeout>
  private disposed = false

  private async enqueue<T>(
    taskId: object,
    signal: AbortSignal | undefined,
    execute: (task: BrowserTask, controller: AbortController) => Promise<T>
  ): Promise<T> {
    if (this.disposed) throw new BrowserBlockedError('浏览器管理器已关闭')
    signal?.throwIfAborted()
    clearTimeout(this.idle)
    let task = this.tasks.get(taskId)
    if (!task) {
      task = { controller: new AbortController(), sites: new Map(), tail: Promise.resolve() }
      this.tasks.set(taskId, task)
    }
    task.controller.signal.throwIfAborted()

    const controller = new AbortController()
    const cancel = () =>
      controller.abort(signal?.aborted ? signal.reason : task.controller.signal.reason)
    signal?.addEventListener('abort', cancel, { once: true })
    task.controller.signal.addEventListener('abort', cancel, { once: true })
    let started = false
    const run = task.tail.then(async () => {
      controller.signal.throwIfAborted()
      started = true
      const timeout = setTimeout(
        () => controller.abort(new Error('浏览器验证超过整批 45 秒预算')),
        BATCH_TIMEOUT
      )
      try {
        const result = await execute(task, controller)
        controller.signal.throwIfAborted()
        return result
      } finally {
        clearTimeout(timeout)
      }
    })
    task.tail = run.catch(() => undefined)
    try {
      // 排队时立即响应取消，在途调用等页面关闭与写入收尾。
      return await abortable(run, controller.signal)
    } catch (error) {
      if (started && controller.signal.aborted) await run.catch(() => undefined)
      throw error
    } finally {
      signal?.removeEventListener('abort', cancel)
      task.controller.signal.removeEventListener('abort', cancel)
    }
  }

  runScriptIO(
    taskId: object,
    input: ScriptInput,
    storage: ScreenshotStorage,
    signal?: AbortSignal
  ) {
    return this.enqueue(taskId, signal, (task, controller) => {
      task.scripts ??= new BrowserScriptWorkspace()
      return task.scripts.handle(input, storage, controller.signal)
    })
  }

  run<T>(
    taskId: object,
    input: BrowserInput,
    signal: AbortSignal | undefined,
    execute: (page: Page, signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    return this.enqueue(taskId, signal, async (task, controller) => {
      let page: Page | undefined
      const closePage = () => {
        void page?.close().catch(() => undefined)
      }
      controller.signal.addEventListener('abort', closePage, { once: true })
      try {
        const browser = await abortable(this.getBrowser(), controller.signal)
        const origin = new URL(input.url).origin
        let site = task.sites.get(origin)
        if (!site) {
          site = {
            context: browser.newContext({ serviceWorkers: 'block', acceptDownloads: false }),
          }
          task.sites.set(origin, site)
          void site.context.then(
            context => {
              context.once('close', () => task.sites.delete(origin))
            },
            () => task.sites.delete(origin)
          )
        }
        const context = await abortable(site.context, controller.signal)
        const currentSite = site
        if (!site.page) {
          site.page = context
            .newPage()
            .then(async created => {
              page = created
              created.once('close', () => {
                currentSite.page = undefined
              })
              if (controller.signal.aborted) await created.close()
              else await this.guardDocumentNavigation(context, created)
              return created
            })
            .catch(async error => {
              currentSite.page = undefined
              await page?.close().catch(() => undefined)
              throw error
            })
        }
        page = await abortable(site.page, controller.signal)
        controller.signal.throwIfAborted()
        return await execute(page, controller.signal)
      } finally {
        controller.signal.removeEventListener('abort', closePage)
        if (controller.signal.aborted) await page?.close().catch(() => undefined)
      }
    })
  }

  async release(taskId: object): Promise<void> {
    const task = this.tasks.get(taskId)
    if (!task) return
    task.releasing ??= (async () => {
      task.controller.abort(new Error('验证任务已取消'))
      await Promise.allSettled(
        [...task.sites.values()].map(async site => (await site.context).close())
      )
      await task.tail
      await task.scripts?.dispose().catch(() => performanceLog('browser.temp_cleanup_failed', {}))
      this.tasks.delete(taskId)
      this.scheduleIdleClose()
    })()
    await task.releasing
  }

  async dispose(): Promise<void> {
    this.disposed = true
    clearTimeout(this.idle)
    await Promise.all([...this.tasks.keys()].map(taskId => this.release(taskId)))
    await this.launching?.catch(() => undefined)
    await this.browser?.close().catch(() => undefined)
  }

  private getBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) return Promise.resolve(this.browser)
    if (!this.launching) {
      this.launching = this.launch().finally(() => {
        this.launching = undefined
        this.scheduleIdleClose()
      })
    }
    return this.launching
  }

  private async launch(): Promise<Browser> {
    const startedAt = performance.now()
    const { chromium } = await import('playwright-core')
    performanceLog('browser.module', { durationMs: Math.round(performance.now() - startedAt) })
    for (const channel of [
      this.channel,
      this.channel === 'msedge' ? 'chrome' : 'msedge',
    ] as const) {
      try {
        const started = performance.now()
        const browser = await chromium.launch({ channel, headless: true, timeout: 12_000 })
        this.browser = browser
        this.channel = channel
        performanceLog('browser.launch', {
          channel,
          durationMs: Math.round(performance.now() - started),
        })
        return browser
      } catch {
        performanceLog('browser.launch_failed', { channel })
      }
    }
    throw new BrowserBlockedError(
      '扩展宿主无法启动 Edge 或 Chrome，请确认浏览器已安装且允许无头运行'
    )
  }

  private scheduleIdleClose(): void {
    if (this.disposed || this.tasks.size || !this.browser) return
    clearTimeout(this.idle)
    this.idle = setTimeout(() => {
      const browser = this.browser
      this.browser = undefined
      void browser?.close().catch(() => undefined)
    }, 60_000)
    this.idle.unref()
  }

  private async guardDocumentNavigation(context: BrowserContext, page: Page): Promise<void> {
    const closePopup = (created: Page) => void created.close().catch(() => undefined)
    page.on('popup', closePopup)
    // CDP 对重定向链中的每个文档请求都触发拦截。
    const session = await context.newCDPSession(page)
    session.on('Fetch.requestPaused', ({ request, requestId }) => {
      let allowed = false
      try {
        allowed = isLoopbackUrl(new URL(request.url))
      } catch {
        /* 无效文档地址 */
      }
      const unblock = allowed
        ? session.send('Fetch.continueRequest', { requestId })
        : session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
      void unblock.catch(() => undefined)
    })
    await session.send('Fetch.enable', {
      patterns: [{ resourceType: 'Document', requestStage: 'Request' }],
    })
  }
}
