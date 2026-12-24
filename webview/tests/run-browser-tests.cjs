// 使用本机 Chromium 和 CDP，直接测试真实 Vue 组件、SVG 和 Canvas，无浏览器测试依赖。
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')

async function main() {
  const candidates = [process.env.BROWSER_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium', '/usr/bin/google-chrome'].filter(Boolean)
  let executable
  for (const candidate of candidates) {
    try { await fs.access(candidate); executable = candidate; break } catch { /* 下一个路径 */ }
  }
  if (!executable) throw new Error('请通过 BROWSER_PATH 指定 Chromium 浏览器')
  const { build } = await import('vite')
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'evancod-diagram-build-'))
  const server = http.createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
      if (pathname === '/panel.html' || pathname === '/chat.html') {
        // 模拟宿主：文档位置与扩展资源目录不同，脚本使用绝对资源 URI。
        const page = pathname === '/chat.html' ? 'chat-scroll.html' : 'diagram-preview.html'
        const html = await fs.readFile(path.join(output, 'tests', page), 'utf8')
        response.setHeader('Content-Type', 'text/html')
        response.end(html.replace(/(src|href)="([^"]+)"/g, (_match, attribute, value) =>
          `${attribute}="${new URL(value, `http://localhost/extension/webview/dist/tests/${page}`).pathname}"`))
        return
      }
      if (!pathname.startsWith('/extension/webview/dist/')) throw new Error('unknown resource')
      const target = path.resolve(output, pathname.slice('/extension/webview/dist/'.length))
      if (!target.startsWith(`${path.resolve(output)}${path.sep}`)) throw new Error('invalid resource')
      response.setHeader('Content-Type', target.endsWith('.js') ? 'text/javascript' : target.endsWith('.css') ? 'text/css' : 'application/octet-stream')
      response.end(await fs.readFile(target))
    } catch {
      response.statusCode = 404
      response.end()
    }
  })
  let browser
  let socket
  let profile
  try {
    await build({
      root: path.resolve(__dirname, '..'),
      build: { outDir: output, emptyOutDir: true, rollupOptions: {
        input: ['diagram-preview.html', 'chat-scroll.html']
          .map(page => path.join(__dirname, page)),
        output: { entryFileNames: '[name].js' },
      } },
      logLevel: 'error',
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const origin = `http://127.0.0.1:${address.port}`
    profile = await fs.mkdtemp(path.join(os.tmpdir(), 'evancod-diagram-test-'))
    browser = spawn(executable, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
    ], { windowsHide: true, stdio: 'ignore' })
    browser.on('error', error => { throw error })
    const until = async (operation, description) => {
      const deadline = Date.now() + 45_000
      while (Date.now() < deadline) {
        const value = await operation()
        if (value) return value
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      throw new Error(`超时：${description}`)
    }
    const port = await until(async () => {
      try { return (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0] } catch { return null }
    }, '启动浏览器')
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
    let sequence = 0
    const pending = new Map()
    const browserErrors = []
    socket.onmessage = event => {
      const message = JSON.parse(event.data)
      if (message.id) {
        const call = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) call.reject(new Error(message.error.message))
        else call.resolve(message.result)
      } else if (message.method === 'Runtime.exceptionThrown') {
        browserErrors.push(message.params.exceptionDetails.text)
      }
    }
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence
      pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
      return result.result.value
    }
    await call('Runtime.enable')
    await call('Page.navigate', { url: `${origin}/panel.html` })
    await until(() => evaluate('Boolean(document.querySelector(".mermaid-diagram .diagram-status"))'), '流程图生成提示')
    assert.match(await evaluate('document.querySelector(".mermaid-diagram .diagram-status").textContent'), /正在生成流程图/)
    assert.equal(await evaluate('document.querySelectorAll(".mermaid-diagram pre, .mermaid-diagram details").length'), 0)
    assert.equal(await evaluate('document.querySelectorAll(".diagram-svg svg").length'), 0)
    const source = 'flowchart TD\n subgraph 流程\n A[开始] -->|继续| B[完成]\n end'
    const markdown = `\`\`\`mermaid\n${source}\n\`\`\``
    const update = (content, streaming = false) => evaluate(`window.diagramHarness.update(${JSON.stringify(content)}, ${streaming})`)
    await update(markdown, true)
    await until(() => evaluate('Boolean(document.querySelector(".diagram-svg svg"))'), '流程图渲染')
    assert.match(await evaluate('document.querySelector(".diagram-svg").textContent'), /开始/)
    assert.equal(await evaluate('document.querySelectorAll(".mermaid-diagram pre, .mermaid-diagram details").length'), 0)
    const labelColors = () => evaluate('[...document.querySelectorAll(".diagram-svg svg text, .diagram-svg svg tspan")].map(label => getComputedStyle(label).fill)')
    const darkColors = await labelColors()
    assert.ok(darkColors.length >= 4)
    assert.ok(darkColors.every(color => color === 'rgb(85, 183, 255)'))
    await evaluate('document.querySelector("button[title=复制为代码]").click()')
    await until(() => evaluate('window.diagramHarness.copied'), '复制代码')
    assert.equal(await evaluate('window.diagramHarness.copied'), source)
    await evaluate('[...document.querySelectorAll("button")].find(b => b.textContent.includes("下载 PNG")).click()')
    await until(() => evaluate('window.diagramHarness.posted.length'), 'PNG 导出')
    const saved = await evaluate('window.diagramHarness.posted[0]')
    assert.equal(saved.type, 'image.save')
    assert.equal(Buffer.from(saved.data.base64, 'base64').subarray(1, 4).toString(), 'PNG')
    // 检查独立 PNG 的实际像素，确保导出也包含蓝色文字。
    assert.ok(await evaluate(`(async () => {
      const image = new Image()
      image.src = 'data:image/png;base64,' + window.diagramHarness.posted[0].data.base64
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = image.width; canvas.height = image.height
      const context = canvas.getContext('2d')
      context.drawImage(image, 0, 0)
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
      let bluePixels = 0
      for (let i = 0; i < pixels.length; i += 4) {
        if (Math.abs(pixels[i] - 85) < 12 && Math.abs(pixels[i + 1] - 183) < 12 && pixels[i + 2] > 240) bluePixels++
      }
      return bluePixels > 20
    })()`))
    await evaluate('document.querySelector("button[title=放大预览]").click()')
    await until(() => evaluate('Boolean(document.querySelector("[role=dialog]"))'), '放大预览')
    assert.equal(await evaluate('[...document.querySelectorAll(".diagram-preview-svg text")].every(label => getComputedStyle(label).fill === "rgb(85, 183, 255)")'), true)
    await update(`${markdown}\n\n后续输出`, true)
    await until(() => evaluate('document.body.textContent.includes("后续输出")'), '流式更新')
    assert.equal(await evaluate('document.querySelectorAll("[role=dialog]").length'), 1)
    await evaluate('document.querySelector("button[title=放大]").click()')
    await evaluate('document.querySelector("[role=dialog] button").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))')
    await until(() => evaluate('!document.querySelector("[role=dialog]")'), 'Escape 关闭')
    await update(`${markdown}\n\n${markdown}`)
    await until(() => evaluate('document.querySelectorAll(".diagram-svg svg").length === 2'), '多图渲染')
    const ids = await evaluate('[...document.querySelectorAll(".diagram-svg > svg")].map(svg => svg.id)')
    assert.equal(new Set(ids).size, 2)
    await evaluate('document.body.className = "vscode-light"')
    await until(async () => {
      const colors = await labelColors()
      return colors.length >= 8 && colors.every(color => color === 'rgb(0, 106, 177)')
    }, '浅色主题蓝色文字')
    await update('```mermaid\ninvalid diagram\n```')
    await until(() => evaluate('Boolean(document.querySelector(".diagram-error"))'), '语法错误回退')
    assert.equal(await evaluate('document.querySelectorAll(".mermaid-diagram pre, .mermaid-diagram details").length'), 0)
    await update('<img src=x onerror="window.injected=true">\n\n' + markdown)
    await until(() => evaluate('Boolean(document.querySelector(".diagram-svg svg"))'), '安全渲染')
    assert.equal(await evaluate('window.injected === true'), false,
      await evaluate('document.querySelector(".markdown-content").innerHTML.slice(0, 300)'))
    assert.deepEqual(browserErrors, [])
    console.log('PASS：流式生成不展示源码、深浅主题蓝色文字、SVG 渲染、复制代码、蓝字 PNG 导出、放大预览、更新保留、多图隔离、错误提示与安全渲染')
    await call('Page.navigate', { url: `${origin}/chat.html` })
    await until(() => evaluate('Boolean(window.scrollHarness && document.querySelector(".chat-scroller"))'), '对话列表挂载')
    const gap = () => evaluate(`(() => {
      const el = document.querySelector('.chat-scroller')
      return el.scrollHeight - el.scrollTop - el.clientHeight
    })()`)
    const append = text => evaluate(`window.scrollHarness.append(${JSON.stringify(text)})`)
    await until(async () => await gap() <= 2, '初始会话滚到底部')
    assert.ok(await evaluate('document.querySelector(".chat-scroller").scrollHeight > 5000'))
    await evaluate(`window.initialRows = [...document.querySelectorAll('[data-message-id]')];
      window.removedRows = 0;
      window.rowObserver = new MutationObserver(records => {
        for (const record of records) for (const node of record.removedNodes)
          if (node instanceof HTMLElement && node.hasAttribute('data-message-id')) window.removedRows++
      });
      window.rowObserver.observe(document.querySelector('.chat-scroller__content'), { childList: true })`)
    for (let index = 0; index < 8; index++) {
      await append(`\n\n短段落 ${index}。`)
      await until(() => evaluate(`document.querySelector('.chat-scroller__content').textContent.includes('短段落 ${index}。')`), '短增量 Markdown 渲染')
      await until(async () => await gap() <= 2, '短增量保持底部跟随')
    }
    assert.equal(await evaluate('window.removedRows'), 0)
    assert.equal(await evaluate('window.initialRows.every(row => row.isConnected)'), true)
    // 增量和用户上滚发生在同一轮任务中，已排队的自动跟随必须失效。
    const heldTop = await evaluate(`(async () => {
      window.scrollHarness.append(${JSON.stringify('\n\n排队中的输出。')})
      await window.scrollHarness.nextTick()
      const el = document.querySelector('.chat-scroller')
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, bubbles: true }))
      el.scrollTop -= 240
      return el.scrollTop
    })()`)
    for (let index = 0; index < 8; index++) {
      await append(`\n\n查看历史时继续输出 ${index}。`)
      await until(() => evaluate(`document.querySelector('.chat-scroller__content').textContent.includes('查看历史时继续输出 ${index}。')`), '上滚后的后台增量')
      assert.ok(Math.abs(await evaluate('document.querySelector(".chat-scroller").scrollTop') - heldTop) <= 2)
    }
    assert.equal(await evaluate('Boolean(document.querySelector(".back-to-latest"))'), true)
    assert.equal(await evaluate('window.removedRows'), 0)
    assert.equal(await evaluate('window.initialRows.every(row => row.isConnected)'), true)
    const screenshots = path.resolve(__dirname, '../../.tmp/chat-scroll-screenshots')
    await fs.mkdir(screenshots, { recursive: true })
    const historyScreenshot = await call('Page.captureScreenshot', { format: 'png' })
    await fs.writeFile(path.join(screenshots, 'viewing-history.png'), Buffer.from(historyScreenshot.data, 'base64'))
    await evaluate('document.querySelector(".back-to-latest").click()')
    await until(async () => await gap() <= 2, '回到最新')
    // 即使只上滚 8px，也不能因为仍接近底部而擅自恢复自动跟随。
    const smallScrollTop = await evaluate(`(() => {
      const el = document.querySelector('.chat-scroller')
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -8, bubbles: true }))
      el.scrollTop -= 8
      return el.scrollTop
    })()`)
    await append('\n\n小幅上滚后的输出。')
    await until(() => evaluate(`document.querySelector('.chat-scroller__content').textContent.includes('小幅上滚后的输出。')`), '小幅上滚后的增量')
    assert.ok(Math.abs(await evaluate('document.querySelector(".chat-scroller").scrollTop') - smallScrollTop) <= 2)
    for (const [description, event] of [
      ['键盘上滚', "new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true })"],
      ['滚动条拖动', "new PointerEvent('pointerdown', { bubbles: true })"],
    ]) {
      await evaluate('document.querySelector(".back-to-latest").click()')
      const top = await evaluate(`(() => {
        const el = document.querySelector('.chat-scroller')
        el.dispatchEvent(${event})
        el.scrollTop -= 120
        return el.scrollTop
      })()`)
      await append(`\n\n${description}后的输出。`)
      await until(() => evaluate(`document.querySelector('.chat-scroller__content').textContent.includes('${description}后的输出。')`), description)
      assert.ok(Math.abs(await evaluate('document.querySelector(".chat-scroller").scrollTop') - top) <= 2)
    }
    await evaluate('document.querySelector(".back-to-latest").click()')
    await evaluate('window.scrollHarness.addTool()')
    await until(() => evaluate('Boolean(document.querySelector(".tool-activity__details"))'), '工具详情展开')
    await evaluate('document.querySelector(".tool-call button").click()')
    await until(async () => await gap() <= 2, '工具详情保持底部跟随')
    await evaluate('window.scrollHarness.finishTool()')
    await until(() => evaluate('document.querySelector(".tool-activity").textContent.includes("搜索结果")'), '工具结果到达')
    await until(async () => await gap() <= 2, '工具结果保持底部跟随')
    const latestScreenshot = await call('Page.captureScreenshot', { format: 'png' })
    await fs.writeFile(path.join(screenshots, 'following-latest.png'), Buffer.from(latestScreenshot.data, 'base64'))
    await evaluate('document.querySelector(".scroll-test-shell").style.height = "400px"')
    await until(async () => await gap() <= 2, '视口改变保持底部跟随')
    await evaluate('window.rowObserver.disconnect(); window.scrollHarness.load("another-session", 12)')
    await until(() => evaluate(`Boolean(document.querySelector('[data-message-id="another-session:live"]'))`), '切换会话')
    await until(async () => await gap() <= 2, '切换会话定位最新')
    assert.deepEqual(browserErrors, [])
    console.log('PASS：短增量自动跟随、历史节点不回收、上滚取消排队滚动、历史位置稳定、小幅上滚不抢位置、回到最新、工具详情与结果更新、视口改变和会话切换')
    await call('Page.navigate', { url: `${origin}/chat.html?file-summary` })
    await until(() => evaluate('location.search === "?file-summary" && Boolean(window.scrollHarness)'), '文件总结测试页挂载')
    await evaluate('window.scrollHarness.loadFileSummary()')
    await until(() => evaluate('document.body.textContent.includes("已完成本轮修改。")'), '总结文本显示')
    assert.equal(await evaluate('document.querySelectorAll(".file-change").length'), 0)
    await evaluate('window.scrollHarness.completeFileSummary()')
    await until(() => evaluate('document.querySelectorAll(".file-change").length === 6'), '文件卡片显示')
    await until(async () => await gap() <= 2, '总结卡片显示后跟随底部')
    assert.ok(await evaluate(`(() => {
      const list = document.querySelector('.file-changes')
      const cards = list.querySelectorAll('.file-change')
      const bounds = list.getBoundingClientRect()
      return list.previousElementSibling.textContent.includes('已完成本轮修改。') &&
        Math.abs(cards[4].getBoundingClientRect().bottom - bounds.bottom) < 1 &&
        cards[5].getBoundingClientRect().top > bounds.bottom && list.scrollHeight > list.clientHeight &&
        cards[0].textContent.includes('+3') && cards[0].textContent.includes('−1')
    })()`))
    const coordinates = await evaluate(`new Promise(resolve => requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const bounds = document.querySelector('.file-changes').getBoundingClientRect()
        resolve({ x: bounds.left + 25, y: bounds.top + 25 })
      })
    }))`)
    assert.ok(await evaluate(`Boolean(document.elementFromPoint(${coordinates.x}, ${coordinates.y})?.closest('.file-changes'))`))
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...coordinates })
    await call('Input.dispatchMouseEvent', { type: 'mouseWheel', ...coordinates, deltaX: 0, deltaY: 120 })
    await until(() => evaluate('document.querySelector(".file-changes").scrollTop > 0'), '内部文件列表滚动')
    assert.ok(await gap() <= 2)
    await evaluate('[...document.querySelectorAll(".file-change")].at(-1).click()')
    assert.deepEqual(await evaluate('window.scrollHarness.posted.at(-1)'), {
      type: 'file.open', data: { path: 'D:\\Other Project\\file-6.ts', line: 6, literal: true },
    })
    assert.deepEqual(browserErrors, [])
    console.log('PASS：总结下方显示文件卡片、五张卡片高度、内部滚动和外部绝对路径打开请求')
  } finally {
    socket?.close()
    if (browser && browser.exitCode === null) {
      const exited = new Promise(resolve => browser.once('exit', resolve))
      browser.kill()
      await exited
    }
    if (server.listening) await new Promise(resolve => server.close(resolve))
    if (profile) {
      assert.equal(path.dirname(path.resolve(profile)), path.resolve(os.tmpdir()))
      assert.ok(path.basename(profile).startsWith('evancod-diagram-test-'))
      await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
    assert.equal(path.dirname(path.resolve(output)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(output).startsWith('evancod-diagram-build-'))
    await fs.rm(output, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
