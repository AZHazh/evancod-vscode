import * as assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { PNG } from 'pngjs'
import type { Message, Provider, Session } from '../types'
import { prepareSessionForPersistence } from '../services/persistence/sessionSerialization'
import { AnthropicClient } from '../core/services/api/AnthropicClient'
import { OpenAIChatClient } from '../core/services/api/OpenAIChatClient'
import { OpenAIResponsesClient } from '../core/services/api/OpenAIResponsesClient'
import { resizeScreenshot, ScreenshotStorage } from '../services/persistence/ScreenshotStorage'

test('reads historical screenshots by ID and cleans up only the session image directory', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evancod-legacy-images-'))
  const storage = new ScreenshotStorage(dir)
  const id = '12345678-1234-1234-1234-123456789abc'
  const png = PNG.sync.write(new PNG({ width: 640, height: 400 }))
  try {
    await fs.mkdir(path.join(dir, 'screenshots'))
    await fs.writeFile(path.join(dir, 'screenshots', id + '.png'), png)
    await assert.rejects(storage.read('../outside'))
    assert.deepEqual(await storage.read(id), png)
    const thumbnail = PNG.sync.read(await resizeScreenshot(png, 360))
    assert.deepEqual([thumbnail.width, thumbnail.height], [360, 225])
    const screenshots = [{ id, width: 640, height: 400, label: '旧记录', step: 1, mime: 'image/png' }]
    const clean = prepareSessionForPersistence({
      messages: [{ role: 'tool', screenshots, contentBlocks: [{ type: 'image' }] }],
    } as unknown as Session)
    assert.deepEqual(clean.messages[0].screenshots, screenshots)
    assert.deepEqual(clean.messages[0].contentBlocks, [])
    await storage.deleteSessionImages()
    assert.deepEqual(await fs.readdir(dir), [])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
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
        name: 'read_file',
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
