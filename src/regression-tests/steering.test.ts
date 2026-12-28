import assert from 'node:assert/strict'
import Module from 'node:module'
import { mock, test } from 'node:test'
import { ContextBudgetManager } from '../services/context/ContextBudgetManager'
import type { Message } from '../types'
import type { AgentServerEvent } from '../types/messages'

const loader = Module as unknown as { _load: (id: string, ...args: unknown[]) => unknown }
const originalLoad = loader._load
const requireModule = Module.createRequire(__filename)
const mockedLoad = mock.method(loader, '_load', function (this: typeof loader, id: string, ...args: unknown[]) {
  return id === 'vscode' ? {} : originalLoad.call(this, id, ...args)
})
const { QueryEngine, QueryCancelledError } = requireModule('../core/engine/QueryEngine')
const { ChatService } = requireModule('../services/chat/ChatService')
mockedLoad.mock.restore()

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const user = (id: string, content = id): Message => ({ id, role: 'user', content, timestamp: Date.now() })

function fixture(sendMessageStream: (...args: any[]) => Promise<any>, maxIterations = 5) {
  const events: AgentServerEvent[] = []
  let id = 0
  const engine: any = Object.assign(Object.create(QueryEngine.prototype), {
    config: { messages: [], provider: { models: {} }, model: 'test', maxIterations, maxExecutionSegments: 1 },
    tools: [], apiClient: { sendMessageStream }, pendingDeltas: [],
    pendingUserInputs: [], contextBudget: new ContextBudgetManager(),
    abortController: new AbortController(), toolUseNames: new Map(),
    visualContextBuilder: { buildPending: async () => ({ contexts: [] }) },
    toolOrchestrator: { resetDedup: mock.fn() },
    bashTool: { cancelAll: mock.fn() }, permissionWaiters: new Map(), interactionWaiters: new Map(),
    permissionTimeouts: new Map(), permissionRequestTools: new Map(), permissionStartedAt: new Map(),
    onAgentEventCallback: (event: AgentServerEvent) => events.push(event),
    generateId: () => `generated-${++id}`,
    buildRequestMessages: () => structuredClone(engine.config.messages),
    assessRequestBudget: () => ({ estimatedTokens: 10, effectiveWindow: 100_000, usageRatio: 0.001, shouldCompact: false }),
    getConfiguredContextWindow: () => 100_000,
    emitContextUsage: () => undefined,
  })
  return { engine, events }
}

test('delivers literal output without aborting or inferring tool use from its wording', async () => {
  const paragraph = '货架编号。'.repeat(120)
  const shelf = { shelfCode: 'A', shelfTypeId: '', shelfGroupIdList: [], crossCode: '1' }
  const examples = [
    { request: `原样输出这段文字四次\n${paragraph}`, output: paragraph.repeat(4) },
    { request: `原样输出这段文字五次\n${paragraph}`, output: paragraph.repeat(5) },
    { request: '原样输出“现在运行测试。”五次', output: '现在运行测试。'.repeat(5) },
    { request: '只输出字段名“说明：”', output: '说明：' },
    { request: '输出一千个 ABC', output: 'ABC'.repeat(1000) },
    { request: '用 JSON 返回 62 条相同的货架记录', output: JSON.stringify({
      shelfList: Array.from({ length: 62 }, () => shelf),
    }) },
    { request: '用 JSON 返回编号不同的 62 条货架记录', output: JSON.stringify({
      shelfList: Array.from({ length: 62 }, (_, i) => ({ ...shelf, shelfCode: `Shelf-${i}` })),
    }) },
    { request: '原样输出连续的空格', output: ' '.repeat(2500) },
    { request: '给出结论', output: '正常结果。', thinking: '检查结果。'.repeat(450) },
  ]

  for (const { request, output, thinking } of examples) {
    let attempts = 0
    const { engine, events } = fixture(async (_messages, stream, _tools, options) => {
      attempts++
      assert.equal(options.toolChoice, undefined)
      stream('', 'start')
      if (thinking) stream(thinking, 'thinking')
      for (let offset = 0; offset < output.length; offset += 32) {
        stream(output.slice(offset, offset + 32), 'delta')
      }
      assert.equal(options.signal.aborted, false)
      return { content: output, stopReason: 'stop' }
    })

    assert.equal((await engine.query(request)).content, output)
    assert.equal(attempts, 1)
    assert.equal(engine.getLastTerminationReason(), 'model_completed')
    const text = events.flatMap(event => event.type === 'content_delta' ? [event.text] : [])
    const reasoning = events.flatMap(event => event.type === 'thinking' ? [event.text] : [])
    assert.equal(text.join(''), output)
    assert.equal(reasoning.join(''), thinking || '')
    assert.ok(!events.some(event => event.type === 'stream_retry' || event.type === 'content_discard'))
  }
})

