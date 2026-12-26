import assert from 'node:assert/strict'
import Module from 'node:module'
import { describe, it, mock } from 'node:test'
import type { ChatService } from '../services/chat/ChatService'
import type { SessionPersistenceService } from '../services/persistence/SessionPersistenceService'
import type { Session } from '../types'
import type { QueryEngine } from '../core/engine/QueryEngine'
import { OpenAIResponsesClient } from '../core/services/api/OpenAIResponsesClient'
import type { AgentServerEvent } from '../types/messages'
import { prepareSessionForPersistence } from '../services/persistence/sessionSerialization'
import { BrowserManager } from '../core/tools/browser/BrowserManager'

const loader = Module as unknown as { _load: (id: string, ...args: unknown[]) => unknown }
const originalLoad = loader._load
const requireModule = Module.createRequire(__filename)
const mockedLoad = mock.method(loader, '_load', function (
  this: typeof loader, id: string, ...args: unknown[]
) {
  return id === 'vscode' ? {} : originalLoad.call(this, id, ...args)
})
let ChatServiceConstructor: typeof ChatService
let SessionPersistenceConstructor: typeof SessionPersistenceService
let QueryEngineConstructor: typeof QueryEngine
try {
  ChatServiceConstructor = requireModule('../services/chat/ChatService').ChatService
  SessionPersistenceConstructor = requireModule('../services/persistence/SessionPersistenceService').SessionPersistenceService
  QueryEngineConstructor = requireModule('../core/engine/QueryEngine').QueryEngine
} finally {
  mockedLoad.mock.restore()
}

function fixture() {
  let nextId = 0
  const service = Object.assign(Object.create(ChatServiceConstructor.prototype), {
    transcriptDeltaBuffers: new Map(),
    transcriptDeltaFlushAt: new Map(),
    activeThinkingBlockIds: new Map(),
    activeAssistantBlockIds: new Map(),
    currentSessionId: 'one',
    generateId: () => `segment-${++nextId}`,
    getCurrentModel: () => 'any-provider-model',
    saveSessions: () => undefined,
  })
  const session = { id: 'one', messages: [], transcript: [], updatedAt: Date.now() } as unknown as Session
  const emit = (event: AgentServerEvent, target = session): AgentServerEvent =>
    service.recordAgentEvent(target, event)
  return { service, session, emit }
}

