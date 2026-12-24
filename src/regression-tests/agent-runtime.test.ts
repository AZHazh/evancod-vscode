import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { normalizeOpenAIUsage } from '../core/services/api/shared'
import { OpenAIChatClient } from '../core/services/api/OpenAIChatClient'
import { OpenAIResponsesClient } from '../core/services/api/OpenAIResponsesClient'
import { AnthropicClient } from '../core/services/api/AnthropicClient'
import { resolveThinkingParam } from '../utils/thinking'
import { appendRuntimeContext, runtimeSnapshot } from '../services/context/runtimeContext'
import { ReadToolResultTool } from '../core/tools/execution/ReadToolResultTool'
import {
  prepareToolResultForContext,
} from '../core/tools/execution/toolResultContext'
import { ToolOrchestrator } from '../core/tools/execution/ToolOrchestrator'
import { ToolExecutor } from '../core/tools/execution/ToolExecutor'
import { microcompact } from '../services/compact/microcompact'
import {
  buildRollingCompactionInput,
  replaceWithRollingSummary,
} from '../services/compact/compact'
import {
  ContextBudgetManager,
  estimateImageTokens,
  estimateMessagesTokens,
  estimateRequestTokens,
} from '../services/context/ContextBudgetManager'
import { stripVirtualizedImages } from '../services/context/VisualContextBuilder'
import {
  composeUserPrompt,
  createRequestContext,
  shouldIncludeRequestContract,
} from '../services/chat/UserPromptComposer'
import {
  DEFAULT_MAX_EXECUTION_SEGMENTS,
  DEFAULT_MAX_ITERATIONS,
  isSuccessfulTermination,
  shouldContinueExecutionSegment,
} from '../core/engine/termination'
import { PermissionResponseCache } from '../services/webview/PermissionResponseCache'
import { Tool, type ToolDefinition, type ToolResult } from '../core/tools/base/Tool'
import { ToolRegistry } from '../core/tools/registry/ToolRegistry'
import { AgentTool } from '../core/tools/agent/AgentTool'
import { RuntimeProfileResolver } from '../core/engine/RuntimeProfileResolver'
import {
  AgentRegistry,
  resolveAgentModel,
  type AgentDefinition,
} from '../services/agent/AgentRegistry'
import { MockStorageAdapter } from '../adapters/StorageAdapter'
import { ToolProfileService } from '../services/tools/ToolProfileService'
import { AgentDefinitionStore } from '../services/agent/AgentDefinitionStore'
import { MCPClient } from '../services/mcp/MCPClient'
import { normalizeMcpInputSchema } from '../core/tools/mcp/MCPRemoteTool'
import {
  prepareSessionForPersistence,
  restoreSessionImageReferences,
} from '../services/persistence/sessionSerialization'
import type { Message, Provider, Session } from '../types'

const originalFetch = globalThis.fetch
const temporaryDirectories: string[] = []

class RegistryTestTool extends Tool {
  readonly description = 'Registry test tool'

  constructor(readonly name: string) {
    super()
  }

  getDefinition(): ToolDefinition {
    return {
      name: this.name,
      description: this.description,
      input_schema: { type: 'object', properties: {}, required: [] },
    }
  }

  async execute(): Promise<ToolResult> {
    return { success: true, content: this.name }
  }
}

function createAgentDefinition(
  source: AgentDefinition['source'],
  name: string = source
): AgentDefinition {
  return {
    id: 'reviewer',
    name,
    description: 'Reviews code',
    systemPrompt: 'Review the requested code.',
    enabledTools: ['builtin.read'],
    readOnly: true,
    permissionMode: 'default',
    maxIterations: 10,
    isolation: 'none',
    enabled: true,
    source,
  }
}

afterEach(async () => {
  globalThis.fetch = originalFetch
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(directory => fs.rm(directory, { recursive: true, force: true }))
  )
})