test('completion review does not restart browser work for a UI change', async () => {
  let requests = 0
  let completed = false
  const { engine } = fixture(async (messages: Message[]) => {
    requests++
    if (requests === 1) {
      return { content: '', toolCalls: [{ id: 'finish', name: 'task_update', input: {} }] }
    }
    const review = messages.find(message => message.content.startsWith('[内部完成复核]'))
    assert.ok(review)
    assert.equal(messages.some(message => message.toolName === 'browser_verify'), false)
    assert.doesNotMatch(review.content, /browser_verify|浏览器验收|独立预览/)
    return { content: '完成复核' }
  })
  engine.config.taskManager = {
    listTasks: () => completed ? [{ id: 'migration', status: 'completed' }] : [],
    getRequirementsForTask: () => [],
  }
  engine.executeToolCalls = async () => {
    completed = true
    return { noProgress: false, results: [{ toolCallId: 'finish', toolName: 'task_update', content: 'ok', isError: false }] }
  }
  assert.equal((await engine.query('调整商品卡片的悬停边框与筛选样式')).content, '完成复核')
  assert.equal(requests, 2)
})

test('a visual preview closes with one image-only summary and cannot start a shell retry', async () => {
  for (const failed of [false, true]) {
    let calls = 0
    let batches = 0
    const { engine } = fixture(async (messages: Message[], _stream, tools) => {
      calls++
      if (calls === 1) {
        assert.ok(tools.some((tool: any) => tool.name === 'visual_preview'))
        return { content: '', toolCalls: [{ id: 'shot', name: 'visual_preview', input: {} }] }
      }
      assert.deepEqual(tools, [])
      const result = messages.find(m => m.toolCallId === 'shot')
      assert.equal(Boolean(result?.contentBlocks?.some(block => block.type === 'image')), !failed)
      return { content: '总结', toolCalls: [{ id: 'retry', name: 'bash', input: {} }] }
    })
    engine.tools = ['visual_preview', 'bash'].map(name => ({ name, getDefinition: () => ({ name }) }))
    engine.executeToolCalls = async () => {
      batches++
      return { noProgress: false, results: [{
        toolCallId: 'shot', toolName: 'visual_preview', content: failed ? 'timeout' : 'ok',
        isError: failed, contentBlocks: failed ? undefined : [{ type: 'image' }],
      }] }
    }
    assert.equal((await engine.query('查看悬浮提示的实际效果')).content, '总结')
    assert.equal(batches, 1)
    assert.equal(calls, 2)
    assert.equal(engine.config.messages.find((m: Message) => m.toolCallId === 'shot').contentBlocks, undefined)
  }
})

test('disabled and mixed preview calls cannot launch a worker or keep an empty batch alive', async () => {
  const { engine } = fixture(async () => ({}))
  const preview = { id: 'p', name: 'visual_preview', input: {} }
  const normal = { id: 'f', name: 'read_file', input: { path: 'test' } }
  const rejected = await engine.executeToolCalls([preview, preview])
  assert.equal(rejected.noProgress, true)
  assert.equal(rejected.errorSignature, 'visual_preview:unavailable')
  engine.toolOrchestrator.runTools = async (calls: unknown[]) => {
    assert.deepEqual(calls, [normal])
    return { results: [{ toolCallId: normal.id, isError: false }], noProgress: false }
  }
  const mixed = await engine.executeToolCalls([preview, normal])
  assert.deepEqual(mixed.results.map((r: any) => r.isError), [true, false])
})

