// 此文件仅在独立 Node 进程运行。预览脚本拥有本地命令权限，不能在扩展宿主中加载。
const fs = require('node:fs/promises')
const path = require('node:path')
const { createRequire } = require('node:module')
const { pathToFileURL, fileURLToPath } = require('node:url')
const { chromium } = require('playwright-core')
const { PNG } = require('pngjs')

const workspace = process.argv[2]
const tempDir = process.cwd()
const localHttps = process.argv[3] === 'local-https'
const projectRequire = root => createRequire(path.join(root, 'package.json'))
const loopback = url =>
  !url.username &&
  !url.password &&
  ['http:', 'https:'].includes(url.protocol) &&
  (['localhost', '[::1]'].includes(url.hostname) || /^127(\.\d+){3}$/.test(url.hostname))
function localFile(url) {
  if (url.protocol !== 'file:' || url.host) return false
  try {
    const file = fileURLToPath(url)
    return [workspace, tempDir].some(root => {
      const rel = path.relative(root, file)
      return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
    })
  } catch {
    return false
  }
}
let failure = '预览脚本未完成'
let browser, server
let captured = false

async function run() {
  const launch = channel => chromium.launch({ channel, headless: true, timeout: 5000 })
  failure = '无法启动 Chrome 或 Edge'
  browser = await launch('chrome').catch(() => launch('msedge'))
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: 'block',
    acceptDownloads: false,
    ignoreHTTPSErrors: localHttps,
  })
  context.setDefaultTimeout(5000)
  context.setDefaultNavigationTimeout(8000)
  // 只给本地开发站点放行自签证书。默认禁止未模拟的写操作。
  await context.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url())
    const asset =
      !localHttps &&
      url.protocol === 'https:' &&
      ['image', 'font', 'stylesheet', 'media'].includes(request.resourceType())
    if (['GET', 'HEAD'].includes(request.method()) && (loopback(url) || localFile(url) || asset))
      return route.continue()
    return route.abort('blockedbyclient')
  })
  const page = await context.newPage()
  page.on('popup', popup => void popup.close().catch(() => {}))
  page.on('response', response => {
    if ([401, 403].includes(response.status())) failure = '页面请求被拒绝，缺少授权或测试数据'
    if (response.request().isNavigationRequest() && response.status() >= 400) {
      failure = '页面入口 HTTP ' + response.status()
    }
  })

  let entry
  async function openPage(address) {
    const url = /^https?:\/\//i.test(address)
      ? new URL(address)
      : pathToFileURL(path.resolve(workspace, address))
    if (!localFile(url) && !loopback(url)) throw new Error('invalid address')
    entry = url
    const response = await page.goto(url.href, { waitUntil: 'domcontentloaded' })
    if (response && !response.ok()) throw new Error('navigation failed')
  }

  // 可选的 Vite 快捷入口。用真实项目配置转换内存里的组件入口，不写入项目路由。
  async function vite(route = '/', options = {}) {
    if (server) throw new Error('only one Vite server')
    failure = '项目的本地 Vite 服务无法启动，请确认依赖与配置'
    const root = path.resolve(workspace, options.root || '.')
    if (root !== workspace && !root.startsWith(workspace + path.sep))
      throw new Error('invalid root')
    const mod = await import(pathToFileURL(projectRequire(root).resolve('vite')).href)
    const createServer = mod.createServer || mod.default?.createServer
    server = await createServer({
      root,
      cacheDir: path.join(tempDir, 'vite-cache'),
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, strictPort: false, open: false, hmr: false },
    })
    await server.listen()
    const base = new URL(server.resolvedUrls.local[0])
    const target = new URL(route.replace(/^\//, ''), base)
    if (target.origin !== base.origin || !loopback(target)) throw new Error('invalid entry')
    if (options.html) {
      await fs.writeFile('component-preview', '')
      const html = await server.transformIndexHtml(target.pathname, options.html)
      await page.route(
        url => url.origin === target.origin && url.pathname === target.pathname,
        route =>
          route.request().isNavigationRequest()
            ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: html })
            : route.fallback()
      )
    }
    failure = '页面或组件未能完成渲染'
    await openPage(target.href)
  }

  async function capture(target, masks = []) {
    if (captured) return
    if (!target || typeof target.waitFor !== 'function') {
      failure = '未提供能确认画面就绪的 Playwright Locator'
      throw new Error('missing locator')
    }
    await target.waitFor({ state: 'visible' })
    await target.scrollIntoViewIfNeeded()
    await page.waitForFunction(
      () => {
        const busy = document.querySelectorAll(
          '[aria-busy=true],progress:not([value]),[class*="loading-mask"],[class*="loading-overlay"]'
        )
        return ![...busy].some(el => {
          const r = el.getBoundingClientRect()
          return (
            r.width * r.height > innerWidth * innerHeight * 0.15 &&
            getComputedStyle(el).visibility !== 'hidden'
          )
        })
      },
      undefined,
      { timeout: 3000 }
    )
    await page.evaluate(async () => {
      await Promise.race([
        Promise.allSettled([
          document.fonts.ready,
          ...[...document.images]
            .filter(img => {
              const r = img.getBoundingClientRect()
              return r.top < innerHeight && r.bottom > 0 && r.width > 0
            })
            .map(img => img.decode()),
        ]),
        new Promise(resolve => setTimeout(resolve, 1500)),
      ])
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    const current = new URL(page.url())
    if (!localFile(current) && !loopback(current)) {
      failure = '没有可截图的本地页面'
      throw new Error('invalid page')
    }
    // 目标页跳转到了认证表单时，不把登录页当成业务效果。直接打开登录页仍可预览。
    const routeKey = url => url.pathname.replace(/\/$/, '') + url.hash.split('?')[0]
    if (
      entry &&
      routeKey(entry) !== routeKey(current) &&
      (await page
        .locator('input[type=password]:visible, input[autocomplete=one-time-code]:visible')
        .count())
    ) {
      failure = '页面跳转到了身份验证表单，未取得目标画面'
      throw new Error('authentication redirect')
    }
    await target.waitFor({ state: 'visible' })
    if (!(await target.evaluate(el => el.checkVisibility?.({ checkOpacity: true }) ?? true))) {
      failure = '目标仍然透明或不可见'
      throw new Error('invisible target')
    }
    const png = await page.screenshot({
      animations: 'disabled',
      caret: 'hide',
      scale: 'css',
      mask: [
        page.locator(
          'input[type=password],input[type=email],input[autocomplete=username],input[autocomplete^=cc-],input[autocomplete=one-time-code],[data-sensitive]'
        ),
        ...masks,
      ],
    })
    if (!(await target.isVisible())) throw new Error('target disappeared')
    failure = '截图为空白或尺寸超限'
    if (png.length > 8 * 1024 * 1024 || png.readUInt32BE(16) > 2560 || png.readUInt32BE(20) > 1600)
      throw new Error('oversize')
    const { data } = PNG.sync.read(png)
    if (!data.some((byte, i) => byte !== data[i % 4])) throw new Error('empty')
    await fs.writeFile('pending.png', png, { flag: 'wx' })
    await fs.rename('pending.png', 'result.png')
    captured = true
  }

  failure = '脚本未得到目标画面，请核对页面入口和所需数据'
  const script = require(path.join(tempDir, 'script.cjs'))
  const locator = await script({
    page,
    context,
    openPage,
    vite,
    capture,
    workspace,
    tempDir,
    require: projectRequire(workspace),
  })
  if (!captured) await capture(locator)
}

run()
  .catch(async error => {
    const message = String(error?.message || '')
    if (/ERR_CERT/.test(message)) failure = '本地 HTTPS 证书不受信任'
    else if (/ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE/.test(message))
      failure = '本地服务未响应，请核对地址、协议和端口'
    else if (/strict mode violation/.test(message)) failure = '目标不唯一'
    else if (error instanceof SyntaxError) failure = '预览脚本语法错误'
    else if (error?.name === 'TimeoutError' && !failure.includes('拒绝'))
      failure = '目标内容或加载状态在限时内未就绪'
    await fs.writeFile('failure.txt', failure)
    process.exitCode = 1
  })
  .finally(async () => {
    await Promise.allSettled([server?.close(), browser?.close()])
    process.exit(process.exitCode || 0)
  })
