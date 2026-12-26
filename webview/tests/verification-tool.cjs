const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { BrowserManager } = require('../../out/core/tools/browser/BrowserManager')
const { BrowserVerifyTool } = require('../../out/core/tools/browser/BrowserVerifyTool')
const {
  ScreenshotStorage,
  resizeScreenshot,
} = require('../../out/core/tools/browser/ScreenshotStorage')

async function testBrowserVerification(origin, directory) {
  const manager = new BrowserManager()
  const task = {}
  const archive = path.join(directory, 'verification')
  const tool = new BrowserVerifyTool(manager, task, archive)
  const dialog = { role: 'dialog', name: '流程图放大预览' }
  const inside = css => ({ css, scope: dialog })
  const steps = [
    { action: 'assertVisible', target: { css: '.diagram-svg svg' } },
    { action: 'screenshot', label: '流程图' },
    { action: 'click', target: { css: 'button[title="放大预览"]' } },
    { action: 'assertVisible', target: dialog },
    { action: 'assertText', target: inside('button[title="适应窗口"]'), expected: '100%' },
    { action: 'screenshot', target: dialog, label: '打开预览' },
    { action: 'click', target: inside('button[title="放大"]') },
    { action: 'assertText', target: inside('button[title="适应窗口"]'), expected: '125%' },
    { action: 'screenshot', target: dialog, label: '放大 25%' },
    { action: 'press', key: 'Escape' },
    { action: 'assertHidden', target: dialog },
  ]
  const url = `${origin}/panel.html`
  const validate = (variant, configured = steps, options = {}) =>
    tool.execute({
      url: `${url}?verify=${variant}`,
      steps: configured,
      ...options,
    })
  const measure = async (variant, configured, options) => {
    const started = performance.now()
    const result = await validate(variant, configured, options)
    assert.equal(
      result.success,
      true,
      JSON.stringify(result.metadata?.verification || result.error)
    )
    return { ms: Math.round(performance.now() - started), result }
  }
  try {
    const first = await measure('normal', steps)
    const screenshots = first.result.screenshots
    assert.deepEqual(
      screenshots.map(image => image.label),
      ['流程图', '打开预览', '放大 25%']
    )
    const storage = new ScreenshotStorage(archive)
    assert.ok((await storage.read(screenshots[0].id)).length > 0)
    const thumb = await resizeScreenshot(await storage.read(screenshots[0].id), 360)
    assert.equal(thumb.readUInt32BE(16), 360)
    await measure(
      'temporary',
      steps.filter(step => step.action !== 'screenshot')
    )
    for (const [variant, step, reason] of [
      ['covered', 3, /遮挡/],
      ['zoom', 8, /不匹配/],
      ['escape', 11, /超时/],
    ]) {
      const result = await validate(variant)
      assert.equal(
        result.metadata.verification.failedStep,
        step,
        JSON.stringify(result.metadata.verification)
      )
      assert.match(result.error, reason)
      assert.equal(result.screenshots.at(-1).failure, true)
    }
    const duplicates = await validate(
      'normal',
      [
        { action: 'assertVisible', target: { css: '.diagram-svg svg' } },
        { action: 'click', target: { css: '.diagram-toolbar button' } },
      ],
      { captureOnFailure: false }
    )
    assert.match(duplicates.error, /匹配 3 个候选/)
    assert.equal(duplicates.screenshots.length, 0)
    for (const [entry, reason] of [
      ['/verification-redirect', /重定向/],
      ['/verification-error', /HTTP 500/],
      ['/unknown-route', /404/],
    ]) {
      const result = await tool.execute({ url: `${origin}${entry}`, steps })
      assert.equal(result.metadata.verification.status, 'blocked')
      assert.match(result.error, reason)
    }
    const dataUrl = `${origin}/verification-data`
    const spa = `${origin}/verification-spa`
    const shot = { action: 'screenshot', label: '独立入口' }
    const delayed = await tool.execute({
      url: spa + '#/orders?key=private-test',
      steps: [shot, { action: 'inspect' }, { action: 'assertRoute', path: '#/orders' }],
    })
    assert.equal(delayed.success, true, JSON.stringify(delayed))
    assert.equal(delayed.metadata.verification.status, 'observed')
    assert.equal(delayed.metadata.verification.inspections[0].dom.headings, 1)
    assert.equal(delayed.metadata.verification.dom.controls, 1)
    assert.ok(delayed.metadata.verification.route.endsWith('#/orders'))
    assert.doesNotMatch(JSON.stringify(delayed), /private-test/)
    const blocked = await tool.execute({ url: spa + '#/restricted', steps: [shot] })
    assert.equal(blocked.metadata.verification.status, 'blocked')
    assert.equal(blocked.metadata.verification.dom.accessWarning, true)
    assert.equal(blocked.screenshots.length, 1)
    const blank = await tool.execute({ url: spa, steps: [shot] })
    assert.equal(blank.success, false)
    assert.equal(blank.metadata.verification.dom.blank, true)
    assert.match(JSON.stringify(blank.metadata.verification.diagnostics), /路由未匹配/)
    assert.doesNotMatch(JSON.stringify(blank), /private-test/)
    const wrongHash = await tool.execute({
      url: spa + '#/orders',
      steps: [{ action: 'assertRoute', path: '/verification-spa' }],
      captureOnFailure: false,
    })
    assert.equal(wrongHash.success, false)
    assert.match(wrongHash.error, /#\/orders/)
    assert.equal(wrongHash.screenshots.length, 0)

    // 模拟独立的终端验证脚本，直接使用已打包的 Playwright，导入截图再从会话读回。
    const setup = await tool.execute({ prepareScript: true })
    const { playwright, directory: temp } = setup.metadata
    const script = path.join(temp, 'preview.cjs')
    await fs.writeFile(
      script,
      `
      const { chromium } = require(process.argv[2])
      ;(async () => {
        const launch = channel => chromium.launch({ channel, headless: true })
        const browser = await launch('chrome').catch(() => launch('msedge'))
        try {
          const page = await browser.newPage({ viewport: { width: 820, height: 600 } })
          await page.goto(process.argv[3])
          await page.getByRole('heading', { name: '订单列表' }).waitFor({ timeout: 5000 })
          await page.screenshot({ path: 'orders.png' })
        } finally { await browser.close() }
      })()
    `
    )
    const execFile = require('node:util').promisify(require('node:child_process').execFile)
    await execFile(process.execPath, [script, playwright, spa + '#/orders'], {
      cwd: temp,
      timeout: 20000,
    })
    const imported = await tool.execute({
      importScreenshots: [{ file: 'orders.png', label: '模拟订单列表' }],
    })
    assert.equal(imported.success, true, imported.error)
    assert.equal(imported.screenshots[0].width, 820)
    assert.ok((await storage.read(imported.screenshots[0].id)).length > 0)
    console.log('PASS：Hash 路由、异步首屏、空白页、权限提示、脚本截图归档')
    const button = name => ({ role: 'button', name })
    const loaded = await tool.execute({
      url: dataUrl,
      steps: [
        { action: 'assertRoute', path: '/verification-data' },
        { action: 'assertCount', target: { role: 'listitem' }, expected: 0 },
        { action: 'click', target: button('加载') },
        { action: 'assertText', target: { role: 'listitem' }, expected: '延迟数据' },
        { action: 'click', target: button('请求失败'), response: { path: '/verification-error' } },
      ],
      captureOnFailure: false,
    })
    assert.equal(loaded.metadata.verification.completedSteps, 4)
    assert.match(loaded.error, /实际 HTTP 500/)
    assert.ok(
      loaded.metadata.verification.diagnostics.some(
        entry => entry.step === 5 && entry.message.includes('HTTP 500')
      )
    )
    const wrongRoute = await tool.execute({
      url: dataUrl,
      captureOnFailure: false,
      steps: [{ action: 'assertRoute', path: '/wrong' }],
    })
    assert.match(wrongRoute.error, /当前路径与预期不符/)

    const otherTask = {}
    const other = new BrowserVerifyTool(
      manager,
      otherTask,
      path.join(directory, 'verification-other')
    )
    try {
      const [first, second] = await Promise.all([
        tool.execute({ url: dataUrl, steps: [{ action: 'click', target: button('写入') }] }),
        other.execute({
          url: dataUrl,
          steps: [{ action: 'assertText', target: { css: 'output' }, expected: 'empty' }],
        }),
      ])
      assert.equal(first.success && second.success, true)
      const retained = await tool.execute({
        url: dataUrl,
        steps: [{ action: 'assertText', target: { css: 'output' }, expected: 'written' }],
      })
      assert.equal(retained.success, true)
    } finally {
      await manager.release(otherTask)
    }
    const abort = new AbortController()
    const aborted = tool.execute({ url: `${url}?verify=covered`, steps }, { signal: abort.signal })
    setTimeout(() => abort.abort(), 200)
    assert.equal((await aborted).outcome, 'cancelled')
    const samples = { screenshots: [], assertions: [], reload: [] }
    const assertions = steps.filter(step => step.action !== 'screenshot')
    for (let i = 0; i < 20; i++) {
      samples.reload.push((await measure('normal', steps)).ms)
      samples.screenshots.push((await measure('normal', steps, { reusePage: true })).ms)
      samples.assertions.push((await measure('normal', assertions, { reusePage: true })).ms)
    }
    const statistics = values => {
      const sorted = [...values].sort((a, b) => a - b)
      return {
        n: sorted.length,
        medianMs: (sorted[9] + sorted[10]) / 2,
        p95Ms: sorted[18],
        timeouts: 0,
      }
    }
    console.log(
      'PASS：browser_verify 真实流程图、遮挡、缩放、Esc、重定向、HTTP 错误、截图持久化及取消'
    )
    console.log(
      'browser_verify timing',
      JSON.stringify({
        coldMs: first.ms,
        screenshots: statistics(samples.screenshots),
        assertions: statistics(samples.assertions),
        reload: statistics(samples.reload),
      })
    )
  } finally {
    await manager.release(task)
    await manager.dispose()
  }
}

module.exports = { testBrowserVerification }
