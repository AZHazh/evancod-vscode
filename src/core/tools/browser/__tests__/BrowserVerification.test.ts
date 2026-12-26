import * as assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { PNG } from 'pngjs'
import type { Message, Provider, Session } from '../../../../types'
import { prepareSessionForPersistence } from '../../../../services/persistence/sessionSerialization'
import { AnthropicClient } from '../../../services/api/AnthropicClient'
import { OpenAIChatClient } from '../../../services/api/OpenAIChatClient'
import { OpenAIResponsesClient } from '../../../services/api/OpenAIResponsesClient'
import { BrowserVerifyTool } from '../BrowserVerifyTool'
import { BrowserManager } from '../BrowserManager'
import { browserInput, browserInputForDisplay } from '../BrowserInput'
import { matchesRoute, safeRoute } from '../BrowserInspector'
import { ScreenshotStorage } from '../ScreenshotStorage'
import { prepareScreenshotVision } from '../ScreenshotVision'

test('validates the entire batch and removes private fill values from public input', async () => {
  const tool = new BrowserVerifyTool()
  const url = 'http://localhost:5173/list?token=private'
  const good = { action: 'fill', target: { label: '输入' }, value: 'private' }
  const result = await tool.execute({
    url,
    steps: [good, { action: 'click', target: { css: 'button', label: '提交' } }],
  })
  assert.match(result.error || '', /第 2 步\.target/)
  assert.match(
    (await tool.execute({ url: 'http://localhost.example.com', steps: [good] })).error || '',
    /回环/
  )
  assert.match(
    (
      await tool.execute({
        url,
        steps: Array.from({ length: 4 }, () => ({ action: 'screenshot', label: 'a' })),
      })
    ).error || '',
    /最多 3 张/
  )
  assert.doesNotMatch(JSON.stringify(browserInputForDisplay({ url, steps: [good] })), /private/)
})

test('uses hash routes for assertions and hides queries, anchors and dynamic segments', () => {
  const address = 'http://localhost:5001/base?token=secret#/admin/orders/123?key=secret'
  const path = '/admin/orders/123'
  for (const expected of [path, '#' + path, '/#' + path]) {
    assert.equal(matchesRoute(address, expected), true)
    assert.ok(
      browserInput.safeParse({
        url: address,
        steps: [{ action: 'assertRoute', path: expected }, { action: 'inspect' }],
      }).success
    )
  }
  assert.equal(matchesRoute(address, '/base'), false)
  assert.equal(matchesRoute('http://localhost:5001/orders#/', '/orders'), false)
  assert.equal(matchesRoute('http://localhost:5001/orders#heading', '/orders'), true)
  assert.equal(matchesRoute('http://localhost:5001/orders', '#/orders'), false)
  assert.equal(safeRoute(address), 'http://localhost:5001/base#/admin/orders/…')
  assert.equal(safeRoute('http://localhost:5001/list#private'), 'http://localhost:5001/list')
  assert.doesNotMatch(JSON.stringify(browserInputForDisplay({ url: address })), /secret|123/)
})

