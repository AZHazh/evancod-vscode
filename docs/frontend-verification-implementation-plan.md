# Evancod 视觉预览

## 1.2.11 的使用方式

用户可以直接说“看一下这个按钮悬浮时的实际效果”。布局、遮挡、响应式或交互状态需要看图时，模型也可以主动选择预览。用户明确不需要截图时跳过。没有额外的模式选项、技能或 L0 至 L2 分级。

模型从已经读到的代码中选一个能代表本次改动的状态，完成开发和任务复核后单独调用一次 `visual_preview`。工具返回一张浏览器视口图，聊天直接展示，支持放大、保存和重开。模型能看图时，依据实际像素给出结论。模型不能看图时，仍能把截图交给用户。一次截图只能证明当时可见的状态。

### 模型如何获取画面

1. 有可用页面时，通过 `openPage` 打开本地开发服务或工作区中的 HTML，做必要的悬浮、点击等操作。选择最终内容作为就绪标志，避免用 `body`、空容器或固定等待时间。
2. 页面依赖授权、接口或难以准备的业务数据时，如果已知组件入口与依赖，可直接挂载真实组件及样式，或在导航前为请求提供测试数据。使用模拟数据时传 `simulated: true`。使用 Vite 的内存 HTML 入口时工具自动标注模拟预览。不要仿制页面、探查账号、改动业务路由或通过 Shell 反复试错。
3. 缺少可靠入口时，说明未能确认的视觉效果。模型决定是否运行。工具执行前的普通开发操作仍由模型选择。

以下是传给工具的异步 JavaScript 函数体示例。入参 `label` 指明展示的状态，`script` 最长 8192 字符。

```js
await openPage('index.html')
await page.getByRole('button', { name: '分享文档' }).hover()
return page.getByRole('tooltip')
```

使用项目已有 Vite 配置、依赖和真实组件的示例，具体入口、样式及组件参数由模型根据项目确定。

```js
await vite('/', {
  root: 'frontend',
  html: `<div id="app"></div><script type="module">
    import { createApp } from 'vue'
    import '/src/style.css'
    import Card from '/src/Card.vue'
    createApp(Card, { title: '示例标题' }).mount('#app')
  </script>`,
})
return page.getByText('示例标题', { exact: true })
```

### 执行边界

- 主对话需要启用命令执行和会话归档。只读、计划审批前和结构化任务未完成时不开放预览。脚本与本地命令具有相同的文件和网络权限，使用现有执行和网络权限审批。脚本在独立进程运行，**没有操作系统级沙箱**。请核对脚本和可能发给模型的页面内容。
- 优先使用本机 Chrome，启动失败时尝试 Edge。无头新上下文不继承个人登录状态。默认拦截未经模拟的写请求。允许本地回环入口和工作区或临时目录下的 HTML。本地自签名站点可显式传 `localHttps: true`。浏览器的默认路由规则无法限制任意 Node 脚本。
- 通过 Playwright Locator 等待目标可见，等待常见遮罩消失，限时等待字体与可见图片，过滤纯色画面、超限截图和带密码或验证码表单的意外跳转。可用 `await capture(locator, [maskLocator])` 追加遮挡区域。只归档首张有效图，最大 2560 × 1600、8 MiB。无法自动识别所有敏感信息或判断所有页面是否加载完整。
- 工作进程预算 20 秒，覆盖启动浏览器、临时服务和渲染。模型生成、权限等待、进程清理和总结请求另计。单独调用后，无论成功、拒绝或失败，只允许无工具总结，不能继续调用 Bash 重试。用户追加新要求后可以继续工作。
- 图片原件按会话存储，模型只在本次总结时接收预览图。后续请求省略脚本正文和预览图。纯文本模型跳过图像输入，接口明确拒绝图像且尚未开始输出时可改发一次纯文本总结。历史会话兼容原有截图。

实现入口为 `src/core/engine/QueryEngine.ts`、`src/core/tools/preview/VisualPreviewTool.ts` 和 `resources/visual-preview.cjs`。测试与局限见[验收记录](frontend-verification-acceptance.md)。

---

## 历史方案（1.2.9 及更早）

**已归档**　1.2.10 已移除内置浏览器验证、模式设置和配套技能。下文仅记录 1.2.9 及更早的设计，不能作为当前版本的操作指引。原因与保留能力见[验收记录](frontend-verification-acceptance.md)。

**目标**　用户在 Evancod 中开发本地 Web 应用时，Agent 按任务选择验证深度，操作真实页面，检查结果，在聊天过程中展示关键截图。一次验证尽量只占一次工具调用。改一处字号、文字颜色等简单任务，默认产生 **0 次浏览器调用、0 张截图、0 次额外模型请求**。