test('preview fallback drops the image and script, keeps permissions and history intact', async () => {
  for (const textOnly of [true, false]) {
    let requests = 0
    const input = { label: '按钮', script: "return page.locator('button')" }
    const { engine } = fixture(async (messages: Message[], _stream, tools) => {
      requests++
      if (requests === 1) {
        return { content: '', toolCalls: [{ id: 'p', name: 'visual_preview', input }] }
      }
      assert.deepEqual(tools, [])
      assert.ok(!JSON.stringify(messages).includes(input.script))
      const result = messages.find(m => m.toolCallId === 'p')
      if (!textOnly && requests === 2) {
        assert.equal(result?.contentBlocks?.[0].type, 'image')
        throw new Error('image not supported')
      }
      assert.equal(result?.contentBlocks, undefined)
      assert.match(result?.content ?? '', /本次模型请求未附图/)
      return { content: '仅展示图片' }
    })
    engine.config.provider.modelCapabilities = { test: textOnly ? ['text_only'] : [] }
    engine.tools = [{ name: 'visual_preview', getDefinition: () => ({ name: 'visual_preview' }) }]
    engine.buildRequestMessages = () => engine.prepareRequestMessages(engine.config.messages, [])
    engine.toolOrchestrator.runTools = async (calls: any[]) => {
      assert.deepEqual(calls[0].input, input)
      return { noProgress: false, results: [{
        toolCallId: 'p', toolName: 'visual_preview', content: 'ok',
        isError: false, contentBlocks: [{ type: 'image' }],
      }] }
    }
    assert.equal((await engine.query('查看效果')).content, '仅展示图片')
    assert.equal(requests, textOnly ? 2 : 3)
    assert.ok(JSON.stringify(engine.config.messages).includes(input.script))
  }
})

test('continues deliberate repetition only after the provider reports truncation', async () => {
  const first = 'ABC'.repeat(800)
  const rest = 'ABC'.repeat(200)
  let attempts = 0
  const { engine, events } = fixture(async (messages, stream) => {
    attempts++
    const truncated = attempts === 1
    const content = truncated ? first : rest
    if (!truncated) {
      const previous = messages.find((message: Message) => message.role === 'assistant')
      assert.equal(previous?.content, first)
    }
    stream('', 'start')
    stream(content, 'delta')
    return { content, incomplete: truncated, stopReason: truncated ? 'length' : 'stop' }
  })

  await engine.query('原样输出一千个 ABC')

  assert.equal(attempts, 2)
  assert.equal(engine.getLastTerminationReason(), 'model_completed')
  const parts = events.flatMap(event => event.type === 'content_delta' ? [event.text] : [])
  assert.equal(parts.join(''), first + rest)
  assert.ok(!events.some(event => event.type === 'stream_retry' || event.type === 'content_discard'))
})

test('bounds automatic continuation on provider truncation while retaining every partial response', async () => {
  const partial = 'ABC'.repeat(800)
  let attempts = 0
  const { engine, events } = fixture(async (_messages, stream, _tools, options) => {
    attempts++
    stream('', 'start')
    stream(partial, 'delta')
    assert.equal(options.signal.aborted, false)
    return { content: partial, incomplete: true, stopReason: 'length' }
  })

  await assert.rejects(engine.query('输出很长的重复文本'), /已保留现有进度/)
  assert.equal(attempts, 4)
  assert.equal(engine.getLastTerminationReason(), 'output_limit')
  assert.deepEqual(
    engine.getMessages().filter((message: Message) => message.role === 'assistant')
      .map((message: Message) => message.content),
    Array.from({ length: attempts }, () => partial)
  )
  const parts = events.flatMap(event => event.type === 'content_delta' ? [event.text] : [])
  assert.equal(parts.join(''), partial.repeat(attempts))
})

test('progress reminders remain hidden and preserve tools, iteration limits and completion', async () => {
  for (const enabled of [true, false]) {
    const requests: Message[][] = []
    const choices: unknown[] = []
    let executions = 0
    const { engine, events } = fixture(async (messages, _stream, tools, options) => {
      requests.push(messages)
      choices.push(options.toolChoice)
      assert.equal(tools.length, 1)
      if (requests.length > 12) return { content: '任务已完成' }
      return {
        content: '',
        toolCalls: [{ id: `read-${requests.length}`, name: 'bash', input: {
          command: 'cat src/a.ts', description: `调查 ${requests.length}`,
        } }],
      }
    }, 20)
    Object.assign(engine.config, { cwd: '/workspace', progressRemindersEnabled: enabled })
    engine.tools = [{ getDefinition: () => ({ name: 'bash', input_schema: { type: 'object' } }) }]
    engine.executeToolCalls = async (calls: any[]) => {
      executions++
      return {
        noProgress: false,
        results: calls.map(call => ({ toolCallId: call.id, toolName: 'bash',
          content: 'const state = 1', isError: false })),
      }
    }
    const result = await engine.query('检查代码并完成任务')
    assert.equal(result.content, '任务已完成')
    assert.equal(executions, 12)
    assert.equal(requests.length, 13)
    assert.equal(engine.getLastTerminationReason(), 'model_completed')
    assert.ok(choices.every(choice => choice === undefined))
    const reminders = engine.getMessages().filter((message: Message) =>
      message.runtimeContext?.key === 'progress-reminder') as Message[]
    assert.equal(reminders.length, enabled ? 3 : 0)
    assert.ok(reminders.every(message => message.internal))
    assert.ok(events.every(event => event.type !== 'user_input' &&
      !(event.type === 'system_notification' && event.subtype === 'runtime_notice')))
    assert.ok(requests.some(messages => messages.some(message =>
      message.runtimeContext?.key === 'progress-reminder')) === enabled)
    for (let i = 1; i < requests.length; i++) {
      assert.deepEqual(requests[i].slice(0, requests[i - 1].length), requests[i - 1])
    }
  }
})