describe('Agent runtime regression invariants', () => {
  it('budgets the serialized text once when contentBlocks mirror content', () => {
    const text = 'const value = 1\n'.repeat(100)
    const mirrored: Message = {
      id: 'mirrored',
      role: 'user',
      content: text,
      contentBlocks: [{ type: 'text', text }],
      timestamp: 1,
    }
    const blocksOnly = { ...mirrored, content: '' }

    assert.equal(estimateMessagesTokens([mirrored]), estimateMessagesTokens([blocksOnly]))
  })

  it('estimates image tokens from visual dimensions instead of base64 length', () => {
    const png = Buffer.alloc(2_400_000)
    png.writeUInt32BE(1920, 16)
    png.writeUInt32BE(1080, 20)
    const block = {
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: 'image/png',
        data: png.toString('base64'),
      },
    }

    const tokens = estimateImageTokens(block)
    assert.ok(tokens >= 256)
    assert.ok(tokens <= 8_192)
    assert.ok(tokens < block.source.data.length / 100)
  })

  it('includes system instructions and tool schemas in the request budget', () => {
    const messages: Message[] = [
      { id: 'request', role: 'user', content: 'hello', timestamp: 1 },
    ]
    const messagesOnly = estimateRequestTokens(messages)
    const complete = estimateRequestTokens(messages, '系统约束'.repeat(100), [
      { name: 'read_file', input_schema: { type: 'object', description: 'x'.repeat(500) } },
    ])

    assert.ok(complete > messagesOnly)
  })

  it('uses hysteresis to prevent compression on every iteration', () => {
    const manager = new ContextBudgetManager()
    const high = [{ id: 'high', role: 'user' as const, content: '中'.repeat(70_000), timestamp: 1 }]
    const low = [{ id: 'low', role: 'user' as const, content: '中'.repeat(5_000), timestamp: 1 }]

    assert.equal(manager.assess({ messages: high, configuredWindow: 100_000 }).shouldCompact, true)
    manager.markCompacted()
    assert.equal(manager.assess({ messages: high, configuredWindow: 100_000 }).shouldCompact, false)
    assert.equal(manager.assess({ messages: low, configuredWindow: 100_000 }).shouldCompact, false)
    assert.equal(manager.assess({ messages: high, configuredWindow: 100_000 }).shouldCompact, true)
  })

  it('removes virtualized images only from the API request copy', () => {
    const source: Message = {
      id: 'screen-message',
      role: 'user',
      content: 'inspect',
      timestamp: 1,
      contentBlocks: [
        { type: 'text', text: 'inspect' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'image-data' },
        },
      ],
    }
    const messages: Message[] = [
      source,
      {
        id: 'visual-context-screen-message',
        role: 'user',
        content: 'visual report',
        timestamp: 2,
        internal: true,
      },
    ]

    const request = stripVirtualizedImages(messages)
    assert.equal(request[0].contentBlocks?.some(block => block.type === 'image'), false)
    assert.equal(source.contentBlocks?.some(block => block.type === 'image'), true)
  })

  it('replaces stacked summaries with one rolling summary', () => {
    const oldSummaries: Message[] = [
      { id: 'deep-summary-1', role: 'user', content: 'oldest', timestamp: 1 },
      { id: 'compact-boundary-2', role: 'user', content: 'latest', timestamp: 2 },
    ]
    const conversation: Message[] = Array.from({ length: 8 }, (_, index) => ({
      id: `message-${index}`,
      role: index % 2 ? 'assistant' : 'user',
      content: `message ${index}`,
      timestamp: index + 3,
    }))
    const nextSummary: Message = {
      id: 'compact-boundary-3',
      role: 'user',
      content: 'replacement',
      timestamp: 20,
    }

    const input = buildRollingCompactionInput([...oldSummaries, ...conversation])
    assert.equal(input.filter(message => /summary|compact-boundary/.test(message.id)).length, 1)
    assert.equal(input[0].id, 'compact-boundary-2')

    const replaced = replaceWithRollingSummary(
      [...oldSummaries, ...conversation],
      nextSummary,
      5
    )
    assert.equal(replaced.filter(message => /summary|compact-boundary/.test(message.id)).length, 1)
    assert.equal(replaced[0].id, 'compact-boundary-3')
    assert.equal(replaced.length, 6)
  })

  it('keeps tool snapshots isolated from later registrations', () => {
    const registry = new ToolRegistry()
    registry.register({
      id: 'builtin.read',
      name: 'read',
      description: 'Read data',
      source: 'builtin',
      category: 'test',
      capabilities: ['read'],
      aliases: ['legacy_read'],
      defaultEnabled: true,
      create: () => new RegistryTestTool('read'),
    })
    const snapshot = registry.createSnapshot()

    registry.register({
      id: 'builtin.write',
      name: 'write',
      description: 'Write data',
      source: 'builtin',
      category: 'test',
      capabilities: ['write'],
      defaultEnabled: true,
      create: () => new RegistryTestTool('write'),
    })

    assert.deepEqual(
      snapshot.list().map(tool => tool.id),
      ['builtin.read']
    )
    assert.equal(registry.resolveId('legacy_read'), 'builtin.read')
    assert.throws(
      () =>
        registry.register({
          id: 'builtin.read',
          name: 'other',
          description: 'Duplicate',
          source: 'builtin',
          category: 'test',
          capabilities: ['read'],
          defaultEnabled: true,
          create: () => new RegistryTestTool('other'),
        }),
      /工具 ID 已注册/
    )
  })

  it('intersects tool preferences with agent tools and read-only capabilities', () => {
    const registry = new ToolRegistry()
    for (const [id, capability] of [
      ['read', 'read'],
      ['write', 'write'],
      ['shell', 'execute'],
      ['web', 'network'],
    ] as const) {
      registry.register({
        id: `builtin.${id}`,
        name: id,
        description: `${id} tool`,
        source: 'builtin',
        category: 'test',
        capabilities: [capability],
        defaultEnabled: true,
        create: () => new RegistryTestTool(id),
      })
    }

    const agent = {
      ...createAgentDefinition('builtin'),
      enabledTools: ['read', 'write', 'web', 'missing'],
    }
    const profile = new RuntimeProfileResolver(registry).resolve({
      enabledTools: ['builtin.read', 'builtin.write', 'builtin.shell', 'builtin.web'],
      agent,
      readOnly: true,
    })

    assert.deepEqual(profile.enabledToolIds, ['builtin.read', 'builtin.web'])
    assert.deepEqual(profile.warnings, ['Agent引用了不存在的工具: missing'])
  })

  it('applies Agent definition source precedence', () => {
    const registry = new AgentRegistry()
    registry.register(createAgentDefinition('builtin'))
    registry.register(createAgentDefinition('global'))
    registry.register(createAgentDefinition('workspace'))

    assert.equal(registry.get('reviewer')?.name, 'workspace')
    assert.throws(
      () => registry.register(createAgentDefinition('global', 'lower priority')),
      /不能覆盖/
    )
  })

  it('resolves an Agent model tier against the active Provider', () => {
    const definition = {
      ...createAgentDefinition('workspace'),
      modelTier: 'sonnet' as const,
    }
    const createProvider = (id: string, sonnet: string): Provider => ({
      id,
      name: id,
      type: 'custom',
      apiFormat: 'anthropic',
      apiKey: 'test',
      models: {
        main: `${id}-main`,
        sonnet,
        opus: `${id}-opus`,
        haiku: `${id}-haiku`,
      },
      createdAt: new Date(0).toISOString(),
    })

    assert.equal(
      resolveAgentModel(definition, createProvider('first', 'first-sonnet'), 'fallback'),
      'first-sonnet'
    )
    assert.equal(
      resolveAgentModel(definition, createProvider('second', 'second-sonnet'), 'fallback'),
      'second-sonnet'
    )
    assert.equal(
      resolveAgentModel(
        { model: 'legacy-model' },
        createProvider('first', 'first-sonnet'),
        'fallback'
      ),
      'legacy-model'
    )
    assert.equal(
      resolveAgentModel({}, createProvider('first', 'first-sonnet'), 'fallback'),
      'fallback'
    )
  })

  it('merges workspace tool preferences over global differences', async () => {
    const registry = new ToolRegistry()
    for (const name of ['read', 'write', 'new_tool']) {
      registry.register({
        id: `builtin.${name}`,
        name,
        description: `${name} tool`,
        source: 'builtin',
        category: 'test',
        capabilities: [name === 'write' ? 'write' : 'read'],
        defaultEnabled: true,
        create: () => new RegistryTestTool(name),
      })
    }
    const storage = new MockStorageAdapter()
    const service = new ToolProfileService(storage, registry)

    await service.save('global', ['builtin.read', 'builtin.new_tool'])
    assert.deepEqual(service.getState('workspace').enabledTools, [
      'builtin.read',
      'builtin.new_tool',
    ])

    await service.save('workspace', ['builtin.write', 'builtin.new_tool'])
    assert.deepEqual(service.resolve().enabledTools, ['builtin.write', 'builtin.new_tool'])

    await service.reset('workspace')
    assert.deepEqual(service.resolve().enabledTools, ['builtin.read', 'builtin.new_tool'])
  })

  it('falls back to default-enabled tools when a stored profile is corrupted', async () => {
    const registry = new ToolRegistry()
    registry.register({
      id: 'builtin.read',
      name: 'read',
      description: 'Read tool',
      source: 'builtin',
      category: 'test',
      capabilities: ['read'],
      defaultEnabled: true,
      create: () => new RegistryTestTool('read'),
    })
    const storage = new MockStorageAdapter()
    await storage.setGlobal('toolProfile.global.v1', {
      scope: 'global',
      enabledTools: 'not-an-array',
    })

    const state = new ToolProfileService(storage, registry).getState('global')
    assert.deepEqual(state.enabledTools, ['builtin.read'])
    assert.match(state.warnings[0], /配置损坏/)
  })

  it('loads workspace Agent definitions over global definitions and restores fallback on delete', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'evancod-agents-'))
    temporaryDirectories.push(root)
    const registry = new AgentRegistry()
    const store = new AgentDefinitionStore(
      registry,
      path.join(root, 'global'),
      path.join(root, 'workspace')
    )
    const base = {
      id: 'reviewer',
      name: 'Global reviewer',
      description: 'Reviews code',
      systemPrompt: 'Review code carefully.',
      modelTier: 'sonnet' as const,
      enabledTools: ['builtin.read'],
      readOnly: true,
      permissionMode: 'default' as const,
      maxIterations: 20,
      isolation: 'none' as const,
      enabled: true,
    }

    await store.save(base, 'global')
    assert.equal(registry.get('reviewer')?.modelTier, 'sonnet')
    await store.save({ ...base, name: 'Workspace reviewer' }, 'workspace')
    assert.equal(registry.get('reviewer')?.name, 'Workspace reviewer')
    assert.equal(registry.get('reviewer')?.source, 'workspace')

    await store.save({ ...base, name: 'Updated global reviewer' }, 'global')
    assert.equal(registry.get('reviewer')?.name, 'Workspace reviewer')

    await store.delete('reviewer', 'workspace')
    assert.equal(registry.get('reviewer')?.name, 'Updated global reviewer')
    assert.equal(registry.get('reviewer')?.source, 'global')
  })

  it('returns a failed tool result when a foreground Agent fails', async () => {
    const definition = {
      ...createAgentDefinition('builtin'),
      id: 'reviewer',
      defaultMode: 'foreground' as const,
    }
    const coordinator = {
      listAgentDefinitions: () => [definition],
      getAgentDefinition: () => definition,
      startAgent: async () => ({
        id: 'agent-test',
        success: false,
        summary: 'Agent 执行超时',
        error: 'Agent inactivity timeout',
        duration: 1,
      }),
    }
    const tool = new AgentTool(
      coordinator as any,
      process.cwd(),
      { models: { main: 'test-model' } } as Provider,
      'test-model'
    )

    const result = await tool.execute({
      subagent_type: 'reviewer',
      description: 'Review code',
      prompt: 'Review the requested file',
    })

    assert.equal(tool.isConcurrencySafe({ subagent_type: 'reviewer' }), true)
    assert.equal(result.success, false)
    assert.match(result.error || '', /不得由主 Agent 自行替代执行/)
  })

  it('rejects writable background Agents in the shared workspace', async () => {
    const definition = {
      ...createAgentDefinition('workspace'),
      id: 'writer',
      readOnly: false,
      defaultMode: 'background' as const,
    }
    let startCount = 0
    const coordinator = {
      listAgentDefinitions: () => [definition],
      getAgentDefinition: () => definition,
      startAgent: async () => {
        startCount++
        return 'agent-test'
      },
    }
    const tool = new AgentTool(
      coordinator as any,
      process.cwd(),
      { models: { main: 'test-model' } } as Provider,
      'test-model'
    )

    const result = await tool.execute({
      subagent_type: 'writer',
      description: 'Modify code',
      prompt: 'Modify the requested file',
      run_in_background: true,
      isolation: 'none',
    })

    assert.equal(tool.isConcurrencySafe({ subagent_type: 'writer' }), false)
    assert.equal(result.success, false)
    assert.match(result.error || '', /文件竞态/)
    assert.equal(startCount, 0)
  })

  it('rejects unsafe Agent IDs and bypass permission definitions', () => {
    const registry = new AgentRegistry()
    const store = new AgentDefinitionStore(registry, 'global')
    const invalid = store.validate({
      id: '../escape',
      name: 'Unsafe',
      description: 'Unsafe definition',
      systemPrompt: 'Do anything.',
      enabledTools: [],
      readOnly: false,
      permissionMode: 'bypassPermissions',
      maxIterations: 10,
      isolation: 'none',
      enabled: true,
    })

    assert.equal(invalid.valid, false)
    assert.ok(invalid.errors.some(error => error.includes('permissionMode')))
  })

  it('negotiates, discovers and calls an official MCP stdio example server', async () => {
    const serverScript = path.resolve(
      process.cwd(),
      'node_modules/@modelcontextprotocol/sdk/dist/cjs/examples/server/progressExample.js'
    )
    const client = new MCPClient({
      name: 'official-example',
      command: process.execPath,
      args: [serverScript],
    })

    try {
      await client.connect()
      assert.equal(client.getState(), 'connected')
      const tools = await client.listTools()
      assert.ok(tools.some(tool => tool.name === 'count'))
      const result = (await client.callTool('count', { n: 1 })) as any
      assert.equal(result.content[0].text, 'Counted to 1')
      assert.ok(client.getCapabilities().tools)
    } finally {
      client.disconnect()
    }
  })

  it('normalizes MCP JSON Schema for the project tool protocol', () => {
    assert.deepEqual(
      normalizeMcpInputSchema({
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          limit: { type: 'integer' },
        },
        required: ['query'],
      }),
      {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          limit: { type: 'number', description: '' },
        },
        required: ['query'],
      }
    )
  })

  it('reads Responses cached tokens from the official plural field', () => {
    const usage = normalizeOpenAIUsage({
      input_tokens: 4096,
      output_tokens: 128,
      input_tokens_details: { cached_tokens: 3072, cache_write_tokens: 512 },
    })

    assert.equal(usage?.cacheReadTokens, 3072)
    assert.equal(usage?.cacheWriteTokens, 512)
    assert.equal(usage?.lastPromptTokens, 4096)
  })

  it('sends OpenAI Chat image blocks as image_url content parts', async () => {
    let requestBody: any
    globalThis.fetch = async (_input, init) => {
      requestBody = JSON.parse(String(init?.body || '{}'))
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const provider: Provider = {
      id: 'openai-chat-vision-test',
      name: 'openai-chat-vision-test',
      type: 'custom',
      apiFormat: 'openai_chat',
      baseUrl: 'https://example.test',
      apiKey: 'test',
      models: { main: 'vision-model', sonnet: '', opus: '', haiku: '' },
      createdAt: new Date(0).toISOString(),
    }
    const client = new OpenAIChatClient({ provider, model: 'vision-model' })
    const messages: Message[] = [
      {
        id: 'plain-text',
        role: 'user',
        content: '保留纯文本格式',
        timestamp: 1,
      },
      {
        id: 'image-input',
        role: 'user',
        content: '识别这张图片',
        timestamp: 2,
        contentBlocks: [
          { type: 'text', text: '识别这张图片' },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/png',
              data: 'iVBORw0KGgo=',
            },
          },
        ],
      },
    ]

    assert.equal(await client.sendMessage(messages), 'ok')
    assert.equal(requestBody.messages[0].content, '保留纯文本格式')
    assert.deepEqual(requestBody.messages[1].content, [
      { type: 'text', text: '识别这张图片' },
      {
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' },
      },
    ])
  })

  it('requests reasoning for unlisted models in all protocols using only the user effort', async () => {
    const model = 'ZHIPU/GLM-5.3-Flash'
    for (const effortLevel of ['low', 'medium', 'high', 'max'] as const) {
      for (const apiFormat of ['openai_chat', 'openai_responses', 'anthropic'] as const) {
        const provider: Provider = {
          id: 'reasoning-test',
          name: 'reasoning-test',
          type: 'custom',
          apiFormat,
          baseUrl: 'https://reasoning.test',
          apiKey: 'test',
          // 旧配置即使未声明 thinking，也不能再拦截推理开关。
          modelCapabilities: { [model]: [] },
          models: { main: model, sonnet: '', opus: '', haiku: '' },
          createdAt: new Date(0).toISOString(),
        }
        let request: any
        if (apiFormat === 'anthropic') {
          const client = new AnthropicClient({ provider, model, effortLevel, maxTokens: 8000 })
          const sdkClient = (client as any).client
          sdkClient.messages.stream = (body: any) => {
            request = body
            return (async function* () { yield { type: 'message_stop' } })()
          }
          await client.sendMessageStream([], () => {})
          if (effortLevel === 'low') {
            assert.equal(request.thinking, undefined)
          } else {
            assert.equal(request.thinking.type, 'enabled')
            assert.ok(request.thinking.budget_tokens >= 1024)
            assert.ok(request.thinking.budget_tokens < request.max_tokens)
          }
        } else {
          globalThis.fetch = async (_input, init) => {
            request = JSON.parse(String(init?.body))
            const event = apiFormat === 'openai_chat'
              ? { choices: [{ delta: {}, finish_reason: 'stop' }] }
              : { type: 'response.completed', response: { status: 'completed', output: [] } }
            return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
          }
          const Client = apiFormat === 'openai_chat' ? OpenAIChatClient : OpenAIResponsesClient
          await new Client({ provider, model, effortLevel }).sendMessageStream([], () => {})
          const expected = effortLevel === 'low'
            ? undefined
            : effortLevel === 'medium' ? 'medium' : 'high'
          if (apiFormat === 'openai_chat') {
            assert.equal(request.reasoning_effort, expected)
            assert.equal(request.reasoning, undefined)
          } else {
            assert.equal(request.reasoning?.effort, expected)
            assert.equal(request.reasoning_effort, undefined)
            if (effortLevel === 'low') assert.equal(request.reasoning, undefined)
          }
        }
      }
    }
  })

  it('keeps adaptive parameter selection separate from the user reasoning switch', () => {
    const provider = {
      type: 'custom',
      apiFormat: 'anthropic',
      modelCapabilities: { unknown: ['adaptive_thinking'] },
    } as unknown as Provider
    assert.deepEqual(
      resolveThinkingParam({ provider, model: 'unknown', effortLevel: 'high' }),
      { type: 'adaptive' }
    )
    assert.equal(
      resolveThinkingParam({ provider, model: 'unknown', effortLevel: 'low' }),
      undefined
    )
    assert.deepEqual(
      resolveThinkingParam({ provider, model: 'other', effortLevel: 'low', sendDisabledWhenOff: true }),
      { type: 'disabled' }
    )
  })

  it('streams Chat reasoning_content separately from the final answer', async () => {
    globalThis.fetch = async () => {
      const events = [
        { choices: [{ delta: { reasoning_content: '检查已有证据' } }] },
        { choices: [{ delta: { reasoning_content: '并验证', content: '完成' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]
      return new Response(`${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`)
    }
    const client = new OpenAIChatClient({
      provider: { apiKey: 'test', baseUrl: 'https://reasoning.test' } as Provider,
      model: 'ZHIPU/GLM-5.3-Flash',
      effortLevel: 'high',
    })
    const streamed: Array<{ text: string; type: string }> = []
    const response = await client.sendMessageStream([], (text, type) => {
      if (text) streamed.push({ text, type })
    })
    assert.deepEqual(streamed, [
      { text: '检查已有证据', type: 'thinking' },
      { text: '并验证', type: 'thinking' },
      { text: '完成', type: 'delta' },
    ])
    assert.equal(response.content, '完成')
    assert.equal(response.incomplete, false)
  })

  it('finishes Chat on DONE even if the server keeps the HTTP stream open', { timeout: 2000 }, async () => {
    let cancelled = false
    globalThis.fetch = async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const delta = { choices: [{ delta: { content: '结果' }, finish_reason: 'stop' }] }
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta)}\n\ndata: [DONE]\n\n`))
      },
      cancel() { cancelled = true },
    }))
    const client = new OpenAIChatClient({
      provider: { apiKey: 'test', baseUrl: 'https://stream.test' } as Provider,
      model: 'test',
    })

    const response = await client.sendMessageStream([], () => undefined)

    assert.equal(response.content, '结果')
    assert.equal(response.incomplete, false)
    assert.equal(cancelled, true)
  })

  for (const [terminal, status] of [
    ['response.completed', 'completed'],
    ['response.incomplete', 'incomplete'],
    ['response.done', 'completed'],
    ['response.done', 'incomplete'],
  ]) {
    const incomplete = status === 'incomplete'
    it(`finishes Responses on ${terminal} (${status}) before HTTP EOF`, { timeout: 2000 }, async () => {
      let cancelled = false
      globalThis.fetch = async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          const events = [
            { type: 'response.output_text.delta', delta: '结果' },
            { type: terminal, response: {
              status,
              incomplete_details: incomplete ? { reason: 'max_output_tokens' } : undefined,
            } },
          ]
          const sse = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
          controller.enqueue(new TextEncoder().encode(sse))
        },
        cancel() { cancelled = true },
      }))
      const client = new OpenAIResponsesClient({
        provider: { apiKey: 'test', baseUrl: 'https://stream.test' } as Provider,
        model: 'test',
      })

      const response = await client.sendMessageStream([], () => undefined)

      assert.equal(response.content, '结果')
      assert.equal(response.incomplete, incomplete)
      assert.equal(response.stopReason, incomplete ? 'max_output_tokens' : 'completed')
      assert.equal(cancelled, true)
    })
  }

  it('does not replay a Chat stream after reasoning has already been displayed', async () => {
    let requests = 0
    globalThis.fetch = async () => {
      requests++
      let pulls = 0
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulls++ === 0) {
            const event = { choices: [{ delta: { reasoning_content: '已显示的思考' } }] }
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
          } else {
            controller.error(new TypeError('fetch failed'))
          }
        },
      }, { highWaterMark: 0 }))
    }
    const client = new OpenAIChatClient({
      provider: { apiKey: 'test', baseUrl: 'https://reasoning.test' } as Provider,
      model: 'unlisted',
    })
    const thinking: string[] = []
    await assert.rejects(client.sendMessageStream([], (text, type) => {
      if (type === 'thinking') thinking.push(text)
    }), /fetch failed/)
    assert.deepEqual(thinking, ['已显示的思考'])
    assert.equal(requests, 1)
  })

  it('surfaces unsupported reasoning errors without silently dropping reasoning parameters', async () => {
    for (const Client of [OpenAIChatClient, OpenAIResponsesClient]) {
      const requests: any[] = []
      globalThis.fetch = async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)))
        return new Response(JSON.stringify({ error: { message: 'reasoning effort is not supported' } }), {
          status: 400,
        })
      }
      const client = new Client({
        provider: { apiKey: 'test', baseUrl: 'https://unsupported-reasoning.test' } as Provider,
        model: 'unlisted',
        effortLevel: 'high',
      })
      await assert.rejects(client.sendMessageStream([], () => {}), /reasoning effort is not supported/)
      assert.equal(requests.length, 1)
      assert.equal(requests[0].reasoning_effort ?? requests[0].reasoning?.effort, 'high')
    }
  })

  it('streams reasoning summaries and falls back when a gateway rejects summary', async () => {
    const requestBodies: any[] = []
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body || '{}'))
      requestBodies.push(body)
      if (requestBodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Unknown parameter: reasoning.summary' } }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        )
      }

      const events = [
        { type: 'response.reasoning_summary_text.delta', delta: '正在检查' },
        { type: 'response.output_text.delta', delta: '完成' },
        {
          type: 'response.completed',
          response: {
            status: 'completed',
            usage: {
              input_tokens: 100,
              output_tokens: 10,
              input_tokens_details: { cached_tokens: 80 },
            },
          },
        },
      ]
      const sse = `${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }

    const provider: Provider = {
      id: 'test',
      name: 'test',
      type: 'custom',
      apiFormat: 'openai_responses',
      baseUrl: 'https://example.test',
      apiKey: 'test',
      models: { main: 'gpt-5', sonnet: '', opus: '', haiku: '' },
      createdAt: new Date(0).toISOString(),
    }
    const client = new OpenAIResponsesClient({
      provider,
      model: 'gpt-5',
      effortLevel: 'medium',
    })
    const streamed: Array<{ text: string; type: string }> = []
    const response = await client.sendMessageStream([], (text, type) => {
      if (text) streamed.push({ text, type })
    })

    assert.equal(requestBodies.length, 2)
    assert.equal(requestBodies[0].reasoning.summary, 'auto')
    assert.equal(requestBodies[1].reasoning.summary, undefined)
    assert.deepEqual(streamed, [
      { text: '正在检查', type: 'thinking' },
      { text: '完成', type: 'delta' },
    ])
    assert.equal(response.usage?.cacheReadTokens, 80)
    assert.equal(response.incomplete, false)
  })

  it('aborts an in-flight model request without waiting for another stream event', async () => {
    globalThis.fetch = async (_input, init) =>
      await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        if (signal?.aborted) {
          reject(new DOMException('The operation was aborted', 'AbortError'))
          return
        }
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted', 'AbortError')),
          { once: true }
        )
      })

    const provider: Provider = {
      id: 'abort-test',
      name: 'abort-test',
      type: 'custom',
      apiFormat: 'openai_responses',
      baseUrl: 'https://example.test',
      apiKey: 'test',
      models: { main: 'gpt-5', sonnet: '', opus: '', haiku: '' },
      createdAt: new Date(0).toISOString(),
    }
    const client = new OpenAIResponsesClient({ provider, model: 'gpt-5' })
    const controller = new AbortController()
    const request = client.sendMessageStream([], () => undefined, [], {
      signal: controller.signal,
    })

    controller.abort()

    await assert.rejects(request, error => {
      assert.ok(error instanceof Error)
      return error.name === 'AbortError'
    })
  })

  it('aborts immediately while a failed stream is waiting to retry', async () => {
    let markFetchStarted: (() => void) | undefined
    const fetchStarted = new Promise<void>(resolve => {
      markFetchStarted = resolve
    })
    globalThis.fetch = async () => {
      markFetchStarted?.()
      throw new TypeError('fetch failed')
    }

    const provider: Provider = {
      id: 'retry-abort-test',
      name: 'retry-abort-test',
      type: 'custom',
      apiFormat: 'openai_responses',
      baseUrl: 'https://example.test',
      apiKey: 'test',
      models: { main: 'gpt-5', sonnet: '', opus: '', haiku: '' },
      createdAt: new Date(0).toISOString(),
    }
    const client = new OpenAIResponsesClient({ provider, model: 'gpt-5' })
    const controller = new AbortController()
    const retries: number[][] = []
    const request = client.sendMessageStream([], () => undefined, [], {
      signal: controller.signal,
      onRetry: (attempt, maxAttempts) => retries.push([attempt, maxAttempts]),
    })

    await fetchStarted
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(retries, [[1, 3]])
    controller.abort()

    let timeout: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        assert.rejects(request, /Query cancelled/),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('取消未立即打断流重试等待')), 250)
        }),
      ])
    } finally {
      if (timeout) clearTimeout(timeout)
    }
  })

  it('does not start another tool after the run is cancelled', async () => {
    let executionCount = 0
    const tool = { name: 'read_file', isConcurrencySafe: true }
    const executor = {
      runToolUse: async () => {
        executionCount++
        throw new Error('should not execute')
      },
    }
    const orchestrator = new ToolOrchestrator([tool] as any, executor as any, () => true)

    await assert.rejects(
      orchestrator.runTools([{ id: 'call-1', name: 'read_file', input: { path: 'x' } }]),
      /Query cancelled/
    )
    assert.equal(executionCount, 0)
  })

  it('uses input-aware concurrency policies for read-only Agent calls', async () => {
    let running = 0
    let maxRunning = 0
    const tool = {
      name: 'agent',
      isConcurrencySafe: (input: unknown) =>
        Boolean((input as { readOnly?: boolean } | undefined)?.readOnly),
    }
    const executor = {
      runToolUse: async (call: { id: string; name: string }) => {
        running++
        maxRunning = Math.max(maxRunning, running)
        await new Promise<void>(resolve => setImmediate(resolve))
        running--
        return {
          toolCallId: call.id,
          toolName: call.name,
          content: 'ok',
          isError: false,
        }
      },
    }
    const orchestrator = new ToolOrchestrator([tool] as any, executor as any)

    await orchestrator.runTools([
      { id: 'agent-1', name: 'agent', input: { readOnly: true } },
      { id: 'agent-2', name: 'agent', input: { readOnly: true } },
    ])

    assert.equal(maxRunning, 2)

    running = 0
    maxRunning = 0
    const serialOrchestrator = new ToolOrchestrator([tool] as any, executor as any)
    await serialOrchestrator.runTools([
      { id: 'writer-1', name: 'agent', input: { readOnly: false } },
      { id: 'writer-2', name: 'agent', input: { readOnly: false } },
    ])

    assert.equal(maxRunning, 1)
  })

  it('archives oversized tool results and keeps an exact recovery copy', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'evancod-result-'))
    temporaryDirectories.push(cwd)
    const original = `start\n${'0123456789'.repeat(9000)}\nend`
    const prepared = await prepareToolResultForContext(cwd, 'call:1', 'bash', original, cwd)

    assert.ok(prepared.archivedPath)
    assert.ok(prepared.content.length < original.length)
    assert.match(prepared.content, /read_tool_result/)
    const archived = await fs.readFile(prepared.archivedPath!, 'utf8')
    assert.equal(archived, original)
  })

  it('bounds production error results, supports recovery and rejects archive traversal', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'evancod-production-result-'))
    temporaryDirectories.push(directory)
    const original = `${'输出'.repeat(200_000)}\nError: important failure\n${'尾部'.repeat(100_000)}`
    const prepared = await prepareToolResultForContext(directory, 'failed-call', 'bash', original, directory)
    assert.ok(prepared.content.length < 11_000)
    assert.match(prepared.content, /important failure/)
    assert.equal(await fs.readFile(prepared.archivedPath!, 'utf8'), original)
    const reader = new ReadToolResultTool(directory)
    const result = await reader.execute({ archive_id: path.basename(prepared.archivedPath!), offset: 399_998, limit: 100 })
    assert.equal(result.success, true)
    assert.match(result.content!, /important failure/)
    assert.equal((await reader.execute({ archive_id: `../${path.basename(prepared.archivedPath!)}` })).success, false)
    assert.equal((await reader.execute({ archive_id: path.basename(prepared.archivedPath!), offset: -1 })).success, false)
    const blocked = path.join(directory, 'not-a-directory')
    await fs.writeFile(blocked, '')
    await assert.rejects(prepareToolResultForContext(directory, 'failed-call', 'bash', original, blocked))
  })

  it('preserves sent runtime prefixes across state updates, new turns and cold recovery', () => {
    const snapshot = (content: string) => runtimeSnapshot({
      id: 'runtime-context', role: 'user', internal: true, content, timestamp: 0,
    })
    const original: Message[] = [{ id: 'goal', role: 'user', content: 'initial goal', timestamp: 1 }]
    const first = appendRuntimeContext(original, [snapshot('pending')])
    const second = appendRuntimeContext([...first, { id: 'answer', role: 'assistant', content: 'working', timestamp: 2 }], [snapshot('in_progress')])
    assert.deepEqual(second.slice(0, first.length), first)
    assert.equal(second.at(-1)?.content, 'in_progress')
    const recovered = JSON.parse(JSON.stringify(second)) as Message[]
    assert.deepEqual(appendRuntimeContext(recovered, [snapshot('in_progress')]), second)
    const nextTurn = appendRuntimeContext([...recovered, { id: 'next', role: 'user', content: 'new goal', timestamp: 3 }], [snapshot('new contract')])
    assert.deepEqual(nextTurn.slice(0, second.length), second)
    const reverted = appendRuntimeContext(nextTurn, [snapshot('pending')])
    assert.equal(new Set(reverted.map(message => message.id)).size, reverted.length)
  })

  it('keeps executed output in the tool display when archival fails without reinjecting it', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'evancod-result-failure-'))
    temporaryDirectories.push(directory)
    const blocked = path.join(directory, 'not-a-directory')
    await fs.writeFile(blocked, '')
    const original = 'large tool output'.repeat(10_000)
    const tool = new RegistryTestTool('big_result')
    tool.execute = async () => ({ success: true, content: original })
    const events: any[] = []
    const executor = new ToolExecutor([tool], {} as any, directory, {
      requestPermission: async () => ({ approved: true }),
      requestInteraction: async () => ({ approved: true }),
      emitEvent: event => events.push(event), notifyTaskListChange: () => {},
    }, blocked)
    const result = await executor.runToolUse({ id: 'big', name: tool.name, input: {} })
    assert.equal(result.isError, true)
    assert.ok(result.content.length < 1000)
    assert.match(result.content, /工具已经执行.*归档失败/)
    assert.ok(events.find(event => event.type === 'tool_result').content.includes(original))
  })

  it('sends stable cache keys and session headers in both OpenAI protocols', async () => {
    const requests: Array<{ body: any; headers: any }> = []
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      requests.push({ body: JSON.parse(init.body as string), headers: init.headers })
      return new Response(JSON.stringify({ output: [], choices: [{ message: { content: 'ok' } }] }), { status: 200 })
    }) as typeof fetch
    const provider = { baseUrl: 'https://cache-test.invalid', apiKey: 'test' } as Provider
    for (const Constructor of [OpenAIResponsesClient, OpenAIChatClient]) {
      const client = new Constructor({ provider, model: 'test', sessionId: 'session-one', promptCacheKey: 'session-one' })
      await client.sendMessage([])
      await client.sendMessage([])
    }
    assert.equal(requests.length, 4)
    for (const request of requests) {
      assert.equal(request.body.prompt_cache_key, 'session-one')
      assert.equal(request.headers.session_id, 'session-one')
    }
  })

  it('falls back once when a gateway rejects prompt_cache_key and remembers compatibility', async () => {
    const requests: any[] = []
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(init.body as string)
      requests.push(body)
      return body.prompt_cache_key
        ? new Response(JSON.stringify({ error: { message: 'Unknown parameter: prompt_cache_key' } }), { status: 400 })
        : new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
    }) as typeof fetch
    const config = { provider: { baseUrl: 'https://legacy-cache-test.invalid', apiKey: 'test' } as Provider,
      model: 'test', promptCacheKey: 'stable' }
    await new OpenAIChatClient(config).sendMessage([])
    await new OpenAIChatClient(config).sendMessage([])
    assert.deepEqual(requests.map(body => body.prompt_cache_key), ['stable', undefined, undefined])
  })

  it('disables summary tools in all protocols and keeps Anthropic thinking inside the output limit', async () => {
    const tools = [{ name: 'read_file', description: 'read', input_schema: { type: 'object', properties: {}, required: [] } }]
    for (const Constructor of [OpenAIResponsesClient, OpenAIChatClient]) {
      let request: any
      globalThis.fetch = async (_url, init) => {
        request = JSON.parse(String(init?.body))
        const data = Constructor === OpenAIResponsesClient
          ? { type: 'response.completed', response: { output: [] } }
          : { choices: [{ finish_reason: 'stop', delta: {} }] }
        return new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`)
      }
      await new Constructor({ provider: { apiKey: 'test', baseUrl: 'https://tool-choice.invalid' } as Provider,
        model: 'test', maxTokens: 12_000 }).sendMessageStream([], () => {}, tools, { toolChoice: 'none' })
      assert.equal(request.tool_choice, 'none')
    }
    const client = new AnthropicClient({ provider: { apiKey: 'test', type: 'custom',
      modelCapabilities: { 'test-thinking': ['thinking'] } } as unknown as Provider,
      model: 'test-thinking', maxTokens: 8_000, effortLevel: 'high' })
    let request: any
    const sdkClient = (client as any).client
    sdkClient.messages.stream = (body: any) => {
      request = body
      return (async function* () { yield { type: 'message_stop' } })()
    }
    await client.sendMessageStream([], () => {}, tools, { toolChoice: 'none' })
    assert.deepEqual(request.tool_choice, { type: 'none' })
    assert.ok(request.thinking.budget_tokens < request.max_tokens)
  })

  it('keeps failed and recent tool results while summarizing older successes', () => {
    const messages: Message[] = Array.from({ length: 8 }, (_, index) => ({
      id: `tool-${index}`,
      role: 'tool' as const,
      toolName: 'bash',
      toolCallId: `call-${index}`,
      content:
        index === 1 ? 'Error: test failed' : `result-${index}\n${'x'.repeat(2500)}\nend-${index}`,
      timestamp: index,
    }))

    const compacted = microcompact(messages, 5)
    assert.match(compacted[0].content, /旧结果已因上下文接近上限而压缩/)
    assert.equal(compacted[1].content, messages[1].content)
    assert.equal(compacted[7].content, messages[7].content)
  })

  it('only repeats a request contract when structure or recovery needs it', () => {
    const simple = composeUserPrompt('解释这个函数', [], [])
    const simpleContext = createRequestContext('r1', 'm1', '解释这个函数', simple)
    assert.equal(shouldIncludeRequestContract(simpleContext), false)

    const complex = composeUserPrompt('1. 修改协议\n2. 补充测试', [], [])
    const complexContext = createRequestContext('r2', 'm2', complex.instruction, complex)
    assert.equal(shouldIncludeRequestContract(complexContext), true)
    assert.equal(shouldIncludeRequestContract(simpleContext, { continuation: true }), true)
  })

  it('does not classify guardrail exits as successful completion', () => {
    assert.equal(DEFAULT_MAX_ITERATIONS, 100)
    assert.equal(DEFAULT_MAX_EXECUTION_SEGMENTS, 10)
    assert.equal(isSuccessfulTermination('model_completed'), true)
    assert.equal(isSuccessfulTermination('tasks_completed'), true)
    assert.equal(isSuccessfulTermination('max_iterations'), false)
    assert.equal(isSuccessfulTermination('no_progress'), false)
    assert.equal(isSuccessfulTermination('task_incomplete'), false)
  })

  it('continues an iteration segment only for unfinished work with real progress', () => {
    const progressing = {
      taskWorkflowActive: true,
      unfinishedTaskCount: 4,
      progressSignals: 99,
      consecutiveNoProgressTurns: 1,
      currentSegment: 1,
      maxSegments: 10,
    }

    assert.equal(shouldContinueExecutionSegment(progressing), true)
    assert.equal(
      shouldContinueExecutionSegment({ ...progressing, unfinishedTaskCount: 0 }),
      false
    )
    assert.equal(shouldContinueExecutionSegment({ ...progressing, progressSignals: 0 }), false)
    assert.equal(
      shouldContinueExecutionSegment({ ...progressing, consecutiveNoProgressTurns: 2 }),
      false
    )
    assert.equal(
      shouldContinueExecutionSegment({ ...progressing, currentSegment: 10 }),
      false
    )
  })

  it('replays an acknowledged permission response until the retry window expires', () => {
    let now = 1000
    const cache = new PermissionResponseCache(5000, () => now)
    const response = { requestId: 'permission-1', approved: true }

    cache.set(response)
    assert.deepEqual(cache.get(response.requestId), response)

    now += 5000
    assert.equal(cache.get(response.requestId), undefined)
  })

  it('isolates cached permission responses with the same request ID by session', () => {
    const cache = new PermissionResponseCache()
    const first = { requestId: 'permission-shared', sessionId: 'session-a', approved: true }
    const second = { requestId: 'permission-shared', sessionId: 'session-b', approved: false }

    cache.set(first)
    cache.set(second)

    assert.deepEqual(cache.get(first.requestId, first.sessionId), first)
    assert.deepEqual(cache.get(second.requestId, second.sessionId), second)
    assert.equal(cache.get(first.requestId, 'session-c'), undefined)
  })

  it('stores one canonical copy of user images and restores protocol image blocks', () => {
    const imageData = 'base64-image-data'
    const attachment = {
      path: 'screen.png',
      name: 'screen.png',
      mime: 'image/png',
      kind: 'image' as const,
      base64: imageData,
      size: 128,
      inline: true,
    }
    const session: Session = {
      id: 'session-with-image',
      name: 'image test',
      createdAt: 1,
      updatedAt: 2,
      workDir: 'C:\\workspace',
      messages: [
        {
          id: 'user-image',
          role: 'user',
          content: 'inspect this image',
          timestamp: 1,
          attachments: [attachment],
          contentBlocks: [
            { type: 'text', text: 'inspect this image' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: imageData },
            },
          ],
        },
        {
          id: 'tool-image',
          role: 'tool',
          content: 'tool image',
          timestamp: 2,
          contentBlocks: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'tool-image-data' },
            },
          ],
        },
      ],
      transcript: [
        {
          id: 'user-image',
          type: 'user_text',
          content: 'inspect this image',
          timestamp: 1,
          attachments: [attachment],
        },
        {
          id: 'generated-image',
          type: 'image_generation',
          imageId: 'generated-image',
          timestamp: 2,
          image: {
            path: 'output/imagegen/generated.png',
            mime: 'image/png',
            base64: 'generated-image-data',
          },
        },
      ],
      attachments: [attachment],
    }

    const persisted = prepareSessionForPersistence(session)
    assert.equal(persisted.messages[0].attachments?.[0].base64, imageData)
    assert.equal(
      persisted.messages[0].contentBlocks?.some(block => block.type === 'image'),
      false
    )
    assert.equal(persisted.transcript?.[0].type === 'user_text'
      ? persisted.transcript[0].attachments?.[0].base64
      : undefined, undefined)
    assert.equal(persisted.attachments?.[0].base64, undefined)
    assert.equal(
      persisted.transcript?.[1].type === 'image_generation'
        ? persisted.transcript[1].image?.base64
        : undefined,
      undefined
    )
    assert.equal(persisted.messages[1].contentBlocks?.[0].source?.data, 'tool-image-data')

    const restored = restoreSessionImageReferences(persisted)
    assert.equal(restored.messages[0].contentBlocks?.[1].source?.data, imageData)
    assert.equal(restored.transcript?.[0].type === 'user_text'
      ? restored.transcript[0].attachments?.[0].base64
      : undefined, imageData)
    assert.equal(restored.attachments?.[0].base64, imageData)
  })
})