**技术选型**　扩展宿主按需加载 `playwright-core`，优先本机 Chrome，启动失败时回退 Edge。复用现有工具注册、权限、Agent 循环和图片画廊。无需部署 MCP 服务或随 VSIX 分发浏览器。验证对象是扩展宿主能够访问的本地开发页面。Evancod 自身的宿主通信通过 F5 验收，普通浏览器中的模拟页面只覆盖组件行为。

## 1. 先确定什么时候运行

在用户提出需求、追加要求或完成一个可运行的功能阶段时，由当前 Agent 结合用户意图、实际改动和已有证据做判断。避免监听保存事件、按文件扩展名触发或单独请求模型分类。一个功能涉及 20 个文件时，等它可以运行再集中验证。

| 级别 | 判断依据 | 典型任务 | 执行动作 |
| --- | --- | --- | --- |
| L0 跳过 | 仅局部常量、文案或样式微调，结果可从代码确定 | 字号 14 改 16、颜色换成红色、改圆角、改标题 | 常规代码检查，跳过验证 Skill、服务探测和浏览器启动 |
| L1 视觉 | 需要实际渲染才能判断结果 | 文字截断、遮挡、响应式布局、组件重排、用户指定看效果 | 打开受影响的页面，等待目标可见，查尺寸或溢出，截取关键区域 |
| L2 交互 | 结果取决于用户操作、异步数据或多状态一致性 | 新增页面、弹窗无法打开、表单联动、旧页面迁移 | 按验收清单操作并断言，检查相关异常和请求，保留关键状态图 |

**同一种改动，验收目标决定级别。** “把标题改成 16px”走 L0。“改成 16px，确保 375px 宽时不截断”走 L1。“修改字号后下拉选项点不到”走 L2。全局字号或主题变量牵涉多个布局时，抽取受影响的代表页面做 L1。

### 1.1 控制优先级

1. 先应用工具偏好、Agent 能力、计划模式和现有权限规则。用户明确要求本次跳过浏览器时跳过。工具已禁用、无可用宿主或权限被拒时，记录具体限制，避免改走 Shell 绕过。
2. 用户明确要求截图时至少 L1，要求操作验证时 L2。若只要求“别发截图”，仍可按需求做交互断言，关闭该轮截图与自动失败截图。
3. 在根 `package.json` 新增 VS Code 设置 `evancod.frontendVerification.mode`。`auto` 为默认，按上表选择。`always` 对涉及可见界面改动的任务至少 L1。`off` 关闭自动触发，保留用户本轮明确点名验证的能力。要完全禁用工具，沿用工具偏好。纯后端任务、只读问答和方案讨论均跳过自动验证。
4. 已验证的页面状态只有在相关代码、数据、视口、用户要求或运行状态变化时才需要复验。改动后确认新版本已经生效。用户追加“顺便检查导入弹窗”时，只补缺失场景。

`auto` 的判断由主模型完成。运行时负责工具可用性、权限、输入校验及取消。用固定任务样本回放检查模型选择是否符合上表，尤其统计 L0 误触发和 L2 漏验。

### 1.2 提示词与 Skill

在 [QueryEngine.ts](../src/core/engine/QueryEngine.ts) 的 `buildFrontendVerificationPrompt()` 中仅在工具可用时加入短规则，附上当前模式。核心指引如下。

> 判断打开页面会不会改变结论。首次导航前，根据启动配置、路由、已有测试和请求代码，确认登录、宿主、语言、数据和触发条件。选取能证明最终效果的可见数据或控件。同一批完成必要操作、断言和取图。排查先用日志和 inspect，复验前确认条件发生变化。区分真实联调、模拟预览、程序断言和模型看到的画面。

新增 `resources/skills/frontend-verification/SKILL.md`，详细说明如何找启动命令、选视口与定位器、编写断言、对照新旧页面、失败后重试。Skill 仅提供操作指导，简短任务无需预先加载全文。同一上下文中已有指导时直接复用。

- [SkillManager.ts](../src/services/skill/SkillManager.ts) 目前加载全局与工作区目录。新增 `builtin` 来源，从 `context.extensionUri` 下的 `resources/skills` 加载，优先级采用工作区、全局、内置的顺序。同步检查 `SkillTool`、`buildSkillCatalog()` 和来源显示。内置文件只读。
- [打包规则](../.vscodeignore) 存在 `*.md` 排除项。检查 VSIX 清单，确保上述 Skill 实际入包，必要时显式放行。验证安装包内的技能发现与调用。
- 设置在 [ChatService.ts](../src/services/chat/ChatService.ts) 创建引擎时读取，按轮传入。`off` 时关闭该 Skill 的自动建议。禁用工具时，模型收到的工具清单与提示词均应反映禁用状态。