test('progress settings can disable new reminders during a running task', async () => {
  let requests = 0
  let enabled = true
  const { engine } = fixture(async () => {
    requests++
    if (requests > 10) return { content: '完成' }
    if (requests === 4) enabled = false
    return { content: '', toolCalls: [{ id: `read-${requests}`, name: 'bash',
      input: { command: 'cat src/a.ts' } }] }
  }, 15)
  Object.assign(engine.config, {
    cwd: '/workspace', progressRemindersEnabled: () => enabled,
  })
  engine.executeToolCalls = async (calls: any[]) => ({
    noProgress: false,
    results: calls.map(call => ({ toolCallId: call.id, toolName: 'bash',
      content: 'same evidence', isError: false })),
  })
  assert.equal((await engine.query('解释代码')).content, '完成')
  assert.equal(engine.getMessages().filter((message: Message) =>
    message.runtimeContext?.key === 'progress-reminder').length, 1)
})

test('a failing progress observer or settings reader does not interrupt the model loop', async () => {
  const { ProgressObserver } = requireModule('../core/engine/progress/ProgressObserver')
  for (const failure of ['observation', 'settings']) {
    let requests = 0
    const observerMock = failure === 'observation'
      ? mock.method(ProgressObserver.prototype, 'observe', () => { throw new Error('observer failed') })
      : undefined
    const { engine } = fixture(async () => {
      requests++
      if (requests > 4) return { content: '继续完成' }
      return { content: '', toolCalls: [{ id: `read-${requests}`, name: 'bash',
        input: { command: 'cat src/a.ts' } }] }
    }, 8)
    Object.assign(engine.config, {
      cwd: '/workspace',
      progressRemindersEnabled: failure === 'settings'
        ? () => { throw new Error('settings failed') } : true,
    })
    engine.executeToolCalls = async (calls: any[]) => ({
      noProgress: false,
      results: calls.map(call => ({ toolCallId: call.id, toolName: 'bash',
        content: 'evidence', isError: false })),
    })
    try {
      assert.equal((await engine.query('完成任务')).content, '继续完成')
      assert.equal(requests, 5)
      assert.equal(engine.getLastTerminationReason(), 'model_completed')
    } finally {
      observerMock?.mock.restore()
    }
  }
})

test('steers a running stream with FIFO inputs, preserving partial text and the original task', async () => {
  const started = deferred()
  const preparation = deferred<Message>()
  const requests: Message[][] = []
  let firstSignal!: AbortSignal
  const { engine, events } = fixture(async (messages, delta, _tools, options) => {
    requests.push(messages)
    if (requests.length === 1) {
      firstSignal = options.signal
      delta('', 'start')
      delta('已有进展', 'delta')
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        started.resolve()
      })
    }
    delta('', 'start')
    delta('完成追加要求', 'delta')
    return { content: '完成追加要求' }
  })
  const query = engine.query('原始任务', undefined, 'original')
  await started.promise
  const first = engine.enqueueUserInput(() => preparation.promise)
  const second = engine.enqueueUserInput(async () => user('second', '同一条补充'))
  assert.ok(first)
  assert.ok(second)
  assert.equal(firstSignal.aborted, true)
  assert.equal(engine.abortController.signal.aborted, false)
  preparation.resolve(user('first', '同一条补充'))
  await Promise.all([first, second, query])
  assert.deepEqual(requests[1].map(message => message.content), ['原始任务', '已有进展', '同一条补充', '同一条补充'])
  assert.deepEqual(events.filter(event => event.type === 'user_input').map((event: any) => event.message.id), ['first', 'second'])
  assert.equal(events.filter(event => event.type === 'message_complete').length, 1)
  assert.equal(engine.bashTool.cancelAll.mock.callCount(), 0)
  assert.equal(engine.enqueueUserInput(async () => user('too-late')), undefined)
})

