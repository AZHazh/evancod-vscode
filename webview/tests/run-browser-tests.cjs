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
      if (pathname === '/panel.html' || pathname === '/chat.html' || pathname === '/tasks.html') {
        // 模拟宿主：文档位置与扩展资源目录不同，脚本使用绝对资源 URI。
        const page = pathname === '/chat.html' ? 'chat-scroll.html'
          : pathname === '/tasks.html' ? 'task-panel.html' : 'diagram-preview.html'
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
        input: ['diagram-preview.html', 'chat-scroll.html', 'task-panel.html']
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
    await call('Page.navigate', { url: `${origin}/tasks.html` })
    const taskScreenshots = path.resolve(__dirname, '../../.tmp/task-panel-screenshots')
    await fs.mkdir(taskScreenshots, { recursive: true })
    const screenshot = async name => {
      const shot = await call('Page.captureScreenshot', { format: 'png' })
      await fs.writeFile(path.join(taskScreenshots, name), Buffer.from(shot.data, 'base64'))
    }
    const panelVisible = () => evaluate('Boolean(document.querySelector(".task-panel"))')
    const moveAway = () => call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 100, y: 100 })
    const entryPeeked = () => evaluate(`(() => {
      const button = document.querySelector('.task-trigger')
      if (!button) return false
      const bounds = button.getBoundingClientRect()
      return bounds.width > 10 && bounds.width <= 20.5 && bounds.height <= 44.5
        && Number(getComputedStyle(button.querySelector('.task-trigger__content')).opacity) < 0.05
    })()`)
    const hoverEntry = async () => {
      const point = await evaluate(`(() => {
        const bounds = document.querySelector('.task-trigger').getBoundingClientRect()
        return { x: innerWidth - 10, y: bounds.top + bounds.height / 2 }
      })()`)
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
      await until(() => evaluate(`(() => {
        const bounds = document.querySelector('.task-trigger').getBoundingClientRect()
        return bounds.right <= innerWidth + 0.5 && bounds.height >= 77.5
          && Number(getComputedStyle(document.querySelector('.task-trigger__content')).opacity) > 0.95
      })()`), '悬停展开完整按钮')
    }
    const clickElement = async selector => {
      const point = await evaluate(`(() => {
        const bounds = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()
        return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 }
      })()`)
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
      await call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point })
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point })
    }
    const openPanel = async () => {
      await hoverEntry()
      await clickElement('.task-trigger')
    }
    const panelSettled = () => evaluate(`(() => {
      const slot = document.querySelector('.task-panel-slot')
      const panel = document.querySelector('.task-panel')
      if (!slot || !panel || slot.getAnimations().length) return false
      const fullHeight = panel.getBoundingClientRect().height + parseFloat(getComputedStyle(panel).marginBottom)
      return slot.getBoundingClientRect().height >= fullHeight - 1
    })()`)
    const closePanel = async () => {
      await until(panelSettled, '任务卡展开完成')
      await clickElement('[aria-label=关闭任务面板]')
      await until(async () => !await panelVisible(), '任务卡收起完成')
      await until(entryPeeked, '关闭任务卡后回到半隐藏状态')
    }
    const assertFadeIn = async selector => {
      await until(() => evaluate(`document.querySelector(${JSON.stringify(selector)})?.getAnimations()
        .some(animation => animation.transitionProperty === 'opacity')`), `${selector} 渐入动画`)
      const opacity = await evaluate(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)})
        const animation = element.getAnimations().find(item => item.transitionProperty === 'opacity')
        animation.pause()
        animation.currentTime = Number(animation.effect.getComputedTiming().activeDuration) / 2
        const opacity = Number(getComputedStyle(element).opacity)
        animation.finish()
        return opacity
      })()`)
      assert.ok(opacity > 0 && opacity < 1, `${selector} 渐入过程中应为半透明`)
    }
    await until(entryPeeked, '初始半隐藏按钮')
    assert.equal(await panelVisible(), false, '默认只展示边缘按钮，点击后才打开任务卡')
    assert.equal(await evaluate('Boolean(document.querySelector(".top-bar .task-trigger"))'), false)
    assert.equal(await evaluate('Boolean(document.querySelector(".chat-view__conversation .task-trigger"))'), true)
    await hoverEntry()
    assert.equal(await panelVisible(), false, '悬停只展开按钮，不打开任务卡')
    assert.equal(await evaluate('document.querySelector(".task-trigger").textContent.trim()'), '1')
    assert.equal(await evaluate('Boolean(document.querySelector(".task-trigger svg"))'), true)
    assert.equal(await evaluate(`(() => {
      const button = document.querySelector('.task-trigger').getBoundingClientRect()
      const icon = document.querySelector('.task-trigger svg').getBoundingClientRect()
      const count = document.querySelector('.task-trigger__count').getBoundingClientRect()
      return button.height > button.width && count.top >= icon.bottom
        && Math.abs(icon.left + icon.width / 2 - count.left - count.width / 2) <= 1
    })()`), true, '入口纵向展开，图标在上、数量在下')
    await moveAway()
    await until(entryPeeked, '移出按钮后平滑收回')
    await evaluate('document.querySelector(".task-trigger").focus()')
    await until(() => evaluate(`(() => {
      const button = document.querySelector('.task-trigger')
      return button.getBoundingClientRect().height >= 77.5
        && Number(getComputedStyle(button.querySelector('.task-trigger__content')).opacity) > 0.95
    })()`), '键盘聚焦也可展开入口')
    await evaluate('document.querySelector(".task-trigger").blur()')
    await until(entryPeeked, '失焦后收回')
    await evaluate('window.taskPanelHarness.setTasks("first", 1)')
    assert.equal(await panelVisible(), false, '刷新同一批任务应保留关闭状态')
    await openPanel()
    await assertFadeIn('.task-panel-slot')
    const intermediateHeight = await evaluate(`(() => {
      const slot = document.querySelector('.task-panel-slot')
      const animation = slot.getAnimations().find(item => item.transitionProperty === 'grid-template-rows')
      animation.pause()
      animation.currentTime = Number(animation.effect.getComputedTiming().activeDuration) * 0.15
      const height = slot.getBoundingClientRect().height
      const fullHeight = document.querySelector('.task-panel').getBoundingClientRect().height + 8
      animation.play()
      return { height, fullHeight }
    })()`)
    assert.ok(intermediateHeight.height > 0 && intermediateHeight.height < intermediateHeight.fullHeight,
      '任务卡高度应连续展开，不应一帧跳到完整高度')
    await until(panelVisible, '侧边入口恢复任务面板')
    assert.match(await evaluate('document.querySelector(".task-panel").textContent'), /#1 first 的任务 1/)
    await moveAway()
    await until(() => evaluate('!document.querySelector(".task-trigger")'), '任务卡打开后入口消失')
    await closePanel()
    await evaluate('window.taskPanelHarness.setTasks("background", 2)')
    assert.equal(await panelVisible(), false, '后台会话任务不应改变当前面板的关闭状态')
    await evaluate('window.taskPanelHarness.load("second")')
    await until(entryPeeked, '切换会话默认半隐藏')
    assert.equal(await panelVisible(), false)
    await openPanel()
    await until(panelVisible, '打开当前会话任务卡')
    assert.match(await evaluate('document.querySelector(".task-panel").textContent'), /second 的任务/)
    await closePanel()
    await evaluate('window.taskPanelHarness.setTasks("second", 0)')
    await until(() => evaluate('!document.querySelector(".task-trigger")'), '无任务时隐藏入口')
    await evaluate('window.taskPanelHarness.setTasks("second", 1)')
    await assertFadeIn('.chat-view__task-launcher')
    await until(entryPeeked, '新一批任务只显示半隐藏入口')
    assert.equal(await panelVisible(), false)
    await evaluate('window.taskPanelHarness.load("first", 4, 20)')
    await until(() => evaluate(`(() => {
      const scroller = document.querySelector('.chat-scroller')
      return scroller && scroller.scrollHeight > scroller.clientHeight + 200
    })()`), '真实对话滚动区')
    const entryTop = await evaluate('document.querySelector(".task-trigger").getBoundingClientRect().top')
    await evaluate(`(() => {
      const scroller = document.querySelector('.chat-scroller')
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, bubbles: true }))
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll'))
    })()`)
    await until(() => evaluate('Boolean(document.querySelector(".back-to-latest"))'), '查看历史对话')
    assert.ok(Math.abs(await evaluate('document.querySelector(".task-trigger").getBoundingClientRect().top') - entryTop) <= 1)
    for (const width of [760, 480, 360, 320]) {
      await call('Emulation.setDeviceMetricsOverride', {
        width, height: 800, deviceScaleFactor: 1, mobile: false,
      })
      assert.equal(await evaluate(`(() => {
        const trigger = document.querySelector('.task-trigger').getBoundingClientRect()
        const messages = document.querySelector('.chat-list').getBoundingClientRect()
        const conversation = document.querySelector('.chat-view__conversation').getBoundingClientRect()
        const input = document.querySelector('.chat-input').getBoundingClientRect()
        const hit = document.elementFromPoint(conversation.right - 10, trigger.top + trigger.height / 2)
        return Math.abs(messages.width - conversation.width) <= 1
          && hit?.closest('.task-trigger') === document.querySelector('.task-trigger')
          && trigger.top >= conversation.top && trigger.bottom <= conversation.bottom
          && trigger.bottom <= input.top
      })()`), true, `浮动按钮在 ${width}px 视口内覆盖消息层，不挤压正文和输入框`)
      await hoverEntry()
      await moveAway()
      await until(entryPeeked, `${width}px 下移出后收回`)
    }
    await screenshot('narrow.png')
    await openPanel()
    await until(panelSettled, '窄窗口底部任务卡展开')
    assert.match(await evaluate('document.querySelector(".task-panel").textContent'), /first 的任务/)
    await closePanel()
    await call('Emulation.setDeviceMetricsOverride', {
      width: 760, height: 900, deviceScaleFactor: 1, mobile: false,
    })
    await screenshot('closed.png')
    await hoverEntry()
    await screenshot('hover.png')
    await clickElement('.task-trigger')
    await until(panelSettled, '底部任务卡展开')
    await screenshot('open.png')
    await closePanel()
    await call('Emulation.clearDeviceMetricsOverride')
    assert.deepEqual(browserErrors, [])
    console.log('PASS：默认半隐藏、鼠标悬停纵向展开、图标数量与键盘操作、开卡隐藏入口、平滑高度过渡、关闭后恢复入口、会话隔离、浮层命中与窄窗口正文宽度不变')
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