## 2. 实施顺序

建议按下列顺序逐项提交和验收。先用明确指令跑通工具，最后启用自动判断，便于定位误触发与执行失败。

| 阶段 | 实施内容 | 通过条件 |
| --- | --- | --- |
| A　可执行工具 | 注册 `browser_verify`、管理浏览器、定义和校验步骤、实现取消 | 一个调用完成打开页面、点击、断言、截图、关闭弹窗。失败定位到具体步骤 |
| B　聊天展示 | 存储图片引用、传递事件、图片分组、历史恢复 | 三张图同组可展开、放大、切换，重开会话可见 |
| C　模型看图 | 打通三类 API 的多图输入、请求预算及纯文本降级 | 实际出站请求携带选中的图片，模型能够指出画面中的可验证差异 |
| D　自动触发 | 接入第 1 节的规则、设置及内置 Skill | 微调默认跳过，显式要求有效，迁移按验收清单验证 |
| E　回归与发包 | 故障注入、计时、F5 与 VSIX 安装验证 | 第 7 节的用例逐项有结果，记录测试环境和未覆盖项 |

### 2.1 现有入口与变更位置

| 位置 | 改动 |
| --- | --- |
| 根 `package.json`、`package-lock.json` | 扩展根目录安装 `npm install --save-exact playwright-core`，作为生产依赖。选择与目标 VS Code 扩展宿主 Node 版本兼容的版本，验证 VSIX 中运行时资源完整 |
| `src/core/tools/browser/` | 新增 `BrowserVerifyTool.ts` 负责参数和结果，`BrowserManager.ts` 负责进程、上下文与取消，`BrowserActions.ts` 负责定位与动作，`BrowserInspector.ts` 负责断言与诊断，`ScreenshotStorage.ts` 负责图片引用和读写 |
| [BuiltinToolRegistry.ts](../src/core/tools/registry/BuiltinToolRegistry.ts)、[ToolRegistry.ts](../src/core/tools/registry/ToolRegistry.ts) | 注册 `builtin.browser_verify`，名称 `browser_verify`，分类 `web`，能力 `execute`、`network`。扩展 `ToolContext` 传入管理器。注册阶段会用 `metadataContext` 取定义，构造器及 `getDefinition()` 保持无浏览器副作用 |
| [ChatService.ts](../src/services/chat/ChatService.ts)、[QueryEngine.ts](../src/core/engine/QueryEngine.ts) | 在宿主服务持有管理器，通过引擎配置与 `initializeTools()` 注入。沿用 `ToolProfileService` 和 `RuntimeProfileResolver` 的快照、只读限制及 `requestPermissionIfNeeded()` |
| [ToolExecutor.ts](../src/core/tools/execution/ToolExecutor.ts)、[ToolOrchestrator.ts](../src/core/tools/execution/ToolOrchestrator.ts) | 透传取消信号、图片引用和多图结果。浏览器调用按顺序运行，保持在只读缓存与并发白名单之外。同一组参数重跑时重新操作当前页面 |
| [src/types/index.ts](../src/types/index.ts)、[src/types/messages.ts](../src/types/messages.ts)、[webview/src/types/index.ts](../webview/src/types/index.ts) | 在工具结果、转录和 UI 类型增加可选截图引用。历史消息缺少字段时按旧路径渲染 |
| [WebviewManager.ts](../src/services/webview/WebviewManager.ts)、[sessionSerialization.ts](../src/services/persistence/sessionSerialization.ts) | 处理按需取图、会话序列化与恢复，见第 5 节 |

## 3. 工具接口与执行约定

首版一次调用验证 **一个 URL、一个视口、一组有序步骤**。模型根据用户需求和源码选出目标，宿主在本地执行完整批次。桌面和移动端各自成批。新旧项目使用不同页面与独立上下文。

### 3.1 输入示例

下面的页面、按钮和数据均为联调示例。选用真实页面的可访问名称、列名和测试数据。

