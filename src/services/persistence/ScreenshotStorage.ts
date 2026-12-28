import * as fs from 'fs/promises'
import * as path from 'path'
import { randomUUID } from 'node:crypto'
import type { ScreenshotRef } from '../../types'

const imageId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

/** 新预览和历史截图共享已有的按会话读取、缩略图与清理通道。 */
export class ScreenshotStorage {
  private readonly directory: string

  constructor(archiveDirectory: string) {
    this.directory = path.join(archiveDirectory, 'screenshots')
  }

  async save(png: Buffer, label: string, signal: AbortSignal): Promise<ScreenshotRef> {
    signal.throwIfAborted()
    if (png.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452')
      throw new Error('无效 PNG')
    const width = png.readUInt32BE(16)
    const height = png.readUInt32BE(20)
    if (!width || !height || width > 2560 || height > 1600) throw new Error('无效截图尺寸')
    const id = randomUUID()
    const target = this.filePath(id)
    await fs.mkdir(this.directory, { recursive: true })
    try {
      await fs.writeFile(target, png, { flag: 'wx', signal })
      signal.throwIfAborted()
      return { id, label, step: 1, mime: 'image/png', width, height, presentation: 'result' }
    } catch (error) {
      await fs.rm(target, { force: true }).catch(() => undefined)
      throw error
    }
  }

  async read(id: string): Promise<Buffer> {
    return fs.readFile(this.filePath(id))
  }

  private filePath(id: string): string {
    if (!imageId.test(id)) throw new Error('无效的截图 ID')
    return path.join(this.directory, `${id}.png`)
  }

  async deleteSessionImages(): Promise<void> {
    if (path.basename(this.directory) !== 'screenshots') throw new Error('无效的截图目录')
    await fs.rm(this.directory, { recursive: true, force: true })
  }
}

export async function resizeScreenshot(data: Buffer, maxSide: number): Promise<Buffer> {
  if (Math.max(data.readUInt32BE(16), data.readUInt32BE(20)) <= maxSide) return data
  const { PNG } = await import('pngjs')
  const source = await new Promise<import('pngjs').PNG>((resolve, reject) => {
    new PNG().parse(data, (error, png) => (error ? reject(error) : resolve(png)))
  })
  const ratio = maxSide / Math.max(source.width, source.height)
  const width = Math.max(1, Math.round(source.width * ratio))
  const height = Math.max(1, Math.round(source.height * ratio))
  const output = new PNG({ width, height })
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const original =
        (Math.floor(((y + 0.5) * source.height) / height) * source.width +
          Math.floor(((x + 0.5) * source.width) / width)) *
        4
      output.data.set(source.data.subarray(original, original + 4), (y * width + x) * 4)
    }
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    output
      .pack()
      .on('data', chunk => chunks.push(chunk))
      .once('error', reject)
      .once('end', () => resolve(Buffer.concat(chunks)))
  })
}
