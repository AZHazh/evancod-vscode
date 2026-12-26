import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ToolResult } from '../base/Tool'
import type { ScriptInput } from './BrowserInput'
import type { ScreenshotStorage } from './ScreenshotStorage'

const MAX_BYTES = 8 * 1024 * 1024

// 脚本由普通 bash 工具在宿主进程外执行。本类只负责本任务的临时文件和截图归档。
export class BrowserScriptWorkspace {
  private directory?: string

  async handle(
    input: ScriptInput,
    storage: ScreenshotStorage,
    signal: AbortSignal
  ): Promise<ToolResult> {
    signal.throwIfAborted()
    if ('prepareScript' in input) {
      this.directory ??= await fs.mkdtemp(
        path.join(await fs.realpath(os.tmpdir()), 'evancod-preview-')
      )
      return {
        success: true,
        content:
          '用 bash 运行临时 Node 脚本。用 require(返回的 playwright 路径) 加载 Playwright，优先 Chrome，使用隔离上下文与本地测试数据。仅把脱敏 PNG 写入 directory，之后单独调用 importScreenshots。任务结束清理临时目录。',
        metadata: {
          directory: this.directory.split(path.sep).join('/'),
          playwright: require.resolve('playwright-core').split(path.sep).join('/'),
        },
      }
    }
    if (!this.directory) {
      return {
        success: false,
        error: '请先用 prepareScript 获取当前任务的临时目录。',
        outcome: 'retryable_error',
      }
    }

    const screenshots = []
    for (const [index, item] of input.importScreenshots.entries()) {
      signal.throwIfAborted()
      const png = await readScreenshot(this.directory, item.file, signal)
      screenshots.push(await storage.save(png, item.label, index + 1, signal))
    }
    return {
      success: true,
      content: `已导入 ${screenshots.length} 张脚本截图。请结合脚本断言和实际图像判断结果，标明使用的测试数据。`,
      screenshots,
      metadata: { verification: { status: 'observed', source: 'script', screenshots } },
    }
  }

  async dispose(): Promise<void> {
    const directory = this.directory
    if (!directory) return
    this.directory = undefined
    if ((await fs.realpath(directory)) === directory) {
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 2 })
    }
  }
}

async function readScreenshot(
  directory: string,
  file: string,
  signal: AbortSignal
): Promise<Buffer> {
  const target = path.join(directory, file)
  const info = await fs.lstat(target)
  if (
    path.dirname(target) !== directory ||
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > MAX_BYTES ||
    (await fs.realpath(target)) !== target
  ) {
    throw new Error('截图文件不符合要求')
  }
  const handle = await fs.open(target, 'r')
  try {
    const current = await handle.stat()
    if (info.dev !== current.dev || info.ino !== current.ino || current.size !== info.size) {
      throw new Error('截图文件已变更')
    }
    const bytes = Buffer.alloc(current.size)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    signal.throwIfAborted()
    // 在解码之前限制 PNG 尺寸和格式。只接收浏览器常用的非交错 8 位 RGB / RGBA。
    if (
      bytesRead !== bytes.length ||
      bytes.length < 33 ||
      bytes.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452' ||
      bytes.readUInt32BE(16) > 2560 ||
      bytes.readUInt32BE(20) > 1600 ||
      bytes[24] !== 8 ||
      ![2, 6].includes(bytes[25]) ||
      bytes[28] !== 0
    ) {
      throw new Error('不支持的截图格式')
    }
    const { PNG } = await import('pngjs')
    const image = PNG.sync.read(bytes)
    // 丢弃脚本写入的附加块，只向聊天和模型提供重新编码的像素。
    return PNG.sync.write(image)
  } finally {
    await handle.close()
  }
}
