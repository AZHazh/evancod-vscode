/// <reference lib="dom" />
import type { ConsoleMessage, Locator, Page, Request, Response } from 'playwright-core'
import {
  STEP_TIMEOUT,
  hashRoute,
  isLoopbackUrl,
  routeForDisplay,
  type BrowserStep,
} from './BrowserInput'

export class BrowserAssertionError extends Error {}

export function safeRoute(raw: string): string {
  try {
    const url = new URL(raw)
    if (!isLoopbackUrl(url)) return '非回环地址'
    return routeForDisplay(url)
  } catch {
    return '未知地址'
  }
}

export function matchesRoute(raw: string, expected: string): boolean {
  const url = new URL(raw)
  const hash = hashRoute(url)
  if (expected.includes('#')) return hash === expected.split('#')[1]
  return (hash || url.pathname) === expected
}

// 此函数直接在页面中运行。只回传计数和状态，不返回 DOM 原文、表单值或页面脚本。
function documentSummary(readyOnly: boolean) {
  const text = document.body?.innerText.trim() || ''
  const visible = (selector: string) => {
    const elements = document.querySelectorAll<HTMLElement>(selector)
    let count = 0
    for (let index = 0; index < elements.length && count < 100; index++) {
      const element = elements[index]
      if (element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden')
        count++
    }
    return count
  }
  const controls = visible('input,textarea,button,select,[role=button],[role=tab]')
  const media = visible('img,video,canvas,svg,iframe')
  const blank = !text && !controls && !media
  const busy = Boolean(visible('[aria-busy=true],[role=progressbar]'))
  if (readyOnly && (blank || busy)) return false
  return {
    blank,
    busy,
    textLength: text.length,
    controls,
    media,
    headings: visible('h1,h2,h3,[role=heading]'),
    rows: visible('tbody tr,[role=row]'),
    dialogs: visible('dialog[open],[role=dialog]'),
    passwordField: Boolean(visible('input[type=password]')),
    accessWarning: /noPermission|access denied|forbidden|无权限|没有权限|权限不足|无权访问/i.test(
      text
    ),
  }
}

export async function inspectDocument(page: Page) {
  const summary = await page.evaluate(documentSummary, false).catch(() => false as const)
  return summary || undefined
}

export async function waitForContent(page: Page): Promise<void> {
  // 只在首屏尚空或仍在加载时等待，正常页面立即返回。超时仍保留现场供模型诊断。
  const ready = await page
    .waitForFunction(documentSummary, true, {
      polling: 100,
      timeout: STEP_TIMEOUT,
    })
    .catch(() => undefined)
  await ready?.dispose()
}

export function observePage(page: Page) {
  const diagnostics: Array<{ step: number; message: string }> = []
  let step = 0
  let navigationStatus: number | undefined
  const record = (message: string) => {
    if (
      diagnostics.length < 12 &&
      !diagnostics.some(item => item.step === step && item.message === message)
    ) {
      diagnostics.push({ step, message })
    }
  }
  const onPageError = (error: Error) => {
    const name = /^(?:Reference|Type|Syntax|Range|URI)Error$/.test(error.name)
      ? error.name
      : 'JavaScript 异常'
    record(`页面抛出未捕获的 ${name}`)
  }
  const onConsole = (message: ConsoleMessage) => {
    const type = message.type()
    if (type !== 'error' && type !== 'warning') return
    const text = message.text()
    if (/no match found for location|no routes matched|cannot match any routes/i.test(text)) {
      record('路由未匹配，请核对路由基址和 Hash（#/）入口')
    } else if (/failed to fetch dynamically imported module|loading chunk .* failed/i.test(text)) {
      record('动态模块加载失败，请核对资源路径和开发服务')
    } else if (/websocket.*failed|failed to connect to websocket/i.test(text)) {
      record('WebSocket 连接失败，请区分热更新和业务请求')
    } else {
      record(type === 'warning' ? '页面控制台收到警告' : '页面控制台收到错误')
    }
  }
  const relevantRequest = (request: Request) =>
    ['document', 'fetch', 'xhr', 'script', 'stylesheet'].includes(request.resourceType())
  const onRequestFailed = (request: Request) => {
    if (relevantRequest(request) && request.failure()?.errorText !== 'net::ERR_ABORTED') {
      record(`${request.method()} ${safeRoute(request.url())} 请求失败`)
    }
  }
  const onResponse = (response: Response) => {
    if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
      navigationStatus = response.status()
    }
    if (relevantRequest(response.request()) && response.status() >= 400) {
      record(
        `${response.request().method()} ${safeRoute(response.url())} 返回 HTTP ${response.status()}`
      )
    }
  }
  page.on('pageerror', onPageError)
  page.on('console', onConsole)
  page.on('requestfailed', onRequestFailed)
  page.on('response', onResponse)
  return {
    diagnostics,
    get navigationStatus() {
      return navigationStatus
    },
    setStep(number: number) {
      step = number
    },
    dispose() {
      page.off('pageerror', onPageError)
      page.off('console', onConsole)
      page.off('requestfailed', onRequestFailed)
      page.off('response', onResponse)
    },
  }
}

