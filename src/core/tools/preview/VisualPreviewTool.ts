import { spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { z } from 'zod'
import {
  resizeScreenshot,
  ScreenshotStorage,
} from '../../../services/persistence/ScreenshotStorage'
import { Tool, type ToolDefinition, type ToolExecutionContext, type ToolResult } from '../base/Tool'

const previewInput = z.strictObject({
  label: z.string().trim().min(1).max(120),
  script: z.string().trim().min(1).max(8192),
  simulated: z.boolean().optional(),
  localHttps: z.boolean().optional(),
})

const timeoutMs = 20_000
const maxSize = 8 * 1024 * 1024

// 不将模型代码拼进 shell，也不在扩展宿主内执行。预算覆盖启动、项目服务、渲染和退出。
async function runWorker(
  directory: string,
  cwd: string,
  localHttps: boolean,
  signal: AbortSignal
): Promise<'ok' | 'failed' | 'timeout'> {
  signal.throwIfAborted()
  const entry = path.resolve(__dirname, '../../../../resources/visual-preview.cjs')
  const windows = process.platform === 'win32'
  const child = spawn(process.execPath, [entry, cwd, localHttps ? 'local-https' : 'strict'], {
    cwd: directory,
    detached: !windows,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      NODE_OPTIONS: '',
      NODE_TLS_REJECT_UNAUTHORIZED: '1',
    },
  })
  return new Promise(resolve => {
    let stopped = false
    let force: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      if (stopped || !child.pid) return
      stopped = true
      if (windows) {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
          windowsHide: true,
          stdio: 'ignore',
        })
        killer.on('error', () => child.kill())
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
      force = setTimeout(() => child.kill('SIGKILL'), 1000)
    }
    const timeout = setTimeout(stop, timeoutMs)
    signal.addEventListener('abort', stop, { once: true })
    const finish = (code: number | null) => {
      clearTimeout(force)
      clearTimeout(timeout)
      signal.removeEventListener('abort', stop)
      resolve(stopped ? 'timeout' : code === 0 ? 'ok' : 'failed')
    }
    child.once('close', finish)
    child.once('error', () => finish(null))
  })
}

async function readOutput(directory: string, file: string, limit: number) {
  const target = path.join(directory, file)
  const info = await fs.lstat(target)
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > limit ||
    (await fs.realpath(target)) !== target
  ) {
    throw new Error('invalid preview output')
  }
  return fs.readFile(target)
}

export class VisualPreviewTool extends Tool {
  readonly name = 'visual_preview'
  readonly description =
    '收尾时用独立 Node 进程运行一段 Playwright 脚本，直接回传一张真实页面效果图。仅用于视觉验收，无需完整功能测试。本轮最后单独调用一次，最长20秒，结束后只总结。'
  constructor(
    private cwd: string,
    private archive: string
  ) {
    super()
  }

  getDefinition(): ToolDefinition {
    return {
      name: this.name,
      description: this.description,
      input_schema: {
        type: 'object',
        required: ['label', 'script'],
        properties: {
          label: { type: 'string', description: '图片标题，说明展示的状态' },
          simulated: {
            type: 'boolean',
            description: '使用测试数据、模拟响应或独立组件挂载时设为 true',
          },
          localHttps: { type: 'boolean', description: '仅本地开发站点使用自签名证书时设为 true' },
          script: {
            type: 'string',
            description:
              '异步 JS 函数体，可用 page、context、workspace、tempDir、项目 require。已启动 Chrome，勿自行启动浏览器。' +
              'await openPage(本地 URL 或项目 HTML 相对路径)，或 await vite("/路由",{root:"应用目录"}) 启动项目临时 Vite 服务，可传 html 挂载真实组件。' +
              '可在导航前用 page.route 模拟接口，使用 locator.hover() 等原生 API。默认禁止未模拟的写请求。' +
              '最后 return 唯一可见的目标 Locator，例 await vite("/"); return page.getByTestId("item")。也可 await capture(locator, [需遮罩的Locator])。禁止真实凭据、修改业务文件、仿造画面或截取敏感信息。',
          },
        },
      },
    }
  }

  async execute(args: unknown, context?: ToolExecutionContext): Promise<ToolResult> {
    const parsed = previewInput.safeParse(args)
    if (!parsed.success)
      return { success: false, error: '预览需要标题和最多 8192 字符的脚本。此轮停止预览。' }
    const { script, label, simulated, localHttps } = parsed.data
    const signal = context?.signal || new AbortController().signal
    let directory: string | undefined
    try {
      signal.throwIfAborted()
      directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'evancod-visual-'))
      const source =
        'module.exports = async ({ page, context, workspace, tempDir, require, openPage, vite, capture }) => {\n' +
        script +
        '\n}\n'
      await fs.writeFile(path.join(directory, 'script.cjs'), source, { flag: 'wx' })
      const status = await runWorker(directory, this.cwd, !!localHttps, signal)
      signal.throwIfAborted()
      const png = await readOutput(directory, 'result.png', maxSize).catch(() => undefined)
      if (!png) {
        const failure = await readOutput(directory, 'failure.txt', 512).catch(() => undefined)
        const reason =
          status === 'timeout'
            ? '预览超过 20 秒，已停止'
            : failure?.toString() || '未能生成有效的本地效果图'
        return { success: false, error: reason + '。请说明未验证项，不再启动其他预览。' }
      }
      const storage = new ScreenshotStorage(this.archive)
      const mounted = await fs.stat(path.join(directory, 'component-preview')).then(
        () => true,
        () => false
      )
      const simulatedPreview = simulated || mounted
      const image = await storage.save(
        png,
        label + (simulatedPreview ? '（模拟预览）' : ''),
        signal
      )
      const small = await resizeScreenshot(png, 1440)
      return {
        success: true,
        content:
          '已截取一张效果图。仅根据实际可见内容判断视觉效果，不据此确认登录、接口或全部交互。' +
          (simulatedPreview ? '本图使用模拟条件。' : '') +
          (status !== 'ok' ? '截图后的脚本未正常完成，已保留先前画面。' : ''),
        screenshots: [image],
        metadata: { image: { mime: 'image/png', base64: small.toString('base64') } },
      }
    } catch {
      return signal.aborted
        ? { success: false, error: '预览已取消', outcome: 'cancelled' }
        : { success: false, error: '无法准备预览或保存截图。本轮停止预览。' }
    } finally {
      if (directory)
        await fs
          .rm(directory, { recursive: true, force: true, maxRetries: 3 })
          .catch(() => undefined)
    }
  }
}