```json
{
  "url": "http://localhost:5173/products",
  "viewport": { "width": 1280, "height": 800 },
  "steps": [
    { "action": "assertVisible", "target": { "role": "heading", "name": "商品管理" } },
    { "action": "screenshot", "label": "商品列表", "scene": "products", "ready": { "testId": "product-DEMO-001" } },
    { "action": "click", "target": { "role": "button", "name": "新增" } },
    { "action": "assertVisible", "target": { "role": "dialog", "name": "新增商品" } },
    { "action": "assertVisible", "target": { "label": "商品名称" } },
    { "action": "screenshot", "target": { "role": "dialog", "name": "新增商品" }, "label": "新增商品" },
    { "action": "press", "key": "Escape" },
    { "action": "assertHidden", "target": { "role": "dialog", "name": "新增商品" } },
    { "action": "click", "target": { "role": "button", "name": "导入" } },
    { "action": "assertCount", "target": { "testId": "import-instruction" }, "expected": 7 },
    { "action": "screenshot", "target": { "role": "dialog", "name": "导入商品" }, "label": "导入说明" }
  ]
}
```

### 3.2 参数校验

用 [Tool.ts](../src/core/tools/base/Tool.ts) 的 `ToolParameter` 声明 `steps.items.properties` 和动作枚举。`ToolExecutor` 的通用校验仅覆盖顶层类型，工具需在启动浏览器前校验整批步骤、必填字段、数值范围、互斥定位字段和 URL。可用现有 Zod 依赖。出错时指出从 1 开始的步骤号和字段名。

| 动作 | 输入与判定 |
| --- | --- |
| `click`、`fill` | 必填 `target`，输入另需 `value`。使用 Locator 的真实操作与可操作性检查 |
| `press` | 必填 `key`，可选 `target`。省略目标时通过当前页面键盘发送 |
| `assertRoute` | `path` 使用业务路径。优先对比 `#/` 路由，普通地址对比 pathname。显式指定 `#/orders` 时要求 Hash 模式。查询参数和普通锚点不参与匹配 |
| `inspect` | 返回当前步骤的脱敏路由、DOM 计数、权限及加载状态。用可见目标断言进一步确认页面身份 |
| `assertResponse` | 检查本批导航开始后观察到的同源 Fetch/XHR。按 `response.path`、`method`、`status` 匹配，默认 GET、200。点击或按键触发的请求用 `click.response` 或 `press.response`，动作前开始监听 |
| `assertVisible`、`assertHidden` | 等待指定目标可见或隐藏。验证关闭前先证明曾经打开 |
| `assertText`、`assertCount` | 必填 `target` 和 `expected`，分别检查可见文本和匹配数量。数量断言允许多匹配 |
| `assertNoOverflow` | 目标的内容尺寸、可见尺寸与裁剪规则共同判定。指定检查方向 `axis` 为 `x` 或 `y`，排除有意滚动的容器 |
| `screenshot` | 必填 `label`。用 `ready` 等待唯一可见的最终状态，用 `target` 指定裁剪元素，省略裁剪时截视口。`scene` 区分场景，复验沿用。`diagnostic:true` 只放入详情。验收登录、密码或权限页本身需指定 `expectAccessPage:true` 和 `ready` |

优先使用 `getByRole` 配合精确名称、`getByLabel`、`getByTestId`。确需 CSS 时允许 `{ "css": "..." }` 并校验唯一性。重复行内“编辑”按钮先以指定商品行作为 `scope` 缩小范围，再查按钮。匹配歧义返回候选数量和简要名称。避免直接取首个、强制点击、固定坐标或 `element.click()`。限制输入为声明式动作，浏览器端脚本限宿主实现的固定检查函数。

建议首版默认视口 1280 × 800、每批最多 24 步、3 张主动截图，单步 5 秒、导航 15 秒、整批 45 秒。预算从实际执行开始计时，独立记录授权等待和服务启动。对超限输入提前报错并提示分批。以上为可调初值。

### 3.3 结果与失败语义

下面是 `ToolResult.metadata.verification` 的失败示例。`ToolResult.content` 放一句简短摘要，`success` 为 `false`，正文与错误信息均保持可读。

```json
{
  "status": "failed",
  "completedSteps": 9,
  "failedStep": 10,
  "reason": "导入说明应有 7 条，实际 5 条",
  "skippedSteps": [11],
  "screenshots": [
    { "id": "shot-a", "label": "商品列表", "step": 2, "mime": "image/png" },
    { "id": "shot-b", "label": "新增商品", "step": 6, "mime": "image/png" },
    { "id": "shot-c", "label": "导入说明数量不符", "step": 10, "mime": "image/png" }
  ]
}
```

- `passed` 仅表示指定的页面断言通过。`observed` 表示仅观察页面、匹配路由或导入脚本截图。`failed` 表示断言失败或操作失败。`blocked` 用于缺浏览器、服务不可达、仅观察时页面仍空白或提示无权限等。取消沿用 `ToolOutcome.cancelled`，权限拒绝沿用 `rejected`。截图采集、图像送达、模型视觉判断分别记录。
- 步骤失败即停止依赖它的后续操作。保留已通过步骤，允许时追加一张失败现场图，最多额外一张。失败截图本身出错时保留首个失败原因。截图是显式交付项却无法保存时标记未完成。
- 输出失败步骤、预期、实际、脱敏后的当前路由和关联错误。返回少量可见候选，供 Agent 调整定位。区别业务断言失败、遮挡、超时和环境问题。复验从可重复的前置状态开始，避免盲目重放提交、导入、删除。