async function expectEventually(
  check: () => Promise<string | undefined>,
  signal: AbortSignal,
  startedAt = performance.now()
): Promise<void> {
  const deadline = startedAt + STEP_TIMEOUT
  for (;;) {
    signal.throwIfAborted()
    const failure = await check()
    if (!failure) return
    if (performance.now() >= deadline) throw new BrowserAssertionError(failure)
    await new Promise(resolve => setTimeout(resolve, 60))
  }
}

export async function assertStep(
  step: BrowserStep,
  locator: Locator,
  signal: AbortSignal
): Promise<void> {
  if (step.action === 'assertVisible' || step.action === 'assertHidden') {
    return locator.waitFor({
      state: step.action === 'assertVisible' ? 'visible' : 'hidden',
      timeout: STEP_TIMEOUT,
    })
  }
  if (step.action === 'assertCount') {
    return expectEventually(async () => {
      const actual = await locator.count()
      return actual === step.expected
        ? undefined
        : `预期匹配 ${step.expected} 个元素，实际 ${actual} 个`
    }, signal)
  }
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim()
  return expectEventually(async () => {
    if (!(await locator.isVisible())) return '目标不可见'
    if (step.action === 'assertText') {
      const actual = normalize(await locator.innerText({ timeout: STEP_TIMEOUT }))
      return actual === normalize(step.expected)
        ? undefined
        : `预期可见文本与给定值一致，实际${actual ? `包含 ${actual.length} 个字符且不匹配` : '为空'}`
    }
    if (step.action === 'assertSize') {
      const box = await locator.boundingBox({ timeout: STEP_TIMEOUT })
      const size = step.axis === 'x' ? box?.width : box?.height
      if (size === undefined || Math.abs(size - step.expected) > step.tolerance) {
        return `预期 ${step.axis} 轴尺寸 ${step.expected} ± ${step.tolerance} px，实际 ${size?.toFixed(1) ?? '不可见'} px`
      }
    }
    if (step.action === 'assertNoOverflow') {
      return locator.evaluate(
        (element, axis) => {
          const styles = getComputedStyle(element)
          const horizontal = axis === 'x'
          const overflow = horizontal ? styles.overflowX : styles.overflowY
          const content = horizontal ? element.scrollWidth : element.scrollHeight
          const visible = horizontal ? element.clientWidth : element.clientHeight
          if (['auto', 'scroll'].includes(overflow)) return undefined
          if (visible && content > visible + 1) {
            return `${axis} 轴内容 ${content} px，可见区域 ${visible} px，overflow=${overflow}`
          }
          const bounds = element.getBoundingClientRect()
          for (let parent = element.parentElement; parent; parent = parent.parentElement) {
            const style = getComputedStyle(parent)
            const rule = horizontal ? style.overflowX : style.overflowY
            if (['auto', 'scroll'].includes(rule)) return undefined
            if (rule !== 'hidden' && rule !== 'clip') continue
            const box = parent.getBoundingClientRect()
            const start = horizontal ? box.left + parent.clientLeft : box.top + parent.clientTop
            const end = start + (horizontal ? parent.clientWidth : parent.clientHeight)
            const beyond = horizontal
              ? Math.max(start - bounds.left, bounds.right - end)
              : Math.max(start - bounds.top, bounds.bottom - end)
            if (beyond > 1)
              return `${axis} 轴目标超出祖先裁剪区域 ${Math.round(beyond)} px（overflow=${rule}）`
          }
          if (horizontal && bounds.width > innerWidth + 1) return '目标宽度超过当前视口'
          return undefined
        },
        step.axis,
        { timeout: STEP_TIMEOUT }
      )
    }
    return undefined
  }, signal)
}

export function assertRoute(
  page: Page,
  path: string,
  signal: AbortSignal,
  startedAt?: number
): Promise<void> {
  return expectEventually(
    async () =>
      matchesRoute(page.url(), path)
        ? undefined
        : `当前路径与预期不符，实际 ${safeRoute(page.url())}`,
    signal,
    startedAt
  )
}

export async function describeStepFailure(
  error: unknown,
  action: BrowserStep['action'],
  locator?: Locator
): Promise<string> {
  if (error instanceof BrowserAssertionError) return error.message
  const message = error instanceof Error ? error.message : ''
  if (/strict mode violation/i.test(message)) {
    const count =
      Number(/resolved to (\d+) elements/i.exec(message)?.[1]) ||
      (await locator?.count().catch(() => undefined))
    return `定位不唯一${count && count > 1 ? `，实际匹配 ${count} 个候选` : '，请检查目标及其 scope'}。请使用精确名称或缩小范围`
  }
  if (/intercepts pointer events/i.test(message))
    return '目标被其他元素遮挡，点击在等待期限内未完成'
  if (/not editable|not enabled/i.test(message)) return '目标在等待期限内仍不可编辑或未启用'
  if (/timeout/i.test(message)) return `${action} 超时，目标未达到所需的可见性或可操作状态`
  if (action === 'screenshot')
    return message.startsWith('截图元素超过') ? message : '截图采集或保存失败'
  if (/locator|selector/i.test(message)) return `${action} 定位失败，请检查选择器和目标状态`
  return `${action} 执行失败，请检查浏览器和页面状态`
}
