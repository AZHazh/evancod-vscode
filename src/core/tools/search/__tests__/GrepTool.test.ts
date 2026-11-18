import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as path from 'node:path'
import type { DirEntry, IFileSystemAdapter } from '../../../../adapters/FileSystemAdapter'
import { GrepTool } from '../GrepTool'

function createSearch(files: Record<string, string>) {
  const cwd = path.resolve('grep-test-workspace')
  const contents = new Map(
    Object.entries(files).map(([file, content]) => [path.resolve(cwd, file), content])
  )
  const readFiles: string[] = []
  const fs: Pick<IFileSystemAdapter, 'readFile' | 'readDirectoryWithTypes'> = {
    async readFile(file) {
      const content = contents.get(file)
      if (content === undefined) throw new Error('File not found')
      readFiles.push(path.relative(cwd, file))
      return content
    },
    async readDirectoryWithTypes(dir) {
      const entries = new Map<string, DirEntry>()
      for (const file of contents.keys()) {
        const relative = path.relative(dir, file)
        if (relative.startsWith('..') || path.isAbsolute(relative)) continue
        const parts = relative.split(path.sep)
        const name = parts[0]
        entries.set(name, { name, isDirectory: parts.length > 1, isFile: parts.length === 1 })
      }
      return [...entries.values()]
    },
  }
  return { tool: new GrepTool(cwd, fs as IFileSystemAdapter), readFiles }
}

describe('GrepTool result bounds', () => {
  it('uses the project gitignore to exclude directories before reading their contents', async () => {
    const ignored = ['.history', '.tmp', 'tmp', 'temp', '.vscode-test', 'node_modules', 'dist']
    const { tool, readFiles } = createSearch({
      '.gitignore': ignored.map(dir => `${dir}/`).join('\n'),
      ...Object.fromEntries(ignored.map(dir => [`${dir}/index.vue`, 'storeMap'])),
      'src/nested/.history/old.vue': 'storeMap',
      'src/nested/index.vue': 'storeMap',
    })

    const result = await tool.execute({ pattern: 'storeMap' })

    assert.equal(result.success, true)
    assert.equal(result.metadata?.count, 1)
    assert.deepEqual(readFiles.filter(file => file !== '.gitignore'), [
      path.join('src', 'nested', 'index.vue'),
    ])
  })

  it('searches history, temporary and build directories when the project does not ignore them', async () => {
    const { tool } = createSearch({
      '.history/index.vue': 'storeMap', '.tmp/index.vue': 'storeMap',
      'node_modules/index.vue': 'storeMap', 'dist/index.vue': 'storeMap',
      '.git/config': 'storeMap',
    })

    const result = await tool.execute({ pattern: 'storeMap' })

    assert.equal(result.metadata?.count, 4)
    assert.ok(result.metadata?.matches.every(
      (match: { file: string }) => !match.file.startsWith('.git')
    ))
  })

  it('honors nested gitignore overrides, negations, anchored paths and directory patterns', async () => {
    const { tool } = createSearch({
      '.gitignore': '*.log\n/root-only.vue\ngenerated/\n',
      'root-only.vue': 'storeMap',
      'generated/index.vue': 'storeMap',
      'src/.gitignore': '!keep.log\nlocal.vue\n',
      'src/keep.log': 'storeMap',
      'src/drop.log': 'storeMap',
      'src/local.vue': 'storeMap',
      'src/root-only.vue': 'storeMap',
    })

    for (const searchPath of [undefined, 'src']) {
      const result = await tool.execute({ pattern: 'storeMap', path: searchPath })
      assert.equal(result.metadata?.count, 2)
      assert.deepEqual(result.metadata?.matches.map((match: { file: string }) => match.file), [
        path.join('src', 'keep.log'), path.join('src', 'root-only.vue'),
      ])
    }
  })

  it('preserves regex, file filters, case handling and line locations without duplicate bodies', async () => {
    const line = "provide('storeMap', storeMap)"
    const { tool } = createSearch({
      'src/index.vue': `unrelated\n${line}\n${line.toUpperCase()}`,
      'src/index.ts': line,
    })

    const result = await tool.execute({
      pattern: 'provide\\(', path: 'src', file_pattern: '*.vue', case_sensitive: false,
    })

    assert.equal(result.metadata?.count, 2)
    assert.equal(result.metadata?.truncated, false)
    assert.deepEqual(result.metadata?.matches, [
      { file: path.join('src', 'index.vue'), line: 2 },
      { file: path.join('src', 'index.vue'), line: 3 },
    ])
    assert.equal(JSON.stringify(result).split(line).length - 1, 1)
  })

  it('bounds an 800,000-character line while preserving a match near its end', async () => {
    const { tool } = createSearch({
      'index.vue': `unrelated\n  ${'x'.repeat(800_000)}provide('storeMap', storeMap)`,
    })

    const result = await tool.execute({ pattern: 'provide' })
    const preview = result.content!.split('\n')[3].slice(2)

    assert.equal(result.metadata?.count, 1)
    assert.equal(result.metadata?.truncated, true)
    assert.deepEqual(result.metadata?.matches, [{ file: 'index.vue', line: 2 }])
    assert.ok(preview.length <= 1000)
    assert.match(preview, /provide\('storeMap', storeMap\)/)
    assert.match(preview, /长行已截断/)
    assert.match(result.content!, /read_file/)
  })

  it('caps the complete serialized result including Unicode, escapes and metadata', async () => {
    const { tool } = createSearch({
      'index.vue': Array.from(
        { length: 100 }, (_, index) => `needle-${index} ${'中"\\\t'.repeat(400)}`
      ).join('\n'),
    })

    const result = await tool.execute({ pattern: 'needle' })

    assert.equal(result.success, true)
    assert.ok(result.metadata!.count > 0)
    assert.ok(result.metadata!.count < 100)
    assert.equal(result.metadata?.truncated, true)
    assert.equal(result.metadata?.matches.length, result.metadata?.count)
    assert.ok(
      Buffer.byteLength(JSON.stringify({ ...result, outcome: 'success' }), 'utf8') <= 32 * 1024
    )
    assert.match(result.content!, /请缩小 path 或 file_pattern/)
  })

  it('keeps the 100-match cap across files and directories', async () => {
    const { tool } = createSearch({
      'first.vue': 'needle\n'.repeat(60),
      'nested/second.vue': 'needle\n'.repeat(60),
      'nested/deeper/third.vue': 'needle\n'.repeat(60),
    })

    const result = await tool.execute({ pattern: 'needle' })

    assert.equal(result.metadata?.count, 100)
    assert.equal(result.metadata?.matches.length, 100)
    assert.equal(result.metadata?.truncated, true)
  })

  it('preserves ordinary no-match responses', async () => {
    const { tool } = createSearch({ 'index.vue': 'unrelated' })

    const result = await tool.execute({ pattern: 'storeMap' })

    assert.equal(result.success, true)
    assert.equal(result.content, '未找到匹配 "storeMap" 的内容')
    assert.deepEqual(result.metadata, { pattern: 'storeMap', count: 0, matches: [] })
  })
})