### 3.4 同一次调用准备会话、数据与截图

已有可用测试环境时直接验证。需要校对界面且已知本地测试数据结构时，可以在普通批次附带下列字段。具体键名、数据和路径由模型依据源码选择。完整示例见旧版内置技能。

```json
{
  "fixtures": {
    "storage": [{ "area": "session", "key": "demoUser", "value": "sample" }],
    "responses": [{ "path": "/api/products", "json": "[{\"id\":\"DEMO-001\"}]" }]
  }
}
```

- 提供 `fixtures` 时始终新建临时上下文，禁止 `reusePage`。应用脚本运行前注入虚构的 localStorage 或 sessionStorage 数据，最多 16 项。导航前注册最多 24 条同源模拟响应，精确匹配方法与路径，忽略查询参数。仅接受可解析的 JSON 字符串。
- 默认放行同源文档和静态资源的 GET，拦截未匹配的 Fetch/XHR 和 HTTP 写请求。此模式不提供系统级网络隔离。查看 `metadata.verification.preview.hits` 中各响应的命中次数与 `missing` 中的脱敏未匹配请求。使用 `assertResponse` 确认必要接口发生，再用 `ready` 确认数据已经渲染。
- 模拟状态仅限本地界面预览，禁止使用真实凭据。授权提示、工具展示与会话输入隐藏模拟内容，截图仍会展示渲染的数据。结果标注“模拟数据”，不据此声称真实授权或接口已经通过。

### 3.5 独立预览与脚本截图

主模型根据现有证据选择常规浏览器验证、现成的项目测试环境或临时脚本。看到白屏时核对 Hash 路由、页面挂载和资源加载。单个接口的 404 无法确定后端是否启动。真实联调受阻时，可独立挂载真实组件、加载宿主样式与语言包，在测试边界提供模拟数据。

1. 单独调用 `browser_verify({"prepareScript":true})`，获取当前任务的 `metadata.directory`、`metadata.playwright` 和 `metadata.runner`。在临时目录中调用 `require(runner).preview({url, file, setup, ready})`，导航前在 `setup` 注册模拟宿主、语言和接口，在 `ready` 中验证真实渲染的目标。省略 `file` 时只检查。避免向业务项目写临时路由或修改鉴权。
2. 沿用 `bash` 的命令权限和取消机制，运行临时脚本。使用隔离浏览器、本地测试页面和虚构数据。脚本自行遮罩截图敏感区域，禁止截图时只执行测量或断言。示例见 旧版内置技能。
3. 单独调用 `browser_verify({"importScreenshots":[{"file":"orders.png","label":"订单列表（模拟数据）"}]})`。每批接收 1 至 3 张本任务临时目录内的普通 PNG，单张不超过 8 MB、2560 × 1600。校验后重新编码并复用截图归档、聊天和视觉请求通道。任务结束清理临时目录。
4. 按证据报告组件视觉、交互和真实联调各自的覆盖范围。模型无需按特定框架、项目名称或任务等级执行固定分支。

## 4. 执行策略与准确度

### 4.1 运行一批验证

1. **确定入口。** Agent 读取项目脚本、路由和启动日志，优先复用当前工作区的开发服务。需要启动时，沿用 `bash` 的 `run_in_background`，从输出获取实际端口，等待服务就绪。页面身份还需由路由和独有标题或控件确认，防止连错项目或把登录页当目标页。
2. **按需启动。** 第一次执行时动态加载 `playwright-core`，在扩展宿主所在机器上通过 `chromium.launch` 优先无头启动 Chrome，失败时回退 Edge。复用最近成功的通道。两者均不可用时返回环境原因。远程宿主需在同一环境内有可用浏览器及目标服务。
3. **隔离并复用。** 宿主复用浏览器进程，同一时刻合并并发启动请求。按工作区、会话、任务和目标站点隔离 `BrowserContext`。同一上下文的步骤串行执行。每批从指定入口进入，修改后等待 HMR 生效或刷新并确认新状态。复验失败不沿用上一批的通过结果。
4. **执行与观察。** 导航前绑定 `pageerror`、`console`、`requestfailed`、`response`。用目标控件、预期响应、数据行或加载标识消失作为就绪条件。HTTP 4xx/5xx 通过响应事件检查。记录与当前步骤相关的错误，区分预期校验响应和静态资源噪声。每批结束移除监听器。需要响应作为验收条件时，先注册等待再触发动作，不能只凭 HTTP 200 判定业务成功。
5. **取证。** 等待关键字体、图片和布局稳定，截图时暂停动画。优先截变更区域，必要时保留上下文。模型发起一次工具调用，宿主按顺序完成全部动作、断言和截图，再将结果交回 Agent。失败时由模型针对证据修复。
6. **取消与释放。** `ToolExecutor.cancelAll()` 当前主要处理等待和 Bash 取消。给浏览器执行传递 `AbortSignal`，取消时终止排队和后续步骤，关闭对应页面或上下文，中断在途等待，丢弃迟到的成功事件。任务结束释放任务上下文。浏览器无活跃任务后建议空闲 60 秒关闭，宿主退出时统一释放。仅停止本次启动且无人复用的服务。

