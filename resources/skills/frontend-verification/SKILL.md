---
name: frontend-verification
description: 验证本地前端渲染和交互，排查白屏、路由、权限和宿主依赖，用临时 Playwright 脚本预览真实组件并回传截图。
enabled: true
---

## 确定范围

- 从用户目标、改动和已有证据判断还有哪些结果值得确认。局部字号、颜色、文案等可直接检查的改动通常只看代码。移动端截断、遮挡或截图需求用实际视口。页面新增、迁移或交互修复时，可以从关键路径中选出最容易漏掉、最依赖运行状态的场景，优先实际操作和断言。
- 等功能可运行后集中验证。追加要求只补相关场景，除非代码、数据、视口或运行版本变化。
- 遵守当前模式、工具偏好、计划限制和用户明确要求。用户要求无截图时，省略全部 `screenshot` 步骤并设 `captureOnFailure: false`。

## 选入口和步骤

1. 读取项目启动脚本、路由和日志，复用工作区现有开发服务。需要启动时用 `bash` 的 `run_in_background` 获取实际端口。保护他人已有的服务，只停止本任务自行启动且无人复用的服务。
2. 从路由创建处和启动配置核对基址及模式。Hash 模式可能使用 `http://localhost:5173/#/orders`，History 模式可能使用 `http://localhost:5173/orders`。一次 `browser_verify` 使用一个回环地址和一个视口。`assertRoute` 对比实际业务路径，存在 `#/` 时以它为准。用独有控件或数据行进一步确认身份与加载完成。
3. 首选 `role` 加精确 `name`、`label` 或 `testId`。重复的操作按钮用 `scope` 限定到商品行或弹窗。使用 `css` 时检查单元素动作定位唯一。用真实按键和 Locator 操作。
4. 先确认弹窗可见，再验证 Escape 或取消会关闭。用 `assertCount` 检查数量，`assertText` 检查精确可见文本，`assertSize` 检查指定轴向的像素尺寸，`assertNoOverflow` 检查内容裁剪。动作成功后继续断言业务结果。
5. 每批最多 24 步、3 张主动截图。关键状态按顺序取证，标签描述用户可识别的页面状态。截元素可专注局部变化，遮挡和浮层优先截含背景的视口。用 `mask` 指定需要遮罩的字段，登录和实际写入使用测试账号与测试数据。

## 诊断和选择验证方式

- 白屏、错误页或跳转时，用 `{"action":"inspect"}` 检查当前路由、文本长度、控件和数据行数量、加载及权限提示。结合控制台分类、失败请求、项目入口和现有测试判断运行条件。检查动态模块是否加载，区分宿主、子应用和热更新服务。单个 404 不能说明后端未启动。
- 按验收目标选择可行方案。真实联调优先使用可用的测试环境。校对视觉时，可以复用组件示例、测试夹具、语言包和宿主样式。没有现成 Mock 目录时也可以临时挂载真实组件，在组件边界提供模拟数据，或在隔离浏览器中模拟本地测试接口。组件单测无法证明布局、遮挡和交互效果。
- 例如检查列表，先执行 `assertVisible` 等待表格首行或空态，再截图。检查迁移时，可以让旧版和新版加载相同测试数据、语言和视口，分别测量控件位置，再核对图像中的差异。

## 临时脚本和截图

需要自定义准备、测量或模拟时，可单独调用 `browser_verify({"prepareScript":true})`。结果的 `metadata.directory` 是本任务独立临时目录，`metadata.playwright` 是扩展自带的 Playwright 入口。通过正常授权的 `bash` 工具在该目录写入并运行临时 Node 脚本，无需修改项目依赖。可按项目情况改写下例，使用返回的两个绝对路径作为命令行参数。

```js
// node preview.cjs "<playwright>" "<directory>"
const { chromium } = require(process.argv[2])
const path = require('node:path')

async function preview() {
  const launch = channel => chromium.launch({ channel, headless: true })
  const browser = await launch('chrome').catch(() => launch('msedge'))
  try {
    const context = await browser.newContext({
      viewport: { width: 1400, height: 800 }, serviceWorkers: 'block',
    })
    const origin = 'http://localhost:5173'
    await context.route('**/*', route => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== origin || request.method() !== 'GET') return route.abort()
      if (url.pathname === '/api/orders') {
        return route.fulfill({ json: [{ id: 'DEMO-001', name: '示例订单' }] })
      }
      return route.continue()
    })
    const page = await context.newPage()
    await page.goto(origin + '/#/orders')
    await page.getByText('DEMO-001', { exact: true }).waitFor({ timeout: 8000 })
    await page.screenshot({
      path: path.join(process.argv[3], 'orders.png'), animations: 'disabled',
      mask: [page.locator('input[type=password], [data-sensitive]')],
    })
  } finally {
    await browser.close()
  }
}
preview().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
```

仅访问本地测试页面，用隔离上下文和虚构数据。保留用户浏览器与真实登录状态的隔离，避免真实写操作。根据页面额外遮罩敏感区域。用户要求无截图时只做测量和断言，省略截图及导入。

脚本完成后单独调用 `browser_verify({"importScreenshots":[{"file":"orders.png","label":"订单列表（模拟数据）"}]})`。按序导入 1 至 3 张 PNG，每张最大 8 MB、2560 × 1600 像素。仅用当前临时目录内的文件名。任务结束自动清理该目录，已导入的截图随会话保留。说明哪些结果基于模拟预览、哪些来自真实联调，以及仍未验证的部分。

## 对照与复验

- 迁移前从旧版源码、产品需求与可运行页面列出验收清单。在相同数据、语言、视口与操作顺序下分别运行新旧页面。逐项记录期望、实际、证据与结果。
- 首个失败后阅读失败步骤、定位和关联网络诊断。确认 HMR 生效或重新进入页面，再从可重复的前置状态复测。提交、导入和删除类操作先确认数据状态。仅在同地址和视口下、上一批已恢复前置状态时传 `reusePage: true`。
- 报告区分程序断言、模型实际核对的截图和未覆盖项。截图文件与程序通过记录分别说明。普通浏览器里模拟的 VS Code 页面只用于验证组件，宿主消息、权限和恢复通过 F5 检查。
