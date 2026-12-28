const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const http = require('node:http')
const path = require('node:path')
const { PNG } = require('pngjs')
const { VisualPreviewTool } = require('../../out/core/tools/preview/VisualPreviewTool')

async function test(archive) {
  const workspace = await fs.mkdtemp(path.join(__dirname, '.preview-'))
  let visits = 0
  const server = http.createServer((req, res) => {
    if (req.url === '/private') return res.writeHead(302, { Location: '/login' }).end()
    if (req.url === '/login')
      return res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end('<main>Sign in <input type=password></main>')
    if (req.url !== '/sample') return res.writeHead(404).end()
    visits++
    res
      .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      .end(
        '<style>body{background:white}button{font-size:34px}aside{display:none}button:hover+aside{display:block;background:rgb(25,70,195);height:64px}</style>' +
          '<main aria-busy="true" style="height:90vh"></main><script>' +
          'fetch("/data").then(r=>r.json()).then(item=>{document.querySelector("main").innerHTML="<button>"+item.name+"</button><aside role=tooltip>"+item.name+"</aside>";setTimeout(()=>{document.body.style.background="rgb(192,226,245)";document.querySelector("main").removeAttribute("aria-busy")},400)})</script>'
      )
  })
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + server.address().port + '/sample'
    const tool = new VisualPreviewTool(workspace, archive)
    const hover = await tool.execute({
      label: '商品悬浮',
      simulated: true,
      script:
        "await page.route('**/data',r=>r.fulfill({json:{name:'Orchid'}}));" +
        "await openPage('" +
        url +
        "'); await page.getByRole('button',{name:'Orchid'}).hover();" +
        "return page.getByRole('tooltip')",
    })
    assert.equal(hover.success, true, hover.error)
    assert.equal(visits, 1)
    assert.equal(hover.screenshots.length, 1)
    assert.match(hover.screenshots[0].label, /模拟/)
    const png = await fs.readFile(
      path.join(archive, 'screenshots', hover.screenshots[0].id + '.png')
    )
    assert.deepEqual(png, Buffer.from(hover.metadata.image.base64, 'base64'))
    const { data, width } = PNG.sync.read(png)
    assert.deepEqual([...data.subarray(0, 3)], [192, 226, 245])
    const pos = (width * 80 + 400) * 4
    assert.deepEqual([...data.subarray(pos, pos + 3)], [25, 70, 195])
    console.log('PASS：一次调用完成首次请求模拟、真实 hover、等待加载结束、单图归档和回传')
    await fs.writeFile(
      path.join(workspace, 'vite.config.mjs'),
      "import vue from '@vitejs/plugin-vue';export default {plugins:[vue()]}"
    )
    await fs.writeFile(
      path.join(workspace, 'Card.vue'),
      '<template><button>真实组件</button></template><style>body{background:rgb(240,210,170)}</style>'
    )
    const component = await tool.execute({
      label: '组件',
      script:
        "await vite('/',{html:" +
        JSON.stringify(
          '<div id="app"></div><script type="module">import {createApp} from "vue";import Card from "/Card.vue";createApp(Card).mount("#app")</script>'
        ) +
        "});await capture(page.getByRole('button',{name:'真实组件'}));throw new Error('after capture')",
    })
    assert.equal(component.success, true, component.error)
    assert.match(component.screenshots[0].label, /模拟/)
    assert.match(component.content, /保留/)
    const frame = PNG.sync.read(Buffer.from(component.metadata.image.base64, 'base64'))
    assert.deepEqual([...frame.data.subarray(0, 3)], [240, 210, 170])
    assert.equal(
      (await fs.readdir(workspace)).some(name => name.endsWith('.html')),
      false
    )
    console.log('PASS：临时 Vite 挂载独立 Vue 组件及真实样式，后续脚本失败时保留已截画面')
    await fs.writeFile(path.join(workspace, 'blank.html'), '<canvas></canvas>')
    const empty = await tool.execute({
      label: '空白',
      script: "await openPage('blank.html');return page.locator('canvas')",
    })
    assert.equal(empty.success, false)
    assert.match(empty.error, /空白/)
    assert.equal(empty.screenshots, undefined)
    const login = async route =>
      tool.execute({
        label: '表单',
        script: "await openPage('" + new URL(route, url).href + "');return page.getByRole('main')",
      })
    const redirected = await login('/private')
    assert.match(redirected.error, /身份验证/)
    assert.equal(redirected.screenshots, undefined)
    assert.equal((await login('/login')).success, true)
    console.log('PASS：过滤意外登录跳转，保留明确指定的登录页预览')
    const abort = new AbortController()
    const pending = tool.execute(
      { label: '取消', script: 'await new Promise(()=>setInterval(()=>{},5000))' },
      { signal: abort.signal }
    )
    setTimeout(() => abort.abort(), 500)
    assert.equal((await pending).outcome, 'cancelled')
    console.log('PASS：空白画布不回传，取消中止脚本')
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    if (path.dirname(workspace) === __dirname && path.basename(workspace).startsWith('.preview-')) {
      await fs.rm(workspace, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}
module.exports = { test }