首版仅接受本地开发站点的 HTTP(S) URL，解析后检查回环主机及顶层跳转。浏览器使用隔离的临时配置。用户名、令牌、Cookie 和表单私密值不写入报告。截图前遮罩敏感字段。需要登录或实际写数据时使用可用的测试账号与测试数据。缺少对应条件时，明确已验证到哪一步。

### 4.2 迁移任务按验收清单对照

先从旧项目源码、产品需求和可运行页面列出验收点，避免只根据新版现有元素生成断言。新旧页面使用相同测试数据、视口、语言和操作顺序。以下为商品管理示例，具体期望值从旧版提取。

| 场景 | 程序检查 | 视觉检查 |
| --- | --- | --- |
| 列表与查询 | 基础和高级字段、查询与重置后的结果、动态列及展开行 | 表头对齐、分页和窄屏滚动 |
| 新增 | 必填提示、动态属性、条码增删、取消后状态 | 两列布局、错误提示和底部操作区 |
| 编辑 | 选定同一商品，检查初始值、联动与取消后数据 | 长字段截断、滚动后按钮可达 |
| 导入 | 逐项核对说明文本与顺序、ZIP 入口、失败明细下载 | 提示文字、上传区与错误状态 |

按场景记录“期望、实际、证据、通过／失败／未验证”。例如发现旧版有 7 条说明、新版显示 5 条时，列出缺失的两条原文。若首版动作只能打开上传对话框，文件处理和下载内容另用已有业务测试核验，标为独立验收项。旧版无法启动时，记录静态源码对照的范围。修复后重跑失败场景及共享组件受影响的场景。

## 5. 截图、会话与聊天展示

**交付效果**　常规截图通过 `ready`、可见内容断言或局部目标确认后才有资格进入结果区。空白或单色、仍在加载、意外登录拦截、未确认目标的试拍与失败批次标为 `diagnostic`，在工具详情中查看。脚本导入前由脚本验证目标，导入时另检查单色。模型仍应复核是否有错误内容或翻译缺失。

同一轮按 `scene` 选最后一张有效结果。默认按页面路径、Hash 路由、视口、批内截图位置区分，脚本导入默认按文件名。不同状态或不同视口需要同时保留时，用不同的显式标识。按 PNG 指纹合并完全相同的图像，重复调用会收到提示。工具详情保留原始步骤记录。重开历史会话时应用同一套展示规则。

### 5.1 一份原图，多处使用

1. `ScreenshotStorage` 复用 [toolResultContext.ts](../src/core/tools/execution/toolResultContext.ts) 生成的会话归档目录，在其 `screenshots/` 子目录保存原始 PNG。`ChatService` 已通过 `toolResultStorageRoot` 传入扩展全局存储。宿主生成不可冲突的图片 ID，先写临时文件再原子改名，落盘成功才发布引用。同批完全相同的图可复用文件，保留各自步骤标签。
2. 将第 3 节的 `screenshots` 作为唯一引用列表。`ToolExecutor` 将引用映射到可选的 `tool_result.screenshots`，与 `toolUseId`、`sessionId` 对应。模型侧的工具消息也保存轻量引用。避免把原图塞进 JSON 字符串、工具日志、转录或上下文摘要。
3. 通过 `ChatService` 的 `tool_result` 分支、Webview 的 `upsertToolResult` 以及历史转录重建路径传递引用。`prepareSessionForPersistence` 对带截图引用的工具消息移除可重建的运行时图像块。保留用户附件及既有生图历史。删除会话时在 `deleteSession()` 两个返回路径之前安排清理，先取消写入，确认删除持久化成功后仅清理该会话的截图。
4. 新增按 ID 取图的消息对，参数为 `sessionId`、`imageId`、`requestId` 和 `size: thumbnail | original`。宿主验证 ID 属于目标会话，从该会话目录读取并返回数据。在缩略图进入视区时加载，放大后读取原图。缓存以会话和图片 ID 为键并限制容量。切换会话时丢弃过期响应，缺图显示“截图已失效”。保存图片复用 `image.save` 的保存对话框。