test('imports only scoped PNGs, cleans temporary data and preserves the vision channel', async () => {
  const archive = await fs.mkdtemp(path.join(os.tmpdir(), 'evancod-preview-test-'))
  const manager = new BrowserManager()
  const task = {}
  const tool = new BrowserVerifyTool(manager, task, archive)
  const storage = new ScreenshotStorage(archive)
  const prepare = { prepareScript: true }
  const item = { file: 'orders.png', label: '订单（模拟）' }
  const request = { importScreenshots: [item] }
  try {
    assert.equal((await tool.execute(request)).success, false)
    const result = await tool.execute(prepare)
    assert.ok(result.success)
    const directory = result.metadata!.directory
    assert.ok((await fs.stat(result.metadata!.playwright)).isFile())
    assert.equal((await tool.execute(prepare)).metadata!.directory, directory)
    const second = new BrowserVerifyTool(manager, {}, archive)
    assert.notEqual((await second.execute(prepare)).metadata!.directory, directory)
    const png = PNG.sync.write(new PNG({ width: 120, height: 80 }))
    const file = path.join(directory, item.file)
    await fs.writeFile(file, png)
    assert.equal((await second.execute(request)).success, false)
    await fs.link(file, path.join(directory, 'link.png'))
    assert.equal((await tool.execute(request)).success, false)
    await fs.unlink(path.join(directory, 'link.png'))
    await fs.writeFile(path.join(directory, 'broken.png'), 'not png')
    for (const name of ['../orders.png', '/orders.png', 'sub\\orders.png', 'broken.png', 'x.txt']) {
      assert.equal(
        (await tool.execute({ importScreenshots: [{ ...item, file: name }] })).success,
        false
      )
    }
    assert.equal((await tool.execute({ ...request, ...prepare })).success, false)
    assert.equal((await tool.execute({ importScreenshots: Array(4).fill(item) })).success, false)
    const cancelled = await tool.execute(request, { signal: AbortSignal.abort() })
    assert.equal(cancelled.outcome, 'cancelled')
    const partial = await tool.execute({
      importScreenshots: [item, { ...item, file: 'broken.png' }],
    })
    assert.equal(partial.success, false)
    assert.deepEqual(await fs.readdir(path.join(archive, 'screenshots')), [])
    const imported = await tool.execute(request)
    assert.equal(imported.success, true)
    assert.equal(imported.metadata!.verification.source, 'script')
    const shot = imported.screenshots![0]
    assert.equal(shot.width, 120)
    assert.equal(shot.label, item.label)
    await manager.release(task)
    await assert.rejects(fs.stat(directory), { code: 'ENOENT' })
    const vision = await prepareScreenshotVision(
      [{ id: 't', role: 'tool', content: 'script', screenshots: [shot], timestamp: 1 }],
      new Set(['t']),
      storage,
      5000,
      true,
      new AbortController().signal
    )
    assert.deepEqual(vision.sent, [shot.id])
  } finally {
    await manager.dispose()
    await storage.deleteSessionImages()
    await fs.rmdir(archive)
  }
})

test('stores one copy per batch, preserves references, and prepares ordered request-only images', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'evancod-screenshot-test-'))
  const storage = new ScreenshotStorage(directory)
  const signal = new AbortController().signal
  try {
    const png = PNG.sync.write(new PNG({ width: 3, height: 3 }))
    const first = await storage.save(png, '列表', 1, signal)
    const second = await storage.save(png, '弹窗', 4, signal, true)
    assert.equal(first.id, second.id)
    assert.equal((await fs.readdir(path.join(directory, 'screenshots'))).length, 1)
    await assert.rejects(storage.read('../outside'))
    const message: Message = {
      id: 'tool',
      toolCallId: 'call',
      role: 'tool',
      content: '断言结果',
      timestamp: 1,
      screenshots: [first, second],
    }
    const request = await prepareScreenshotVision(
      [message],
      new Set(['tool']),
      storage,
      10_000,
      true,
      signal
    )
    const blocks = request.messages[0].contentBlocks || []
    assert.deepEqual(
      blocks.map(block => block.type),
      ['text', 'text', 'image', 'text', 'image']
    )
    assert.match(blocks[1].text || '', /列表/)
    assert.match(blocks[3].text || '', /弹窗/)
    const limited = await prepareScreenshotVision(
      [message],
      new Set(['tool']),
      storage,
      480,
      true,
      signal
    )
    assert.match(limited.messages[0].contentBlocks?.[1].text || '', /弹窗/)
    const text = await prepareScreenshotVision(
      [message],
      new Set(['tool']),
      storage,
      10_000,
      false,
      signal
    )
    assert.match(text.messages[0].content, /2 张截图未随本次请求发送/)
    assert.equal(message.contentBlocks, undefined)
    const clean = prepareSessionForPersistence({ messages: request.messages } as Session)
    assert.equal(
      clean.messages[0].contentBlocks?.some(block => block.type === 'image'),
      false
    )
    assert.deepEqual(clean.messages[0].screenshots, [first, second])
    await storage.discard()
    const missing = await prepareScreenshotVision(
      [message],
      new Set(['tool']),
      storage,
      10_000,
      true,
      signal
    )
    assert.equal(missing.sent.length, 0)
    assert.match(missing.messages[0].content, /2 张截图未随本次请求发送/)
  } finally {
    await storage.deleteSessionImages()
    await fs.rmdir(directory)
  }
})

