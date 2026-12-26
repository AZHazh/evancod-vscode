/// <reference lib="dom" />
import type { Locator, Page } from 'playwright-core'
import {
  STEP_TIMEOUT,
  type BrowserSelector,
  type BrowserStep,
  type BrowserTarget,
} from './BrowserInput'
import { BrowserAssertionError } from './BrowserInspector'

export function locate(root: Page | Locator, target: BrowserSelector): Locator {
  if ('role' in target)
    return root.getByRole(target.role as Parameters<Page['getByRole']>[0], {
      name: target.name,
      exact: true,
    })
  if ('label' in target) return root.getByLabel(target.label, { exact: true })
  if ('testId' in target) return root.getByTestId(target.testId)
  // 显式限制为 CSS，避免 Playwright 自动识别 XPath 等选择器引擎。
  return root.locator(`css=${target.css}`)
}

export async function locateTarget(page: Page, target: BrowserTarget): Promise<Locator> {
  if (!target.scope) return locate(page, target)
  const scope = locate(page, target.scope)
  await scope.waitFor({ state: 'attached', timeout: STEP_TIMEOUT })
  return locate(scope, target)
}

export async function performAction(
  page: Page,
  action: Extract<BrowserStep, { action: 'click' | 'fill' | 'press' }>,
  locator?: Locator
): Promise<void> {
  if ('response' in action && action.response) {
    const expected = action.response
    const origin = new URL(page.url()).origin
    const [response] = await Promise.all([
      page.waitForResponse(
        candidate => {
          const url = new URL(candidate.url())
          return (
            url.origin === origin &&
            url.pathname === expected.path &&
            candidate.request().method() === expected.method
          )
        },
        { timeout: STEP_TIMEOUT }
      ),
      performInput(page, action, locator),
    ])
    if (response.status() !== expected.status) {
      throw new BrowserAssertionError(
        `预期响应为 HTTP ${expected.status}，实际 HTTP ${response.status()}`
      )
    }
    return
  }
  return performInput(page, action, locator)
}

async function performInput(
  page: Page,
  action: Extract<BrowserStep, { action: 'click' | 'fill' | 'press' }>,
  locator?: Locator
): Promise<void> {
  switch (action.action) {
    case 'click':
      return locator!.click({ timeout: STEP_TIMEOUT })
    case 'fill':
      return locator!.fill(action.value, { timeout: STEP_TIMEOUT })
    case 'press':
      if (locator) return locator.press(action.key, { timeout: STEP_TIMEOUT })
      return page.keyboard.press(action.key)
  }
}

export async function captureScreenshot(
  page: Page,
  masks: BrowserTarget[],
  target?: Locator
): Promise<Buffer> {
  if (target) {
    const bounds = await target.boundingBox({ timeout: STEP_TIMEOUT })
    if (bounds && (bounds.width > 2560 || bounds.height > 1600)) {
      throw new Error('截图元素超过 2560 × 1600 像素，请缩小截取范围')
    }
  }
  await page.evaluate(async () => {
    // 资源慢或读取失败时仍允许取现场图，避免耗尽整批预算。
    await Promise.race([
      Promise.allSettled(
        Array.from(document.images)
          .filter(
            image => image.getBoundingClientRect().top < innerHeight && image.loading !== 'lazy'
          )
          .map(image => image.decode())
      ),
      new Promise(resolve => window.setTimeout(resolve, 200)),
    ])
    await new Promise(resolve => requestAnimationFrame(resolve))
  })
  const masking = [
    page.locator(
      'input[type=password], input[autocomplete^=cc-], input[autocomplete="one-time-code"], input[autocomplete="username"], input[type=email], input[name*=token i], input[name*=secret i], input[name*=password i], [data-sensitive]'
    ),
    ...masks.map(mask => locate(mask.scope ? locate(page, mask.scope) : page, mask)),
  ]
  const options = {
    animations: 'disabled',
    caret: 'hide',
    scale: 'css',
    mask: masking,
    maskColor: '#202124',
    timeout: STEP_TIMEOUT,
  } as const
  return target ? target.screenshot(options) : page.screenshot(options)
}