### 5.2 Webview 分组

- [chat.ts](../webview/src/stores/chat.ts) 与 [MessageList.vue](../webview/src/components/chat/MessageList.vue) 将 `screenshots` 从工具结果按 `toolUseId` 关联到调用，覆盖实时流和重载历史。当前 `toolResultMap` 仅摘取 `content/isError/outcome`，这里要同步扩展。
- 在 [activityGrouping.ts](../webview/src/utils/activityGrouping.ts) 生成独立图片展示项。相邻的图片查看记录按原顺序合并，遇正文、其他操作、交互或轮次边界结束分组。保留原始调用、授权记录和错误详情，同一截图在一个位置展示一次。兼容已有 `read_file` 图片预览，读取入口见 [FileReadTool.ts](../src/core/tools/file/FileReadTool.ts)。
- [conversationGrouping.ts](../webview/src/utils/conversationGrouping.ts) 会折叠已完成轮次。在这里将图片展示项与最终答复一起保留在外层。同步处理 `MessageList.vue`、`TurnActivityGroup.vue` 的渲染分支和稳定 ID。新增 `ImageViewGroup.vue`，复用 [InlineImageGallery.vue](../webview/src/components/chat/InlineImageGallery.vue) 和现有大图弹窗。
- 预留缩略图尺寸。图片加载完毕时，正在查看历史的用户保留滚动位置，处于底部的用户继续跟随输出。检查窄侧栏、深浅主题、键盘操作和错误占位。

## 6. 让模型真正收到图片

当前 [ToolExecutor.ts](../src/core/tools/execution/ToolExecutor.ts) 的 `buildVisionBlocks()` 读取单个 `metadata.image`。`read_file` 已能输出一张图片。两种 OpenAI 适配器的工具分支当前只取 `message.content`。完整验收需要检查发往模型的请求体和返回结果。

- 扩展多图处理，兼容单图。工具文本保留断言结果。构造本次请求副本时，按步骤交替添加图片说明和图片块。优先失败现场与用户要求的状态。超过预算时按目标裁剪或分批，保留原图供聊天查看。记录哪些图已发送，历史轮次默认只带摘要和引用。
- 复用现有上下文预算和压缩流程。新图片的尺寸、模型输入能力及剩余预算在发请求前确认。保留工具调用与结果的配对，避免在每轮重复发送同一组原图。
- 适配器只转换出站请求副本，按模型与供应商支持情况处理。模型仅支持文本、图片读取失败或上游明确拒绝图片时，保留程序检查和聊天图片，标明视觉检查未完成。重发请求时复用已完成的工具结果。

| 适配器 | 实施要求 |
| --- | --- |
| [AnthropicClient.ts](../src/core/services/api/AnthropicClient.ts) | 复用 `tool_result.content` 中的文本与图片块，测试多图顺序及多工具配对 |
| [OpenAIResponsesClient.ts](../src/core/services/api/OpenAIResponsesClient.ts) | 支持结构化工具输出时，将 `function_call_output.output` 映射成 `input_text` 与 `input_image`。兼容网关只支持字符串时，先发送全部工具结果，再附带关联调用 ID 的多模态输入。核对流式与非流式入口 |
| [OpenAIChatClient.ts](../src/core/services/api/OpenAIChatClient.ts) | 保留每条 `role=tool` 文本及 `tool_call_id`。同一批工具结果全部配对后，在请求副本追加一条带步骤说明和 `image_url` 的多模态用户消息。复用已有用户图片转换，避免向真实会话插入虚构用户发言 |

验证报告应明确区分结果。例如“新增和编辑弹窗可以打开，导入说明缺两条。已核对三张截图，未执行真实导入。”截图保存在磁盘、用户看到图片、模型收到图片分别需要独立证据。

## 7. 验收与性能

### 7.1 回归清单