test('sends paired tool images through Anthropic, Chat Completions and both Responses formats', async () => {
  const bodies: any[] = []
  let rejectStructured = false
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    bodies.push(body)
    response.setHeader('Content-Type', 'application/json')
    if (rejectStructured && body.input?.some((item: any) => Array.isArray(item.output))) {
      response
        .writeHead(400)
        .end(JSON.stringify({ error: { message: 'function_call_output.output must be a string' } }))
      return
    }
    response.end(
      JSON.stringify({
        content: [{ type: 'text', text: 'checked' }],
        choices: [{ message: { content: 'checked' } }],
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'checked' }] }],
      })
    )
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  const provider = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiKey: 'test',
    type: 'custom',
  } as Provider
  const image = (data: string) => ({
    type: 'image' as const,
    source: { type: 'base64' as const, media_type: 'image/png', data },
  })
  const messages: Message[] = [
    {
      id: 'call',
      role: 'assistant',
      content: '',
      timestamp: 0,
      toolCalls: ['a', 'b'].map(id => ({
        id,
        name: 'browser_verify',
        input: {},
        status: 'success',
      })),
    },
    {
      id: 'a-result',
      role: 'tool',
      toolCallId: 'a',
      content: 'A',
      timestamp: 1,
      contentBlocks: [
        { type: 'text', text: 'A' },
        image('YQ=='),
        { type: 'text', text: '弹窗' },
        image('Yg=='),
      ],
    },
    {
      id: 'b-result',
      role: 'tool',
      toolCallId: 'b',
      content: 'B',
      timestamp: 1,
      contentBlocks: [{ type: 'text', text: 'B' }, image('Yw==')],
    },
  ]
  try {
    const config = { provider, model: 'vision-test' }
    assert.equal(await new AnthropicClient(config).sendMessage(messages), 'checked')
    assert.deepEqual(
      bodies[0].messages.at(-1).content.map((item: any) => item.tool_use_id),
      ['a', 'b']
    )
    assert.deepEqual(
      bodies[0].messages.at(-1).content[0].content.map((item: any) => item.type),
      ['text', 'image', 'text', 'image']
    )
    assert.equal(await new OpenAIChatClient(config).sendMessage(messages), 'checked')
    assert.deepEqual(
      bodies[1].messages.slice(1).map((item: any) => item.tool_call_id || item.role),
      ['a', 'b', 'user']
    )
    assert.equal(
      bodies[1].messages.at(-1).content.filter((item: any) => item.type === 'image_url').length,
      3
    )
    assert.equal(await new OpenAIResponsesClient(config).sendMessage(messages), 'checked')
    assert.deepEqual(
      bodies[2].input.slice(2).map((item: any) => item.call_id || item.role),
      ['a', 'b', 'user']
    )
    assert.equal(
      bodies[2].input.at(-1).content.filter((item: any) => item.type === 'input_image').length,
      3
    )
    const structured = {
      ...config,
      provider: { ...provider, modelCapabilities: { 'vision-test': ['structured_tool_images'] } },
    }
    assert.equal(await new OpenAIResponsesClient(structured).sendMessage(messages), 'checked')
    assert.deepEqual(
      bodies[3].input.at(-2).output.map((item: any) => item.type),
      ['input_text', 'input_image', 'input_text', 'input_image']
    )
    rejectStructured = true
    assert.equal(await new OpenAIResponsesClient(structured).sendMessage(messages), 'checked')
    assert.ok(Array.isArray(bodies[4].input.at(-1).output))
    assert.equal(bodies[5].input.at(-1).role, 'user')
  } finally {
    server.closeAllConnections?.()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