test('waits for tool results before inserting new input, including at the execution budget', async () => {
  const toolStarted = deferred()
  const toolFinished = deferred()
  const requests: Message[][] = []
  const { engine } = fixture(async (messages) => {
    requests.push(messages)
    return requests.length === 1
      ? { content: '检查文件', toolCalls: [{ id: 'read', name: 'read_file', input: {} }] }
      : { content: '检查完成' }
  }, 1)
  engine.executeToolCalls = async () => {
    toolStarted.resolve()
    await toolFinished.promise
    return { results: [{ toolCallId: 'read', toolName: 'read_file', content: '文件正文' }], noProgress: true }
  }
  const query = engine.query('检查')
  await toolStarted.promise
  const input = engine.enqueueUserInput(async () => user('followup'))
  assert.equal(engine.abortController.signal.aborted, false)
  toolFinished.resolve()
  await Promise.all([input, query])
  assert.deepEqual(requests[1].map(message => message.role), ['user', 'assistant', 'tool', 'user'])
  assert.equal(requests[1][2].toolCallId, 'read')
  assert.equal(requests[1][3].id, 'followup')
  assert.equal(engine.bashTool.cancelAll.mock.callCount(), 0)
})

test('a failed attachment does not terminate the task or discard later inputs', async () => {
  const visual = deferred<{ contexts: [] }>()
  const requests: Message[][] = []
  const { engine } = fixture(async messages => { requests.push(messages); return { content: '完成' } })
  engine.visualContextBuilder.buildPending = () => visual.promise
  const query = engine.query('原始任务')
  const failed = engine.enqueueUserInput(async () => { throw new Error('附件不存在') })
  const rejection = assert.rejects(failed, /附件不存在/)
  const accepted = engine.enqueueUserInput(async () => user('valid'))
  visual.resolve({ contexts: [] })
  await Promise.all([query, accepted, rejection])
  assert.deepEqual(requests[0].filter(message => message.role === 'user').map(message => message.content), ['原始任务', 'valid'])
})

test('stop rejects queued messages even when a tool has not returned yet', async () => {
  const toolStarted = deferred()
  const toolFinished = deferred()
  const { engine } = fixture(async () => ({
    content: '', toolCalls: [{ id: 'read', name: 'read_file', input: {} }],
  }))
  engine.executeToolCalls = async () => {
    toolStarted.resolve()
    await toolFinished.promise
    return { results: [] }
  }
  const query = engine.query('原始任务')
  const cancelledQuery = assert.rejects(query, QueryCancelledError)
  await toolStarted.promise
  const input = engine.enqueueUserInput(async () => user('never-consumed'))
  const cancelledInput = assert.rejects(input, QueryCancelledError)
  engine.cancel('用户停止生成')
  await cancelledInput
  toolFinished.resolve()
  await cancelledQuery
})

test('stop cancels pending preparation immediately and rejects queued inputs', async () => {
  const preparing = deferred()
  const never = deferred<Message>()
  const visual = deferred<{ contexts: [] }>()
  const { engine } = fixture(async () => ({ content: '不可到达' }))
  engine.visualContextBuilder.buildPending = () => visual.promise
  const query = engine.query('原始任务')
  const first = engine.enqueueUserInput(() => { preparing.resolve(); return never.promise })
  const second = engine.enqueueUserInput(async () => user('second'))
  const failures = [assert.rejects(query, QueryCancelledError), assert.rejects(first, QueryCancelledError), assert.rejects(second, QueryCancelledError)]
  visual.resolve({ contexts: [] })
  await preparing.promise
  engine.cancel('用户停止生成')
  await Promise.all(failures)
  never.resolve(user('late'))
  assert.equal(engine.config.messages.some((message: Message) => message.id === 'late'), false)
})