describe('provider independent conversation lifecycle', () => {
  it('includes frontend verification rules only when the browser tool is available', async () => {
    const browserManager = new BrowserManager()
    type Config = ConstructorParameters<typeof QueryEngineConstructor>[0]
    type EngineState = { requestSystemPrompt: string; getAvailableToolDefinitions(): { name: string }[] }
    const inspect = (extra: Partial<Config>) => new QueryEngineConstructor({
      cwd: '/workspace', model: 'test-model', messages: [], browserManager,
      provider: { apiFormat: 'openai_chat', apiKey: 'mock', models: {} } as Config['provider'],
      ...extra,
    }) as unknown as EngineState

    try {
      const automatic = inspect({})
      assert.ok(automatic.getAvailableToolDefinitions().some(tool => tool.name === 'browser_verify'))
      assert.match(automatic.requestSystemPrompt, /前端验证模式 auto/)
      assert.match(automatic.requestSystemPrompt, /如果打开页面可能改变你的结论，主动用 browser_verify/)
      assert.match(automatic.requestSystemPrompt, /现有证据已经能回答用户的问题，可以直接结束验证/)
      assert.match(automatic.requestSystemPrompt, /独有控件或数据行/)
      assert.match(automatic.requestSystemPrompt, /prepareScript.*bash.*importScreenshots/)
      assert.match(automatic.requestSystemPrompt, /单个 404 不能确定后端未启动/)
      assert.match(inspect({ frontendVerificationMode: 'always' }).requestSystemPrompt, /涉及可见界面改动至少检查实际渲染/)
      assert.match(inspect({ frontendVerificationMode: 'off' }).requestSystemPrompt, /只在用户本轮明确要求/)
      for (const restricted of [inspect({ readOnly: true }), inspect({ permissionMode: 'plan' }), inspect({ browserManager: undefined })]) {
        assert.equal(restricted.getAvailableToolDefinitions().some(tool => tool.name === 'browser_verify'), false)
        assert.doesNotMatch(restricted.requestSystemPrompt, /前端验证模式/)
      }
    } finally {
      await browserManager.dispose()
    }
  })

  it('preserves serialized Responses prefixes across engine recreation and task changes', async () => {
    const { service, session } = fixture()
    session.workDir = '/workspace'
    session.messages = [
      { id: 'goal', role: 'user', content: 'initial request', timestamp: 1 },
      { id: 'history', role: 'assistant', content: 'historical code\n'.repeat(12_000), timestamp: 2 },
    ]
    let memory = 'first memory'
    let state = 'pending'
    service.buildMemoryContext = () => memory
    const createEngine = () => Object.assign(Object.create(QueryEngineConstructor.prototype), {
      tools: [], requestSystemPrompt: 'fixed coding instructions',
      buildTaskReviewContext: () => state,
      config: { cwd: session.workDir, model: 'test-model',
        messages: service.buildRuntimeMessages(session), taskManager: { listTasks: () => [{ id: 'task' }] },
        buildRuntimeContext: () => service.buildRuntimeMessages(session).filter((message: any) =>
          message.id === 'runtime-context' && !message.runtimeContext),
      },
    })
    const requests: any[] = []
    const fetchMock = mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(init!.body as string))
      return new Response(`data: ${JSON.stringify({ type: 'response.completed', response: { output: [] } })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } })
    })
    try {
      const client = new OpenAIResponsesClient({ provider: { baseUrl: 'https://prefix-test.invalid', apiKey: 'test' } as any,
        model: 'test-model', systemPrompt: 'fixed coding instructions', promptCacheKey: session.id })
      let engine = createEngine()
      await client.sendMessageStream(engine.buildRequestMessages(), () => {})
      state = 'in_progress'
      await client.sendMessageStream(engine.buildRequestMessages(), () => {})
      assert.deepEqual(requests[1].input.slice(0, requests[0].input.length), requests[0].input)
      session.messages = JSON.parse(JSON.stringify(engine.config.messages))
      memory = 'new memory for next request'
      session.messages.push({ id: 'next', role: 'user', content: 'new request', timestamp: 3 })
      engine = createEngine()
      await client.sendMessageStream(engine.buildRequestMessages(), () => {})
      assert.deepEqual(requests[2].input.slice(0, requests[1].input.length), requests[1].input)
      session.messages = JSON.parse(JSON.stringify(engine.config.messages))
      engine = createEngine()
      await client.sendMessageStream(engine.buildRequestMessages(), () => {})
      assert.deepEqual(requests[3], requests[2])
    } finally { fetchMock.mock.restore() }
  })

  it('detects finalization even when content, ID and timestamp stay the same', () => {
    const persistence = Object.create(SessionPersistenceConstructor.prototype)
    const session = { messages: [], transcript: [{ id: 'stable', type: 'assistant_text',
      content: '回答', timestamp: 1, status: 'streaming', phase: 'commentary' }],
      updatedAt: 1 } as unknown as Session
    const before = persistence.createSessionSnapshot(session)
    Object.assign(session.transcript![0], { status: 'complete', phase: 'final', endedAt: 1 })
    assert.notEqual(persistence.createSessionSnapshot(session), before)
  })

  it('keeps host IDs through streaming, tools, finalization and persistence', () => {
    const { session, emit } = fixture()
    const first = emit({ type: 'content_delta', text: '先检查' }) as any
    emit({ type: 'content_delta', text: '实现。' })
    emit({ type: 'tool_use_complete', toolName: 'read_file', toolUseId: 'read', input: {} })
    emit({ type: 'tool_result', toolUseId: 'read', content: 'code', isError: false })
    const last = emit({ type: 'content_delta', text: '已完成验证。' }) as any
    emit({ type: 'message_complete', completed: true, terminationReason: 'model_completed' })
    assert.notEqual(first.itemId, last.itemId)
    const transcript = session.transcript as any[]
    assert.deepEqual(transcript.map(block => block.id), [first.itemId, 'read', 'read:result', last.itemId])
    assert.equal(transcript[0].content, '先检查实现。')
    assert.equal(transcript[0].phase, 'commentary')
    assert.equal(transcript[3].phase, 'final')
    assert.equal(transcript[3].status, 'complete')
    assert.ok(transcript[3].endedAt >= transcript[3].timestamp)
    assert.deepEqual(prepareSessionForPersistence(session).transcript, transcript)
  })

  for (const reason of ['user_cancelled', 'provider_error', 'output_limit', 'max_iterations', 'task_incomplete'] as const) {
    it(`does not promote ${reason} to a final answer`, () => {
      const { session, emit } = fixture()
      emit({ type: 'content_delta', text: '部分结果' })
      emit({ type: 'message_complete', completed: false, terminationReason: reason })
      assert.equal((session.transcript?.[0] as any).status, 'interrupted')
      assert.equal((session.transcript?.[0] as any).phase, 'commentary')
    })
  }

  it('persists background file changes on the original tool after the turn finishes', () => {
    const { session, emit } = fixture()
    emit({ type: 'tool_use_complete', toolName: 'bash', toolUseId: 'background', input: {} })
    emit({ type: 'tool_result', toolUseId: 'background', content: 'started', isError: false })
    emit({ type: 'content_delta', itemId: 'final', text: '已启动' })
    emit({ type: 'message_complete', completed: true, terminationReason: 'model_completed' })
    const changes = [{ path: '/workspace/generated.vue', kind: 'created' as const }]
    emit({ type: 'tool_file_changes', toolUseId: 'background', changes })

    const restored = JSON.parse(JSON.stringify(prepareSessionForPersistence(session))) as Session
    const tool = restored.transcript?.find(block => block.type === 'tool_use')
    assert.deepEqual(tool?.workspaceFileChanges, changes)
    assert.equal(restored.transcript?.at(-1)?.type, 'assistant_text')
  })

  it('discards only the active draft and isolates concurrent sessions', () => {
    const { session, emit } = fixture()
    const other: Session = { ...session, id: 'two', transcript: [] }
    const draft = emit({ type: 'content_delta', text: '临时总结' }) as any
    const retained = emit({ type: 'content_delta', text: '另一个会话' }, other) as any
    assert.equal((emit({ type: 'content_discard' }) as any).itemId, draft.itemId)
    emit({ type: 'message_complete', completed: true }, other)
    emit({ type: 'content_delta', text: '正式总结' })
    emit({ type: 'message_complete', completed: true })
    assert.equal(session.transcript?.length, 1)
    assert.equal((session.transcript?.[0] as any).content, '正式总结')
    assert.equal(other.transcript?.[0].id, retained.itemId)
    assert.equal((other.transcript?.[0] as any).content, '另一个会话')
  })

  it('seals provider response boundaries without renaming earlier messages', () => {
    const { session, emit } = fixture()
    const first = emit({ type: 'content_delta', text: '第一段' }) as any
    emit({ type: 'content_start', blockType: 'text' })
    emit({ type: 'content_delta', text: '第二段' })
    emit({ type: 'message_complete', completed: true })
    assert.equal(session.transcript?.[0].id, first.itemId)
    assert.equal((session.transcript?.[0] as any).phase, 'commentary')
    assert.equal((session.transcript?.[1] as any).phase, 'final')
  })

  it('keeps interrupted output and the retry notice when a new attempt completes', () => {
    const { session, emit } = fixture()
    const partial = emit({ type: 'content_delta', text: '保留这一段' })
    const retry = emit({ type: 'stream_retry', message: '检测到重复，开始重试' })
    const final = emit({ type: 'content_delta', text: '完整结果' })
    emit({ type: 'message_complete', completed: true })

    assert.equal(partial.type, 'content_delta')
    assert.equal(retry.type, 'stream_retry')
    assert.equal(final.type, 'content_delta')
    const transcript = prepareSessionForPersistence(session).transcript
    assert.deepEqual(transcript?.map(block => block.id), [partial.itemId, retry.id, final.itemId])
    assert.ok(transcript?.[0].type === 'assistant_text' && transcript[0].status === 'interrupted')
    assert.ok(transcript[1].type === 'stream_retry' && transcript[1].message === retry.message)
    assert.ok(transcript[2].type === 'assistant_text' && transcript[2].phase === 'final')
  })

  it('persists whitespace-only text as a completed assistant answer', () => {
    const { session, emit } = fixture()
    const content = ' \n \t '
    emit({ type: 'content_delta', text: content })
    emit({ type: 'message_complete', completed: true })

    const answer = prepareSessionForPersistence(session).transcript?.[0]
    assert.equal(answer?.type, 'assistant_text')
    assert.equal(answer.content, content)
    assert.equal(answer.status, 'complete')
  })

  it('expires restored streams and permissions without changing finished results', () => {
    const { service, session, emit } = fixture()
    emit({ type: 'thinking', blockId: 'think', text: '分析' })
    emit({ type: 'content_delta', text: '进展' })
    emit({ type: 'tool_use_complete', toolName: 'bash', toolUseId: 'cmd', input: {} })
    emit({ type: 'permission_request', requestId: 'p', toolName: 'bash', input: {} })
    session.transcript?.push({ id: 'restored', type: 'assistant_text', content: '断线',
      status: 'streaming', timestamp: 1 })
    service.activeAssistantBlockIds.clear()
    service.expirePendingTranscript(session)
    const blocks = session.transcript as any[]
    assert.equal(blocks.find(block => block.id === 'restored').status, 'interrupted')
    assert.equal(blocks.find(block => block.id === 'cmd').executionStatus, 'cancelled')
    assert.equal(blocks.find(block => block.id === 'p').responseState, 'cancelled')
    assert.equal(blocks.find(block => block.type === 'assistant_text').status, 'complete')
    const endedAt = blocks[0].endedAt
    service.expirePendingTranscript(session)
    assert.equal(blocks[0].endedAt, endedAt)
  })
})