- [ ] **触发**　在 `auto` 下回放“改文字颜色”“改字号”“换标题”及一个纯后端任务。开发服务探测、启动浏览器、验证工具、截图和额外分类请求均为 0。追加“给我看截图”后能单独触发 L1。
- [ ] **范围**　“修复移动端溢出”只检查有关视口。“迁移商品管理”覆盖清单内各状态。确认 `always`、`off`、禁用工具、计划模式、追加要求与明确跳过的行为。
- [ ] **准确度**　用现有 [流程图测试页](../webview/tests/diagram-preview.ts) 验证打开、尺寸放大 25%、Esc 关闭。注入永久遮罩、360ms 临时遮罩、缩放失效与 Esc 失效。临时遮罩消失后成功，其余三种均应失败并指出原因。另测同名按钮、数据延迟、空列表、HTTP 500 和错误路由。
- [ ] **图片**　工具返回 3 张图，顺序、标签、放大、切换、保存、折叠、重启恢复正常。覆盖缺图、失败现场、取消、历史消息、用户上传图片及 `image_gen`。会话文件中没有新增的重复截图 Base64。
- [ ] **视觉**　使用隔离的模拟请求检查三种协议，覆盖多图、多工具、压缩及文本降级。再选一个可用的视觉模型，用图片内独有且未出现在工具文本中的标识验证实际可见性，确认能发现视觉问题、修复并重新截图。
- [ ] **生命周期**　无浏览器、浏览器崩溃、服务端口变化、登录拦截、任务中止、两个并行会话、删除会话、扩展退出均能恢复或明确报错。确认无串图、重复提交和遗留的自有浏览器进程。
- [ ] **安装包**　F5 验证宿主与 Webview 消息交互。安装新 VSIX 后验证内置 Skill、浏览器依赖、权限和图片恢复。记录所用宿主 Node、浏览器及驱动版本。

### 7.2 性能基线与复测

前期在本机 Windows、Node.js 22.14、Edge 159、`playwright-core` 1.64.1 上使用真实 Vue 流程图组件做过局部测量。页面以 1280 × 800 渲染，每轮打开弹窗、放大、Esc 关闭并捕获 3 张 PNG。以下仅供定位回归，未计入模型推理、API 网络、扩展消息传输与图片持久化。

| 指标 | 已有样本 |
| --- | --- |
| 同组热页面对照，各 12 次，中位数 | DOM 直接点击 226ms，单次 CDP 坐标点击 262ms，Playwright Locator 296ms |
| 另一轮复用页面，12 次，中位数 | 3 张截图 233ms，仅交互断言 99ms |
| 重新导航并验证，6 次，中位数 | 347ms |
| 一次成功的冷启动，分别计时 | 模块加载 344ms，浏览器启动 496ms，页面就绪 1053ms，首次验证 451ms |
| 本次测试页单独构建 | 24.26s。另一次构建后启动 Edge 曾超时，冷启动成功率需单独统计 |

直接调用 DOM 在永久遮挡时误报通过。单次坐标点击在临时遮挡时误报失败。Playwright Locator 在两种场景下均按预期处理。这里比较的是具体点击策略。

复测时固定浏览器版本、视口、数据和操作顺序。通过 [现有浏览器回归脚本](../webview/tests/run-browser-tests.cjs) 的页面入口增加独立工具集成用例，实际调用 `browser_verify`。分别记录冷启动、首次页面加载、热页面复验、刷新复验、截图处理、模型往返以及总耗时。每种热场景至少运行 20 次，报告中位数、P95、超时和误判次数。用现有性能日志记录耗时及数量，省略图片和页面原文。

首版建议验收目标为同机同页热验证 3 张图的本地执行中位数 ≤ 500ms、P95 ≤ 1s。一个成功批次只调用一次验证工具。将业务接口延迟、模型时间和人工授权等待单列。先满足故障用例，再通过复用进程、避免重复构建、减少无关截图优化耗时。

### 7.3 仓库验证命令

在仓库根目录按阶段执行。新增宿主测试放在 `src/core/tools/browser/__tests__/` 下，使用 `*.test.ts`，同步加入 [tsconfig.tests.json](../tsconfig.tests.json) 的 `include` 和根 `package.json` 的 `test:unit` 显式清单。Webview 纯逻辑测试加入 `webview/tests/conversation.test.ts`，真实组件测试按现有浏览器脚本接入。

```powershell
npm run compile
npm run lint
npm run test:unit
npm --prefix webview test
npm --prefix webview run build
npm --prefix webview run test:browser
npm run package
```

宿主联调时分别启动 `npm run watch` 和 `npm run dev:webview`，按 F5 打开扩展开发宿主。在本地测试项目依次执行下列三条请求，核对工具调用记录、截图、模型结论和重开会话后的展示。

1. “把商品列表标题字号从 14px 改成 16px。”
2. “确认商品列表在 375px 宽度下标题不会截断，给我看截图。”
3. “验证商品新增、编辑和导入弹窗，逐项核对导入说明，发现问题就修复并复验。”

交付时附上实际执行的命令、验证范围、截图和性能记录。某项受环境限制时列明原因和剩余验收项。
