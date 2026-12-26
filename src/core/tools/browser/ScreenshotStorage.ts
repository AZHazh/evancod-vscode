import { createHash, randomUUID } from 'crypto'
import * as fs from 'fs/promises'
import * as path from 'path'
import type { ScreenshotRef } from '../../../types'

const imageId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

export class ScreenshotStorage {
  private readonly directory: string
  private readonly files = new Map<string, Omit<ScreenshotRef, 'label' | 'step' | 'failure'>>()

  constructor(archiveDirectory: string) {
    this.directory = path.join(archiveDirectory, 'screenshots')
  }

  async save(
    png: Buffer,
    label: string,
    step: number,
    signal: AbortSignal,
    failure = false
  ): Promise<ScreenshotRef> {
    signal.throwIfAborted()
    const digest = createHash('sha256').update(png).digest('hex')
    let file = this.files.get(digest)
    if (!file) {
      file = {
        id: randomUUID(),
        mime: 'image/png',
        width: png.readUInt32BE(16),
        height: png.readUInt32BE(20),
      }
      const target = this.filePath(file.id)
      const temporary = `${target}.tmp`
      await fs.mkdir(this.directory, { recursive: true })
      try {
        await fs.writeFile(temporary, png, { flag: 'wx', signal })
        signal.throwIfAborted()
        await fs.rename(temporary, target)
        this.files.set(digest, file)
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => undefined)
      }
    }
    return { ...file, label, step, failure: failure || undefined }
  }

  async read(id: string): Promise<Buffer> {
    return fs.readFile(this.filePath(id))
  }

  private filePath(id: string): string {
    if (!imageId.test(id)) throw new Error('无效的截图 ID')
    return path.join(this.directory, `${id}.png`)
  }

  async discard(): Promise<void> {
    await Promise.allSettled(
      [...this.files.values()].map(file => fs.rm(this.filePath(file.id), { force: true }))
    )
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