test('routes steering by explicit session and falls back to a new turn once the engine closes', async () => {
  const accepted = deferred()
  let prepared: (() => Promise<Message>) | undefined
  let queuedSession: string | undefined
  const runtime = {
    activeRequest: Promise.resolve(), requestQueue: Promise.resolve(), isStreaming: true,
    engine: { enqueueUserInput: (prepare: () => Promise<Message>) => { prepared = prepare; return accepted.promise } },
  }
  const service: any = Object.assign(Object.create(ChatService.prototype), {
    currentSessionId: 'other', sessions: [{ id: 'one' }, { id: 'other' }],
    sessionRuntimes: new Map([['one', runtime]]),
    providerService: { getActiveProvider: () => ({ apiFormat: 'openai_chat' }) },
    prepareSteeringMessage: async (sessionId: string) => user(sessionId),
    taskManager: { runInSession: async (sessionId: string, operation: () => Promise<void>) => { queuedSession = sessionId; await operation() } },
    runMessage: async () => undefined,
  })
  const send = service.sendMessage('追加', [], [], 'client-id', 'one')
  assert.equal((await prepared!()).id, 'one')
  accepted.resolve()
  await send
  assert.equal(queuedSession, undefined)
  runtime.engine.enqueueUserInput = () => undefined as any
  await service.sendMessage('新一轮', [], [], 'next', 'one')
  assert.equal(queuedSession, 'one')
})

test('accepts messages during initial preparation and persists their text, attachments and requirements in one run', async () => {
  const memoryReady = deferred()
  const modelStarted = deferred()
  const finishModel = deferred()
  const requests: Message[][] = []
  const { engine } = fixture(async messages => {
    requests.push(messages)
    modelStarted.resolve()
    await finishModel.promise
    return { content: '全部完成' }
  })
  const session: any = { id: 'one', workDir: '/workspace', messages: [], transcript: [], createdAt: 1, updatedAt: 1 }
  const events: AgentServerEvent[] = []
  const service: any = Object.assign(Object.create(ChatService.prototype), {
    sessions: [session], currentSessionId: 'one', sessionRuntimes: new Map(),
    transcriptDeltaBuffers: new Map(), transcriptDeltaFlushAt: new Map(),
    activeThinkingBlockIds: new Map(), activeAssistantBlockIds: new Map(),
    providerService: { getActiveProvider: () => ({ apiFormat: 'openai_chat' }) },
    memoryManager: {
      initialize: () => memoryReady.promise,
      captureUserMessage: async () => undefined,
      archiveScope: async () => undefined,
      captureAssistantReply: async () => undefined,
    },
    taskManager: {
      runInSession: async (_sessionId: string, operation: () => Promise<void>) => operation(),
      setActiveRequestContext: () => undefined,
      listTasks: () => [],
    },
    resolveSlashCommand: async (content: string) => ({ handled: false, content }),
    resolveAttachments: async (attachments: unknown[]) => attachments,
    initializeQueryEngine: async (_session: unknown, runtime: any) => {
      runtime.engine = engine
      engine.onAgentEvent((event: AgentServerEvent) => {
        events.push(service.recordAgentEvent(session, event))
      })
    },
    agentEventCallback: (event: AgentServerEvent) => events.push(event),
    getCurrentModel: () => 'test',
    saveSessions: () => undefined,
  })
  const first = service.sendMessage('原始任务', [], [], 'initial', 'one')
  const second = service.sendMessage('补充任务', [{
    kind: 'text', name: 'app.ts', path: '/workspace/app.ts', text: 'const n = 1', size: 11,
  }], [{ type: 'file', path: '/workspace/app.ts', name: 'app.ts' }], 'followup', 'one')
  const third = service.sendMessage('再补充', [], [], 'third', 'one')
  memoryReady.resolve()
  await modelStarted.promise
  await Promise.all([second, third])
  assert.equal(session.activeRun.id, 'run-initial')
  assert.equal(session.activeRun.status, 'running')
  assert.deepEqual(session.transcript.map((block: any) => block.id), ['initial', 'followup', 'third'])
  finishModel.resolve()
  await first
  assert.equal(requests.length, 1)
  assert.deepEqual(session.messages.filter((message: Message) => message.role === 'user').map((message: Message) => message.content),
    ['原始任务', '补充任务', '再补充'])
  assert.equal(session.messages[1].attachments[0].path, '/workspace/app.ts')
  assert.match(session.messages[1].contentBlocks[0].text, /const n = 1/)
  assert.equal(session.requestContexts.length, 1)
  assert.equal(session.requestContexts[0].requirements.length, 3)
  assert.equal(session.requestContexts[0].references[0].id, 'followup-ref-1')
  assert.equal(session.activeRun.status, 'completed')
  assert.equal(events.filter(event => event.type === 'message_complete').length, 1)
})
