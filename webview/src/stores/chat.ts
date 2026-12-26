import { defineStore } from 'pinia'
import { ref, computed, toRaw, isRef, shallowReactive, watch } from 'vue'
import { useVSCode } from '@/composables/useVSCode'
import { useProviderStore } from './provider'
import { useAgentStore } from './agent'
import type {
  Session,
  UIMessage,
  AgentServerEvent,
  TokenUsage,
  AttachmentContext,
  SessionListItem,
  MessageSkill,
  InlineMessageSegment,
  SessionAgentRuntimeSnapshot,
  VerificationImageRequest,
} from '@/types'

import { reorderTranscript } from '@/utils/messageGrouping'

type JsonSafeValue =
  string | number | boolean | null | JsonSafeValue[] | { [key: string]: JsonSafeValue }

function toPlainJsonSafe(value: unknown): JsonSafeValue | undefined {
  if (isRef(value)) {
    return toPlainJsonSafe(value.value)
  }

  const rawValue = toRaw(value)

  if (rawValue === null) return null

  const valueType = typeof rawValue
  if (valueType === 'string' || valueType === 'number' || valueType === 'boolean') {
    return rawValue as string | number | boolean
  }

  if (
    valueType === 'undefined' ||
    valueType === 'function' ||
    valueType === 'symbol' ||
    valueType === 'bigint'
  ) {
    return undefined
  }

  if (Array.isArray(rawValue)) {
    return rawValue.map(item => toPlainJsonSafe(item) ?? null)
  }

  if (valueType === 'object') {
    const plainObject: { [key: string]: JsonSafeValue } = {}
    Object.entries(rawValue as Record<string, unknown>).forEach(([key, entryValue]) => {
      const plainValue = toPlainJsonSafe(entryValue)
      if (plainValue !== undefined) {
        plainObject[key] = plainValue
      }
    })
    return plainObject
  }

  return undefined
}

/**
 * 旧会话可能没有保存服务端 usage，只能按消息内容做保守估算。
 * 该值只用于恢复界面上的上下文进度，不参与后续累计消耗。
 */
function estimateHistoricalUsage(session: Session, contextWindow: number): TokenUsage {
  let chars = 0

  for (const message of session.messages || []) {
    if (message.internal) continue
    chars += message.content?.length || 0
    for (const block of message.contentBlocks || []) {
      chars += block.text?.length || 0
      chars += block.source?.data?.length || 0
    }
    for (const toolCall of message.toolCalls || []) {
      try {
        chars += JSON.stringify(toolCall.input ?? toolCall.args ?? '').length
      } catch {
        // 非 JSON 工具参数不影响其余消息的估算。
      }
    }
  }

  const estimatedTokens = Math.ceil(chars / 4)
  const effectiveContextWindow = Math.max(
    contextWindow - Math.min(20_000, Math.floor(contextWindow * 0.1)),
    1
  )

  return {
    estimated: true,
    contextWindow,
    effectiveContextWindow,
    lastPromptTokens: estimatedTokens,
    lastTotalTokens: estimatedTokens,
    estimatedCurrentTokens: estimatedTokens,
    percentUsed: Math.min(Math.round((estimatedTokens / effectiveContextWindow) * 100), 100),
  }
}

export const useChatStore = defineStore('chat', () => {
  const vscode = useVSCode()
  const agentStore = useAgentStore()

  const currentSession = ref<Session | null>(null)
  const sessions = ref<Session[]>([])
  const isStreaming = ref(false)
  const providerStore = useProviderStore()
  const chatState = ref<
    'idle' | 'thinking' | 'waiting_permission' | 'waiting_interaction' | 'stopped'
  >('idle')
  const streamingText = ref('')
  const streamingToolInput = ref('')
  const activeToolUseId = ref<string | null>(null)
  const activeToolName = ref<string | null>(null)
  const permissionResponseTimers = new Map<string, number>()
  const pendingPermissionResponses = new Map<
    string,
    {
      response: {
        requestId: string
        sessionId?: string
        approved: boolean
        reason?: string
        updatedInput?: unknown
        rule?: 'once' | 'always'
      }
      retryIndex: number
    }
  >()
  let ignorePermissionRequests = false
  let stopRequested = false
  const tokenUsage = ref<TokenUsage | null>(null)
  const uiMessages = ref<UIMessage[]>([])
  const activeAssistantMessageId = ref<string | null>(null)
  // 授权记录仍随会话持久化；底部卡片按请求顺序逐个展示。
  const pendingPermissions = computed(() =>
    uiMessages.value
      .filter(
        (message): message is Extract<UIMessage, { type: 'permission_request' }> =>
          message.type === 'permission_request' && message.responseState === 'pending'
      )
      .sort((left, right) => left.timestamp - right.timestamp)
  )
  const pendingPermission = computed(() => pendingPermissions.value[0] || null)
  const pendingOptimisticUserMessageIds = ref(new Set<string>())
  const sendError = ref('')
  const agentTaskNotifications = ref<
    Record<string, NonNullable<Extract<UIMessage, { type: 'tool_use' }>['notification']>>
  >({})
  // 虚拟列表会回收消息组件，所有可展开区域都按稳定 ID 保存在会话级状态中。
  // Record 的单键读写是 O(1)，不会随流式 token 到达扫描消息数组。
  const expandedStateById = ref<Record<string, boolean>>({})
  const openAgentResultToolUseId = ref<string | null>(null)
  const activeThinkingMessageId = ref<string | null>(null)

  // ===== 性能优化：流式更新 rAF 批量合并 =====
  // 高频事件（content_delta / thinking / bash_output）不再每个 token 都触发
  // findIndex + splice + Vue 响应式更新，而是合并到每帧最多执行一次。
  // 这是导致对话列表卡顿的核心原因：几百 token 的回答会产生几百次 O(n)
  // 数组扫描 + splice 重渲染，主线程被占满后虚拟滚动测量也跟不上。
  let assistantTextRaf = 0
  let thinkingBlockRaf = 0
  let bashUpdateRaf = 0
  let toolUseRaf = 0
  let pendingThinkingDelta = ''
  const pendingBashUpdates = new Map<string, { stdout: string; stderr: string; taskId?: string }>()

  // 会话隔离：每个会话独立的思考记录 ID，避免并发会话共用 activeThinkingMessageId
  const thinkingMessageIdBySession = new Map<string, string | null>()

  // 性能优化：缓存 streaming-assistant / streaming-thinking / tool_use 消息的索引，
  // 避免 upsert 时每次都 O(n) findIndex。当 uiMessages 被全量重建时需重置为 -1 / clear。
  let streamingAssistantIndex = -1
  let streamingThinkingIndex = -1
  const toolUseIndexCache = new Map<string, number>()

  function scheduleAssistantTextUpdate() {
    if (assistantTextRaf) return
    assistantTextRaf = window.requestAnimationFrame(() => {
      assistantTextRaf = 0
      upsertAssistantText()
    })
  }

  function scheduleToolUseUpdate() {
    if (toolUseRaf) return
    toolUseRaf = window.requestAnimationFrame(() => {
      toolUseRaf = 0
      upsertToolUse()
    })
  }

  function scheduleThinkingBlockUpdate(delta: string) {
    pendingThinkingDelta += delta
    if (thinkingBlockRaf) return
    thinkingBlockRaf = window.requestAnimationFrame(() => {
      thinkingBlockRaf = 0
      const text = pendingThinkingDelta
      pendingThinkingDelta = ''
      if (text) upsertThinkingBlock(text)
    })
  }

  function scheduleBashOutput(
    toolUseId: string,
    stream: 'stdout' | 'stderr',
    text: string,
    taskId?: string
  ) {
    const pending = pendingBashUpdates.get(toolUseId) || { stdout: '', stderr: '', taskId }
    if (stream === 'stdout') pending.stdout += text
    else pending.stderr += text
    if (taskId) pending.taskId = taskId
    pendingBashUpdates.set(toolUseId, pending)
    if (bashUpdateRaf) return
    bashUpdateRaf = window.requestAnimationFrame(() => {
      bashUpdateRaf = 0
      for (const [id, batch] of pendingBashUpdates) {
        if (batch.stdout) appendBashOutput(id, 'stdout', batch.stdout, batch.taskId)
        if (batch.stderr) appendBashOutput(id, 'stderr', batch.stderr, batch.taskId)
      }
      pendingBashUpdates.clear()
    })
  }

  function flushStreamingRafs() {
    if (assistantTextRaf) {
      window.cancelAnimationFrame(assistantTextRaf)
      assistantTextRaf = 0
      upsertAssistantText()
    }
    if (thinkingBlockRaf) {
      window.cancelAnimationFrame(thinkingBlockRaf)
      thinkingBlockRaf = 0
      if (pendingThinkingDelta) {
        upsertThinkingBlock(pendingThinkingDelta)
        pendingThinkingDelta = ''
      }
    }
    if (toolUseRaf) {
      window.cancelAnimationFrame(toolUseRaf)
      toolUseRaf = 0
      upsertToolUse()
    }
    if (bashUpdateRaf) {
      window.cancelAnimationFrame(bashUpdateRaf)
      bashUpdateRaf = 0
      for (const [id, batch] of pendingBashUpdates) {
        if (batch.stdout) appendBashOutput(id, 'stdout', batch.stdout, batch.taskId)
        if (batch.stderr) appendBashOutput(id, 'stderr', batch.stderr, batch.taskId)
      }
      pendingBashUpdates.clear()
    }
  }

  const currentModel = computed(() => providerStore.currentModel)
  const messages = computed(() => currentSession.value?.messages || [])

  function initialize() {
    window.addEventListener('message', handleMessage)
  }

  const screenshotCache = shallowReactive(new Map<string, string | null>())
  const screenshotRequests = new Map<string, { requestId: string; timeout: number }>()
  let screenshotRequestSequence = 0
  const screenshotKey = (sessionId: string, id: string, size: VerificationImageRequest['size']) => `${sessionId}:${id}:${size}`

  watch(() => currentSession.value?.id, () => {
    for (const request of screenshotRequests.values()) window.clearTimeout(request.timeout)
    screenshotRequests.clear()
  }, { flush: 'sync' })

  function verificationImage(id: string, size: VerificationImageRequest['size']): string | null | undefined {
    const sessionId = currentSession.value?.id
    return sessionId ? screenshotCache.get(screenshotKey(sessionId, id, size)) : undefined
  }

  function requestVerificationImage(imageId: string, size: VerificationImageRequest['size']) {
    const sessionId = currentSession.value?.id
    if (!sessionId) return
    const key = screenshotKey(sessionId, imageId, size)
    if (screenshotCache.has(key) || screenshotRequests.has(key)) return
    const requestId = `verification-${++screenshotRequestSequence}`
    const timeout = window.setTimeout(() => receiveVerificationImage({ sessionId, imageId, requestId, size }), 12_000)
    screenshotRequests.set(key, { requestId, timeout })
    vscode.postMessage({ type: 'verification.image.request', data: { sessionId, imageId, requestId, size } })
  }

  function receiveVerificationImage(data: VerificationImageRequest & { base64?: string }) {
    if (!data || currentSession.value?.id !== data.sessionId) return
    const key = screenshotKey(data.sessionId, data.imageId, data.size)
    const request = screenshotRequests.get(key)
    if (!request || request.requestId !== data.requestId) return
    window.clearTimeout(request.timeout)
    screenshotRequests.delete(key)
    screenshotCache.set(key, data.base64 ? `data:image/png;base64,${data.base64}` : null)
    let bytes = [...screenshotCache.values()].reduce((sum, image) => sum + (image?.length || 0), 0)
    for (const [cachedKey, image] of screenshotCache) {
      if (screenshotCache.size <= 48 && bytes <= 24 * 1024 * 1024) break
      if (cachedKey === key) break
      screenshotCache.delete(cachedKey)
      bytes -= image?.length || 0
    }
  }

  function createNewSession() {
    vscode.postMessage({
      type: 'session.new',
      data: null,
    })
  }

  function handleMessage(event: MessageEvent) {
    const message = event.data

    switch (message.type) {
      case 'verification.image.response':
        receiveVerificationImage(message.data)
        break
      case 'session.restored':
        flushStreamingRafs()
        clearAllPermissionResponseRetries()
        currentSession.value = message.data.session
        agentStore.setActiveSession(message.data.session?.id || null)
        syncUiMessagesFromSession()
        break

      case 'session.created':
        flushStreamingRafs()
        clearAllPermissionResponseRetries()
        currentSession.value = message.data.session
        agentStore.setActiveSession(message.data.session.id)
        // 历史列表始终由紧随其后的 session.list 轻量消息维护。
        syncUiMessagesFromSession()
        break

      case 'session.list':
        sessions.value = mergeSessionList(message.data.sessions || [])
        break

      case 'chat.status':
        chatState.value = message.data.state === 'idle' ? 'idle' : message.data.state
        break

      case 'chat.messages.update':
        if (message.data.session && currentSession.value &&
          message.data.session.id !== currentSession.value.id) break
        flushStreamingRafs()
        if (message.data.session) {
          currentSession.value = message.data.session
        } else if (currentSession.value) {
          currentSession.value.messages = message.data.messages
        }
        syncUiMessagesFromSession(true)
        break

      case 'chat.message.stream':
        handleStreamMessage(message.data)
        break

      case 'chat.send.rejected': {
        if (message.data.sessionId && message.data.sessionId !== currentSession.value?.id) break
        const id = `optimistic-${message.data.messageId}`
        pendingOptimisticUserMessageIds.value.delete(id)
        uiMessages.value = uiMessages.value.filter(item => item.id !== id)
        toolUseIndexCache.clear()
        streamingAssistantIndex = -1
        streamingThinkingIndex = -1
        if (!stopRequested) {
          sendError.value = `消息未发送：${message.data.message}`
          if (!message.data.running && !pendingOptimisticUserMessageIds.value.size) chatState.value = 'idle'
          restorePendingRequestState()
        }
        break
      }

      case 'agent.event':
        // 后台会话仍会持续产生事件；只渲染当前会话，完整状态由扩展写入对应 Session。
        if (message.data.sessionId && message.data.sessionId !== currentSession.value?.id) {
          break
        }
        handleAgentEvent(message.data)
        break

      case 'session.runtime.snapshot':
        restoreSessionRuntimeSnapshot(message.data as SessionAgentRuntimeSnapshot)
        break

      case 'error':
        console.error('Extension error:', message.data.message)
        break
    }
  }

  function mergeSessionList(items: SessionListItem[]): Session[] {
    return items
      .map(item => ({
        id: item.id,
        name: item.title,
        createdAt: new Date(item.createdAt).getTime(),
        updatedAt: new Date(item.modifiedAt).getTime(),
        messages: [],
        workDir: item.workDir || '',
        isRunning: item.isRunning,
        messageCount: item.messageCount,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  function syncUiMessagesFromSession(preserveRuntime = false) {
    if (!currentSession.value) {
      uiMessages.value = []
      agentTaskNotifications.value = {}
      expandedStateById.value = {}
      openAgentResultToolUseId.value = null
      activeThinkingMessageId.value = null
      tokenUsage.value = null
      activeAssistantMessageId.value = null
      chatState.value = 'idle'
      return
    }

    // 会话切换/新建时不能沿用上一个会话的运行态；同会话增量更新才保留它们。
    if (!preserveRuntime) {
      sendError.value = ''
      pendingOptimisticUserMessageIds.value.clear()
      ignorePermissionRequests = false
      stopRequested = false
      activeAssistantMessageId.value = null
      streamingText.value = ''
      streamingToolInput.value = ''
      activeToolUseId.value = null
      activeToolName.value = null
      agentTaskNotifications.value = {}
      expandedStateById.value = {}
      openAgentResultToolUseId.value = null
      // 清理旧会话的思考记录 ID，但保留新会话自己的
      const sessionId = currentSession.value?.id
      if (sessionId) {
        activeThinkingMessageId.value = thinkingMessageIdBySession.get(sessionId) || null
      } else {
        activeThinkingMessageId.value = null
      }
      const model = currentSession.value.runtimeConfig?.model || providerStore.currentModel
      const contextWindow =
        providerStore.activeProvider?.modelContextWindows?.[model] ||
        providerStore.activeProvider?.autoCompactWindow ||
        200_000
      tokenUsage.value =
        currentSession.value.tokenUsage ||
        estimateHistoricalUsage(currentSession.value, contextWindow)
      chatState.value =
        currentSession.value.activeRun?.status === 'running' || currentSession.value.isRunning
          ? 'thinking'
          : 'idle'
    }

    // 性能优化：如果是追加模式且已有消息，只处理新增的部分
    const existingCount = uiMessages.value.filter(
      m => !m.id.startsWith('optimistic-') && !m.id.startsWith('streaming-')
    ).length
    const isAppendMode =
      preserveRuntime && existingCount > 0 && currentSession.value.messages.length > existingCount

    // 合并 agentTaskNotifications，保留本地已有的通知（避免被后端旧数据覆盖）
    const incomingNotifications = currentSession.value.agentTaskNotifications || {}
    agentTaskNotifications.value = {
      ...agentTaskNotifications.value,
      ...incomingNotifications,
    }

    let transcriptNotificationCount = 0
    for (const block of currentSession.value.transcript || []) {
      if (block.type === 'tool_use') {
        if (block.notification) {
          agentTaskNotifications.value[block.toolUseId] = block.notification
          transcriptNotificationCount++
        } else if (block.toolName === 'agent' && !block.isPending) {
          // 兜底：如果 agent 工具没有 notification 但已经不是 pending 状态，
          // 说明是旧数据或者通知丢失，创建一个默认的完成状态
          const fallbackNotification = {
            taskId: block.toolUseId,
            toolUseId: block.toolUseId,
            status: 'completed' as const,
            summary: '执行完成（历史数据）',
            timestamp: new Date(block.timestamp || Date.now()).toISOString(),
          }
          agentTaskNotifications.value[block.toolUseId] = fallbackNotification
          transcriptNotificationCount++
        }
      }
    }
    agentStore.restoreFromNotifications(agentTaskNotifications.value, currentSession.value.id)

    if (currentSession.value.transcript?.length) {
      // 流式过程中，保留前端流式构建的临时消息，不要用后端 transcript 完全重建
      const isStreaming =
        chatState.value === 'thinking' ||
        chatState.value === 'waiting_permission' ||
        chatState.value === 'waiting_interaction'

      // 保留内存中已有的图片 base64，避免 transcript 重建（读盘可能缺失）时闪掉刚展示的图片
      const existingImageBase64 = new Map<string, string>()
      for (const message of uiMessages.value) {
        if (message.type === 'image_generation' && message.image?.base64) {
          existingImageBase64.set(message.imageId, message.image.base64)
        }
      }

      const reordered = reorderTranscript(currentSession.value.transcript) as UIMessage[]
      let rebuiltMessages = reordered.map(message => {
        const localResponse = message.type === 'permission_request'
          ? pendingPermissionResponses.get(message.requestId)
          : undefined
        if (
          message.type === 'permission_request' &&
          message.responseState === 'pending' &&
          localResponse
        ) {
          return {
            ...message,
            responseState: localResponse.response.approved ? 'approved' as const : 'denied' as const,
          }
        }
        if (
          !preserveRuntime &&
          (message.type === 'permission_request' || message.type === 'interaction_request') &&
          message.responseState === 'pending'
        ) {
          return {
            ...message,
            deferred: true,
            requestedAt: message.requestedAt || message.timestamp,
          }
        }
        if (message.type !== 'image_generation') return message
        if (message.image?.base64) return message
        const cached = existingImageBase64.get(message.imageId)
        if (!cached) return message
        return {
          ...message,
          image: message.image
            ? { ...message.image, base64: cached }
            : { base64: cached, mime: 'image/png' },
        }
      })

      // 流式过程中，保留前端临时消息（thinking、assistant streaming）
      if (isStreaming) {
        const streamingMessages = uiMessages.value.filter(
          m =>
            (m.type === 'thinking' && m.id === activeThinkingMessageId.value) ||
            m.id === 'streaming-thinking' ||
            (m.type === 'assistant_text' && m.status === 'streaming') ||
            m.id === 'streaming-assistant' ||
            (m.type === 'tool_use' && m.isPending && m.partialInput)
        )
        // 移除 transcript 中可能存在的同类型旧消息，用流式临时消息替换
        const streamingIds = new Set(streamingMessages.map(message => message.id))
        rebuiltMessages = rebuiltMessages.filter(
          m =>
            !streamingIds.has(m.id) &&
            m.id !== activeThinkingMessageId.value &&
            m.id !== 'streaming-thinking' &&
            m.id !== 'streaming-assistant'
        )
        rebuiltMessages.push(...streamingMessages)
      }

      // 复用相同 id/type 的消息对象，避免虚拟列表把已有项识别为全新项，
      // 从而丢失动态高度缓存并触发可见区域闪烁。
      const previousById = new Map(uiMessages.value.map(message => [message.id, message]))
      rebuiltMessages = removeReconciledOptimisticMessages([
        ...rebuiltMessages,
        ...uiMessages.value.filter(message => pendingOptimisticUserMessageIds.value.has(message.id)),
      ])
      uiMessages.value = rebuiltMessages.map(message => {
        const previous = previousById.get(message.id)
        if (previous && previous.type === message.type) {
          Object.assign(previous, message)
          return previous
        }
        return message
      })
      for (const optimisticId of pendingOptimisticUserMessageIds.value) {
        if (!uiMessages.value.some(message => message.id === optimisticId)) {
          pendingOptimisticUserMessageIds.value.delete(optimisticId)
        }
      }
      // 缓存索引失效：uiMessages 被全量重建
      streamingAssistantIndex = -1
      streamingThinkingIndex = -1
      toolUseIndexCache.clear()
      const activeAssistant = uiMessages.value.find(
        message => message.type === 'assistant_text' && message.status === 'streaming'
      )
      activeAssistantMessageId.value = activeAssistant?.id || null
      streamingText.value = activeAssistant?.type === 'assistant_text' ? activeAssistant.content : ''
      if (!preserveRuntime) {
        const activeThinking = uiMessages.value.find(message =>
          message.type === 'thinking' && !message.endedAt && currentSession.value?.isRunning
        )
        activeThinkingMessageId.value = activeThinking?.id || null
      }
      if (!preserveRuntime) restorePendingRequestState()
      return
    }

    const existingRuntime = preserveRuntime
      ? new Map(
          uiMessages.value
            .filter(
              (message): message is Extract<UIMessage, { type: 'tool_use' }> =>
                message.type === 'tool_use'
            )
            .map(message => [message.toolUseId, message])
        )
      : new Map<string, Extract<UIMessage, { type: 'tool_use' }>>()

    const nextMessages: UIMessage[] = []

    // 性能优化：追加模式时，复用现有消息
    let startIndex = 0
    if (isAppendMode) {
      // 复用已有的消息（除了临时消息）
      nextMessages.push(
        ...uiMessages.value.filter(
          m => !m.id.startsWith('optimistic-') && !m.id.startsWith('streaming-')
        )
      )
      startIndex = existingCount
    }

    for (let i = startIndex; i < currentSession.value.messages.length; i++) {
      const message = currentSession.value.messages[i]
      if (message.internal) continue
      if (message.role === 'user') {
        nextMessages.push({
          id: message.id,
          type: 'user_text',
          content: message.content,
          timestamp: message.timestamp,
          attachments: message.attachments,
          inlineSegments: message.inlineSegments,
          steering: message.steering,
        })
        continue
      }

      if (message.role === 'assistant') {
        if (message.content) {
          nextMessages.push({
            id: message.id,
            type: 'assistant_text',
            content: message.content,
            timestamp: message.timestamp,
          })
        }

        const toolCalls = (message as any).toolCalls || []
        for (const toolCall of toolCalls) {
          const existing = existingRuntime.get(toolCall.id)
          nextMessages.push({
            id: toolCall.id,
            type: 'tool_use',
            toolName: toolCall.name,
            toolUseId: toolCall.id,
            input: toolCall.input ?? toolCall.args ?? null,
            timestamp: toolCall.startTime || message.timestamp,
            isPending:
              existing?.isPending ??
              (toolCall.status === 'pending' || toolCall.status === 'running'),
            bash: existing?.bash,
            workspaceFileChanges: existing?.workspaceFileChanges,
            notification: existing?.notification || agentTaskNotifications.value[toolCall.id],
          })
        }
        continue
      }

      if (message.role === 'tool') {
        const toolUseId = (message as any).toolCallId || message.id
        if ((message as any).toolName === 'bash') {
          mergeBashToolResult(nextMessages, toolUseId, message.content)
          continue
        }

        nextMessages.push({
          id: `${toolUseId}:result`,
          type: 'tool_result',
          toolUseId,
          content: message.content,
          isError: false,
          outcome: (message as any).outcome,
          screenshots: message.screenshots,
          timestamp: message.timestamp,
        })
      }
    }

    uiMessages.value = removeReconciledOptimisticMessages([
      ...nextMessages,
      ...uiMessages.value.filter(message => pendingOptimisticUserMessageIds.value.has(message.id)),
    ])
    // 缓存索引失效：uiMessages 被全量重建
    streamingAssistantIndex = -1
    streamingThinkingIndex = -1
    toolUseIndexCache.clear()
    if (!preserveRuntime) restorePendingRequestState()
  }

  /** 从当前消息列表重新计算等待状态，确保切回会话后操作卡片仍可响应。 */
  function restorePendingRequestState() {
    const pendingRequests = uiMessages.value
      .filter(
        message =>
          (message.type === 'permission_request' || message.type === 'interaction_request') &&
          message.responseState === 'pending'
      )
      .sort((left, right) => left.timestamp - right.timestamp)
    const latest = pendingRequests[pendingRequests.length - 1]

    if (pendingPermissions.value.length) chatState.value = 'waiting_permission'
    else if (latest?.type === 'interaction_request') chatState.value = 'waiting_interaction'
    else if (chatState.value === 'waiting_permission' || chatState.value === 'waiting_interaction') {
      chatState.value = currentSession.value?.isRunning ? 'thinking' : 'idle'
    }
  }

  /** 应用指定会话的运行快照；非当前会话只更新 Agent 分桶。 */
  function restoreSessionRuntimeSnapshot(snapshot: SessionAgentRuntimeSnapshot) {
    agentStore.replaceSessionAgents(snapshot.sessionId, snapshot.agents)
    if (snapshot.sessionId !== currentSession.value?.id) return
    for (const event of snapshot.pendingEvents) handleAgentEvent(event)
    restorePendingRequestState()
  }

  function removeReconciledOptimisticMessages(nextMessages: UIMessage[]) {
    const serverUserMessages = new Set(
      nextMessages
        .filter(
          (message): message is Extract<UIMessage, { type: 'user_text' }> =>
            message.type === 'user_text' && !message.id.startsWith('optimistic-user-')
        )
        .map(message => `optimistic-${message.id}`)
    )

    return nextMessages.filter(message => {
      if (message.type !== 'user_text' || !message.id.startsWith('optimistic-user-')) return true
      const matched = serverUserMessages.has(message.id)
      if (matched) pendingOptimisticUserMessageIds.value.delete(message.id)
      return !matched
    })
  }

  function upsertPlanApprovalMessage(plan: import('./plan').Plan) {
    const id = `plan-approval-${plan.id}`
    const existingIndex = uiMessages.value.findIndex(
      message => message.type === 'plan_approval' && message.plan.id === plan.id
    )
    const nextMessage: UIMessage = {
      id,
      type: 'plan_approval',
      plan,
      timestamp: new Date(plan.createdAt).getTime() || Date.now(),
    }

    if (existingIndex >= 0) {
      uiMessages.value.splice(existingIndex, 1, nextMessage)
    } else {
      uiMessages.value.push(nextMessage)
    }
  }

  function updatePlanApprovalMessage(
    planId: string,
    updater: (plan: import('./plan').Plan) => void
  ) {
    const message = uiMessages.value.find(
      message => message.type === 'plan_approval' && message.plan.id === planId
    )
    if (!message || message.type !== 'plan_approval') return
    updater(message.plan)
  }

  function handleStreamMessage(data: { content: string; delta: boolean }) {
    if (!currentSession.value) return

    if (data.delta) {
      const lastMessage = currentSession.value.messages[currentSession.value.messages.length - 1]
      if (lastMessage && lastMessage.role === 'assistant') {
        lastMessage.content += data.content
      }
    } else {
      const message = {
        id: `${Date.now()}-${Math.random()}`,
        role: 'assistant' as const,
        content: data.content,
        timestamp: Date.now(),
      }
      currentSession.value.messages.push(message)
    }

    syncUiMessagesFromSession(true)
  }

  function handleAgentEvent(event: AgentServerEvent) {
    // 点击停止后，本轮中已经在 postMessage 队列里的迟到事件无权重新激活 UI。
    // 下一次明确发送消息时才开启新的事件生命周期。
    if (stopRequested) return

    switch (event.type) {
      case 'user_input': {
        flushStreamingRafs()
        finalizeCurrentThinkingSegment()
        finalizeCurrentAssistantSegment()
        const optimisticId = `optimistic-${event.message.id}`
        const optimistic = uiMessages.value.find(message => message.id === optimisticId)
        uiMessages.value = uiMessages.value.filter(message => message.id !== optimisticId)
        toolUseIndexCache.clear()
        pendingOptimisticUserMessageIds.value.delete(optimisticId)
        if (!uiMessages.value.some(message => message.id === event.message.id)) {
          uiMessages.value.push({
            ...optimistic, id: event.message.id, type: 'user_text',
            content: event.message.content, timestamp: event.message.timestamp,
            attachments: event.message.attachments, inlineSegments: event.message.inlineSegments,
            steering: event.message.steering,
          })
        }
        if (currentSession.value &&
          !currentSession.value.messages.some(message => message.id === event.message.id)) {
          currentSession.value.messages.push(event.message)
        }
        restorePendingRequestState()
        break
      }
      case 'content_start':
        if (event.blockType === 'text') {
          flushStreamingRafs()
          finalizeCurrentAssistantSegment()
        } else {
          activeToolUseId.value = event.toolUseId ?? null
          activeToolName.value = event.toolName ?? null
          streamingToolInput.value = ''
        }
        chatState.value = 'thinking'
        break

      case 'content_delta':
        if (typeof event.text === 'string') {
          if (event.itemId && event.itemId !== activeAssistantMessageId.value) {
            flushStreamingRafs()
            finalizeCurrentAssistantSegment()
            activeAssistantMessageId.value = event.itemId
            const existing = uiMessages.value.find(message => message.id === event.itemId)
            streamingText.value = existing?.type === 'assistant_text' ? existing.content : ''
          }
          // 正文到达即结束当前 thinking 段。先落地同一帧内尚未渲染的思考增量，
          // 保证稳定 blockId 对应的内容和展开状态都完整保留。
          if (activeThinkingMessageId.value) {
            if (thinkingBlockRaf) {
              window.cancelAnimationFrame(thinkingBlockRaf)
              thinkingBlockRaf = 0
              if (pendingThinkingDelta) {
                upsertThinkingBlock(pendingThinkingDelta)
                pendingThinkingDelta = ''
              }
            }
            finalizeCurrentThinkingSegment()
          }
          streamingText.value += event.text
          // 性能优化：rAF 合并，每帧最多 upsert 一次，避免每 token 都 findIndex + splice
          scheduleAssistantTextUpdate()
        }
        if (typeof event.toolInput === 'string') {
          streamingToolInput.value += event.toolInput
          // 工具输入增量同样高频，rAF 合并
          scheduleToolUseUpdate()
        }
        break

      case 'content_discard': {
        flushStreamingRafs()
        const index = uiMessages.value.findIndex(
          message =>
            message.type === 'assistant_text' &&
            message.id === (event.itemId || activeAssistantMessageId.value || 'streaming-assistant')
        )
        if (index !== -1) uiMessages.value.splice(index, 1)
        streamingText.value = ''
        streamingAssistantIndex = -1
        activeAssistantMessageId.value = null
        break
      }

      case 'stream_retry': {
        const { id, timestamp, message } = event
        if (!id || timestamp === undefined || uiMessages.value.some(item => item.id === id)) break
        flushStreamingRafs()
        finalizeCurrentThinkingSegment()
        finalizeCurrentAssistantSegment('commentary', 'interrupted')
        uiMessages.value.push({ id, type: 'stream_retry', message, timestamp })
        chatState.value = 'thinking'
        break
      }

      case 'tool_use_complete':
        // 关键事件可能在下一帧前到达，先落地最后一批增量，避免文字被清空或错序。
        flushStreamingRafs()
        // 工具调用完成时，finalize 当前 thinking 段与文字段，
        // 使后续文字另起新块排在工具之后，实现文字与工具交错
        finalizeCurrentThinkingSegment()
        finalizeCurrentAssistantSegment()
        upsertToolUse({
          toolName: event.toolName,
          toolUseId: event.toolUseId,
          input: event.input,
          parentToolUseId: event.parentToolUseId,
        })
        activeToolUseId.value = event.toolUseId
        activeToolName.value = event.toolName
        chatState.value = 'thinking'
        break

      case 'tool_result':
        applyBashToolResult(event)
        if (!isBashToolUse(event.toolUseId)) {
          upsertToolResult(event)
        }
        if (isTaskToolUse(event.toolUseId)) {
          vscode.postMessage({
            type: 'task.list.refresh',
            data: null,
          })
        }
        break

      case 'tool_file_changes':
        updateToolUseMessage(event.toolUseId, message => ({
          ...message,
          workspaceFileChanges: event.changes,
        }))
        break

      case 'bash_output':
        // 性能优化：bash 输出增量高频，合并到每帧处理一次
        scheduleBashOutput(event.toolUseId, event.stream, event.text, event.taskId)
        break

      case 'bash_status':
        updateBashStatus(event.toolUseId, event.status, event.exitCode, event.taskId)
        break

      case 'permission_request':
        if (ignorePermissionRequests) {
          vscode.postMessage({
            type: 'permission_response',
            data: {
              requestId: event.requestId,
              sessionId: currentSession.value?.id,
              approved: false,
              reason: '用户已停止生成',
            },
          })
          break
        }
        const localPermissionResponse = pendingPermissionResponses.get(event.requestId)
        if (event.responseState && event.responseState !== 'pending') {
          clearPermissionResponseRetry(event.requestId)
        }
        const permissionMessage: UIMessage = {
          id: event.requestId,
          type: 'permission_request',
          requestId: event.requestId,
          toolName: event.toolName,
          toolUseId: event.toolUseId,
          input: event.input,
          description: event.description,
          deferred: event.deferred,
          requestedAt: event.requestedAt,
          timestamp: event.requestedAt || Date.now(),
          responseState:
            (!event.responseState || event.responseState === 'pending') && localPermissionResponse
              ? localPermissionResponse.response.approved ? 'approved' : 'denied'
              : event.responseState || 'pending',
        }
        const permissionIndex = uiMessages.value.findIndex(
          message => message.type === 'permission_request' && message.requestId === event.requestId
        )
        if (permissionIndex === -1) uiMessages.value.push(permissionMessage)
        else uiMessages.value.splice(permissionIndex, 1, permissionMessage)
        restorePendingRequestState()
        break

      case 'permission_response': {
        clearPermissionResponseRetry(event.requestId)
        const cancelled =
          !event.approved && (event.reason?.includes('停止') || event.reason?.includes('失效'))
        const expired =
          !event.approved && (event.reason?.includes('timed out') || event.reason?.includes('超时'))
        updatePermissionResponseState(
          event.requestId,
          event.approved ? 'approved' : expired ? 'expired' : cancelled ? 'cancelled' : 'denied'
        )
        if (!ignorePermissionRequests) chatState.value = 'thinking'
        restorePendingRequestState()
        break
      }

      case 'interaction_request':
        if (!event.responseState || event.responseState === 'pending') {
          chatState.value = 'waiting_interaction'
        }
        const interactionMessage: UIMessage = {
          id: event.requestId,
          type: 'interaction_request',
          requestId: event.requestId,
          toolName: event.toolName,
          toolUseId: event.toolUseId,
          input: event.input,
          description: event.description,
          deferred: event.deferred,
          requestedAt: event.requestedAt,
          timestamp: event.requestedAt || Date.now(),
          responseState: event.responseState || 'pending',
        }
        const interactionIndex = uiMessages.value.findIndex(
          message => message.type === 'interaction_request' && message.requestId === event.requestId
        )
        if (interactionIndex === -1) uiMessages.value.push(interactionMessage)
        else uiMessages.value.splice(interactionIndex, 1, interactionMessage)
        break

      case 'thinking':
        chatState.value = 'thinking'
        if (
          event.blockId &&
          activeThinkingMessageId.value &&
          event.blockId !== activeThinkingMessageId.value
        ) {
          flushStreamingRafs()
          finalizeCurrentThinkingSegment()
        }
        // 会话隔离：使用独立的思考记录 ID 避免并发会话互相覆盖
        const sessionId = currentSession.value?.id
        if (sessionId) {
          const messageId = event.blockId || 'streaming-thinking'
          thinkingMessageIdBySession.set(sessionId, messageId)
          activeThinkingMessageId.value = messageId // 同步更新全局引用（仅供当前会话使用）
        }
        // 性能优化：thinking 增量高频，rAF 合并，每帧最多 upsert 一次
        scheduleThinkingBlockUpdate(event.text)
        break

      case 'image_generation':
        upsertImageGeneration(event)
        chatState.value = 'thinking'
        break

      case 'system_notification':
        if (event.subtype === 'task_notification') {
          applyTaskNotification(event.data)
        } else if (event.subtype === 'compact_started' || event.subtype === 'compact_complete') {
          flushStreamingRafs()
          finalizeCurrentThinkingSegment()
          finalizeCurrentAssistantSegment()
          const block = (event.data as Record<string, unknown>)?.compaction as
            | Extract<UIMessage, { type: 'context_compaction' }>
            | undefined
          if (!block || block.type !== 'context_compaction') break
          const index = uiMessages.value.findIndex(message => message.id === block.id)
          if (index === -1) uiMessages.value.push({ ...block })
          else uiMessages.value.splice(index, 1, { ...block })
        }
        break

      case 'message_complete':
        flushStreamingRafs()
        finalizeCurrentThinkingSegment()
        finalizeCurrentAssistantSegment(
          event.completed === true ? 'final' : 'commentary',
          event.completed === true ? 'complete' : 'interrupted'
        )
        chatState.value = pendingOptimisticUserMessageIds.value.size ? 'thinking' : 'idle'
        isStreaming.value = false
        streamingText.value = ''
        streamingToolInput.value = ''
        activeToolUseId.value = null
        activeToolName.value = null
        expirePendingMessages()
        // 清理当前会话的思考记录 ID
        const sessionIdComplete = currentSession.value?.id
        if (sessionIdComplete) {
          thinkingMessageIdBySession.delete(sessionIdComplete)
        }
        activeThinkingMessageId.value = null
        tokenUsage.value = (event.usage || null) as TokenUsage | null
        finalizePendingCompactions()
        break

      case 'context_usage':
        tokenUsage.value = event.usage as TokenUsage
        break

      case 'status':
        if (event.state === 'idle' || event.state === 'stopped') {
          flushStreamingRafs()
          finalizeCurrentThinkingSegment()
          finalizeCurrentAssistantSegment('commentary', 'interrupted')
          expirePendingMessages()
        }
        chatState.value = event.state === 'running'
          ? 'thinking'
          : event.state as typeof chatState.value
        if (event.state !== 'idle' && event.state !== 'stopped') restorePendingRequestState()
        if (event.state === 'idle' || event.state === 'stopped') finalizePendingCompactions()
        break
    }
  }

  function finalizePendingCompactions() {
    for (const message of uiMessages.value) {
      if (message.type === 'context_compaction' && message.status === 'compacting') {
        message.status = 'failed'
        message.message = '上下文压缩已中断'
      }
    }
  }

  function expirePendingMessages() {
    clearAllPermissionResponseRetries()
    for (const message of uiMessages.value) {
      if (
        (message.type === 'permission_request' || message.type === 'interaction_request') &&
        message.responseState === 'pending'
      ) message.responseState = 'cancelled'
      if (message.type === 'tool_use' && message.isPending) {
        message.isPending = false
        message.executionStatus = 'cancelled'
        if (message.bash?.status === 'running') message.bash.status = 'cancelled'
      }
    }
  }

  function upsertAssistantText() {
    const messageId = activeAssistantMessageId.value || 'streaming-assistant'
    // 如果缓存的索引已失效（消息被 finalize 改名或数组被重建），重新查找
    const len = uiMessages.value.length
    let idx = streamingAssistantIndex
    if (
      idx < 0 ||
      idx >= len ||
      uiMessages.value[idx]?.type !== 'assistant_text' ||
      uiMessages.value[idx]?.id !== messageId
    ) {
      // 回退到 O(n) 查找，但只查一次，后续命中缓存
      idx = uiMessages.value.findIndex(
        message => message.type === 'assistant_text' && message.id === messageId
      )
    }
    streamingAssistantIndex = idx

    if (idx === -1) {
      uiMessages.value.push({
        id: messageId,
        type: 'assistant_text',
        content: streamingText.value,
        timestamp: Date.now(),
        phase: 'commentary',
        status: 'streaming',
      })
      streamingAssistantIndex = uiMessages.value.length - 1
      return
    }

    const existing = uiMessages.value[idx]
    if (existing.type === 'assistant_text') {
      existing.content = streamingText.value
    }
  }

  function upsertThinkingBlock(text: string) {
    const messageId = activeThinkingMessageId.value || 'streaming-thinking'
    const len = uiMessages.value.length
    let idx = streamingThinkingIndex
    if (
      idx < 0 ||
      idx >= len ||
      uiMessages.value[idx]?.type !== 'thinking' ||
      (uiMessages.value[idx] as any)?.id !== messageId
    ) {
      idx = uiMessages.value.findIndex(
        message => message.type === 'thinking' && message.id === messageId
      )
    }
    streamingThinkingIndex = idx

    const existing = idx === -1 ? null : uiMessages.value[idx]
    if (idx === -1) {
      uiMessages.value.push({
        id: messageId,
        type: 'thinking',
        content: text,
        timestamp: Date.now(),
      })
      streamingThinkingIndex = uiMessages.value.length - 1
      return
    }

    if (existing?.type === 'thinking') {
      existing.content += text
    }
  }

  function finalizeCurrentThinkingSegment() {
    const activeId = activeThinkingMessageId.value
    const active = uiMessages.value.find(
      message => message.type === 'thinking' && message.id === activeId
    )
    if (active?.type === 'thinking') active.endedAt ||= Date.now()
    const sessionId = currentSession.value?.id
    if (sessionId) thinkingMessageIdBySession.delete(sessionId)
    activeThinkingMessageId.value = null
    streamingThinkingIndex = -1
    if (!activeId || activeId !== 'streaming-thinking') return

    // 兼容未携带 blockId 的旧协议：迁移临时 ID 及其交互状态。
    const existingIndex = uiMessages.value.findIndex(
      message => message.type === 'thinking' && message.id === 'streaming-thinking'
    )
    if (existingIndex === -1) {
      return
    }

    const existing = uiMessages.value[existingIndex]
    if (existing.type !== 'thinking' || !existing.content.trim()) {
      return
    }

    const finalizedId = `thinking-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
    moveExpandedState(`thinking:${activeId}`, `thinking:${finalizedId}`)
    uiMessages.value.splice(existingIndex, 1, {
      ...existing,
      id: finalizedId,
    })
  }

  function finalizeCurrentAssistantSegment(
    phase: 'commentary' | 'final' = 'commentary',
    status: 'complete' | 'interrupted' = 'complete'
  ) {
    const messageId = activeAssistantMessageId.value || 'streaming-assistant'
    const existingIndex = uiMessages.value.findIndex(
      message => message.type === 'assistant_text' && message.id === messageId
    )
    activeAssistantMessageId.value = null
    // 重置流式文本缓冲，使工具之后的新文字从空开始，另起新块排在工具下方
    streamingText.value = ''
    streamingAssistantIndex = -1
    if (existingIndex === -1) return

    const existing = uiMessages.value[existingIndex]
    if (existing.type !== 'assistant_text' || !existing.content) {
      // 空的流式块直接移除，避免残留空气泡
      if (existingIndex !== -1) uiMessages.value.splice(existingIndex, 1)
      return
    }

    // 给当前文字段分配永久 ID，下次文字将创建新块
    uiMessages.value.splice(existingIndex, 1, {
      ...existing,
      id: messageId === 'streaming-assistant'
        ? `assistant-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
        : messageId,
      phase,
      status,
      endedAt: Date.now(),
    })
  }

  function upsertImageGeneration(event: Extract<AgentServerEvent, { type: 'image_generation' }>) {
    const id = `imggen:${event.imageId}`
    const existingIndex = uiMessages.value.findIndex(
      message => message.type === 'image_generation' && message.imageId === event.imageId
    )
    const existing = existingIndex === -1 ? null : uiMessages.value[existingIndex]
    const existingImage = existing?.type === 'image_generation' ? existing.image : undefined

    const payload = {
      id,
      type: 'image_generation' as const,
      imageId: event.imageId,
      timestamp: existing?.timestamp ?? Date.now(),
      isPending: event.phase === 'start',
      prompt: event.prompt ?? (existing?.type === 'image_generation' ? existing.prompt : undefined),
      image: event.phase === 'complete' ? event.image : existingImage,
    }

    if (existingIndex === -1) {
      uiMessages.value.push(payload)
      return
    }

    uiMessages.value.splice(existingIndex, 1, payload)
  }

  function upsertToolUse(input?: {
    toolName: string
    toolUseId: string
    input: unknown
    parentToolUseId?: string
  }) {
    if (!activeToolUseId.value && !input?.toolUseId) return

    const toolUseId = input?.toolUseId || activeToolUseId.value || ''
    const toolName = input?.toolName || activeToolName.value || ''
    const partialInput = streamingToolInput.value || undefined

    // 使用缓存索引，避免每次 O(n) findIndex
    const len = uiMessages.value.length
    let existingIndex = toolUseIndexCache.get(toolUseId) ?? -1
    if (
      existingIndex < 0 ||
      existingIndex >= len ||
      uiMessages.value[existingIndex]?.type !== 'tool_use' ||
      (uiMessages.value[existingIndex] as any)?.toolUseId !== toolUseId
    ) {
      existingIndex = uiMessages.value.findIndex(
        message => message.type === 'tool_use' && message.toolUseId === toolUseId
      )
    }
    const existingItem =
      existingIndex === -1 || uiMessages.value[existingIndex].type !== 'tool_use'
        ? null
        : (uiMessages.value[existingIndex] as Extract<UIMessage, { type: 'tool_use' }>)
    const nextItem = {
      id: toolUseId,
      type: 'tool_use' as const,
      toolName,
      toolUseId,
      input: input?.input ?? partialInput ?? null,
      timestamp: Date.now(),
      isPending: existingItem?.isPending ?? true,
      partialInput,
      parentToolUseId: input?.parentToolUseId,
      bash: existingItem?.bash,
      workspaceFileChanges: existingItem?.workspaceFileChanges,
      notification: existingItem?.notification,
    }

    if (existingIndex === -1) {
      uiMessages.value.push(nextItem)
      toolUseIndexCache.set(toolUseId, uiMessages.value.length - 1)
      return
    }

    Object.assign(uiMessages.value[existingIndex], nextItem)
    toolUseIndexCache.set(toolUseId, existingIndex)
  }

  function upsertToolResult(event: Extract<AgentServerEvent, { type: 'tool_result' }>) {
    const toolUseIndex = uiMessages.value.findIndex(
      (message): message is Extract<UIMessage, { type: 'tool_use' }> =>
        message.type === 'tool_use' && message.toolUseId === event.toolUseId
    )
    if (toolUseIndex !== -1 && uiMessages.value[toolUseIndex].type === 'tool_use') {
      uiMessages.value.splice(toolUseIndex, 1, {
        ...uiMessages.value[toolUseIndex],
        isPending: false,
        executionStatus: event.isError ? 'failed' : 'completed',
      })
      toolUseIndexCache.set(event.toolUseId, toolUseIndex)
    }

    const payload = {
      id: `${event.toolUseId}:result`,
      type: 'tool_result' as const,
      toolUseId: event.toolUseId,
      content: event.content,
      isError: event.isError,
      outcome: event.outcome,
      screenshots: event.screenshots,
      timestamp: Date.now(),
      parentToolUseId: event.parentToolUseId,
    }

    const existingIndex = uiMessages.value.findIndex(
      message => message.type === 'tool_result' && message.toolUseId === event.toolUseId
    )
    if (existingIndex === -1) {
      uiMessages.value.push(payload)
      return
    }

    uiMessages.value.splice(existingIndex, 1, payload)
  }

  function applyTaskNotification(data: unknown) {
    if (!data || typeof data !== 'object' || !('toolUseId' in data)) return
    const notification = data as Extract<UIMessage, { type: 'tool_use' }>['notification']
    if (!notification) return

    agentTaskNotifications.value[notification.toolUseId] = notification
    agentStore.applyNotification(notification, currentSession.value?.id)
    if (currentSession.value) {
      currentSession.value.agentTaskNotifications = {
        ...(currentSession.value.agentTaskNotifications || {}),
        [notification.toolUseId]: notification,
      }
    }

    const index = uiMessages.value.findIndex(
      (message): message is Extract<UIMessage, { type: 'tool_use' }> =>
        message.type === 'tool_use' && message.toolUseId === notification.toolUseId
    )
    if (index === -1 || uiMessages.value[index].type !== 'tool_use') return

    uiMessages.value.splice(index, 1, {
      ...uiMessages.value[index],
      isPending: false,
      notification,
    })
  }

  function updateToolUseMessage(
    toolUseId: string,
    updater: (
      message: Extract<UIMessage, { type: 'tool_use' }>
    ) => Extract<UIMessage, { type: 'tool_use' }>
  ) {
    const index = uiMessages.value.findIndex(
      message => message.type === 'tool_use' && message.toolUseId === toolUseId
    )
    if (index === -1 || uiMessages.value[index].type !== 'tool_use') return
    Object.assign(uiMessages.value[index], updater(uiMessages.value[index]))
  }

  function appendBashOutput(
    toolUseId: string,
    stream: 'stdout' | 'stderr',
    text: string,
    taskId?: string
  ) {
    updateToolUseMessage(toolUseId, message => {
      const bash = message.bash || { stdout: '', stderr: '' }
      return {
        ...message,
        bash: {
          ...bash,
          taskId: taskId || bash.taskId,
          status: bash.status || 'running',
          stdout: stream === 'stdout' ? `${bash.stdout}${text}` : bash.stdout,
          stderr: stream === 'stderr' ? `${bash.stderr}${text}` : bash.stderr,
        },
      }
    })
  }

  function updateBashStatus(
    toolUseId: string,
    status: NonNullable<NonNullable<Extract<UIMessage, { type: 'tool_use' }>['bash']>['status']>,
    exitCode?: number | null,
    taskId?: string
  ) {
    updateToolUseMessage(toolUseId, message => {
      const bash = message.bash || { stdout: '', stderr: '' }
      return {
        ...message,
        isPending: status === 'running',
        bash: {
          ...bash,
          status,
          exitCode,
          taskId: taskId || bash.taskId,
        },
      }
    })
  }

  function applyBashToolResult(event: Extract<AgentServerEvent, { type: 'tool_result' }>) {
    const toolUse = uiMessages.value.find(
      (message): message is Extract<UIMessage, { type: 'tool_use' }> =>
        message.type === 'tool_use' && message.toolUseId === event.toolUseId
    )
    if (!toolUse || toolUse.toolName !== 'bash') return

    mergeBashToolResult(uiMessages.value, event.toolUseId, event.content, event.isError)
  }

  function mergeBashToolResult(
    messages: UIMessage[],
    toolUseId: string,
    content: unknown,
    isError = false
  ) {
    const index = messages.findIndex(
      (message): message is Extract<UIMessage, { type: 'tool_use' }> =>
        message.type === 'tool_use' &&
        message.toolUseId === toolUseId &&
        message.toolName === 'bash'
    )
    if (index === -1 || messages[index].type !== 'tool_use') return

    const parsed = parseToolResultContent(content)
    const metadata = parsed?.metadata
    const bash = messages[index].bash || { stdout: '', stderr: '' }
    const status = metadata?.cancelled
      ? 'cancelled'
      : metadata?.timedOut
        ? 'timeout'
        : isError || parsed?.success === false
          ? 'error'
          : 'completed'

    messages.splice(index, 1, {
      ...messages[index],
      isPending: false,
      bash: {
        ...bash,
        stdout:
          typeof metadata?.stdout === 'string' && !bash.stdout ? metadata.stdout : bash.stdout,
        stderr:
          typeof metadata?.stderr === 'string' && !bash.stderr ? metadata.stderr : bash.stderr,
        exitCode:
          typeof metadata?.exitCode === 'number' || metadata?.exitCode === null
            ? metadata.exitCode
            : bash.exitCode,
        taskId: typeof metadata?.taskId === 'string' ? metadata.taskId : bash.taskId,
        status,
      },
    })
  }

  function parseToolResultContent(
    content: unknown
  ): { success?: boolean; metadata?: Record<string, any> } | null {
    if (typeof content !== 'string') return null
    try {
      const parsed = JSON.parse(content)
      return typeof parsed === 'object' && parsed !== null ? parsed : null
    } catch {
      return null
    }
  }

  function isBashToolUse(toolUseId: string) {
    const toolUse = uiMessages.value.find(
      (item): item is Extract<(typeof uiMessages.value)[number], { type: 'tool_use' }> =>
        item.type === 'tool_use' && item.toolUseId === toolUseId
    )
    return !!toolUse && toolUse.toolName === 'bash'
  }

  function isTaskToolUse(toolUseId: string) {
    const taskLikeMessage = uiMessages.value.find(
      (item): item is Extract<(typeof uiMessages.value)[number], { type: 'tool_use' }> =>
        item.type === 'tool_use' && item.toolUseId === toolUseId
    )
    return !!taskLikeMessage && taskLikeMessage.toolName.startsWith('task_')
  }

  function updatePermissionResponseState(
    requestId: string,
    responseState: 'pending' | 'approved' | 'denied' | 'cancelled' | 'expired'
  ) {
    const index = uiMessages.value.findIndex(
      message => message.type === 'permission_request' && message.requestId === requestId
    )
    if (index === -1 || uiMessages.value[index].type !== 'permission_request') return

    uiMessages.value.splice(index, 1, {
      ...uiMessages.value[index],
      responseState,
    })
  }

  function updateInteractionResponseState(
    requestId: string,
    responseState: 'answered' | 'cancelled',
    responseAnswers?: unknown
  ) {
    const index = uiMessages.value.findIndex(
      message => message.type === 'interaction_request' && message.requestId === requestId
    )
    if (index === -1 || uiMessages.value[index].type !== 'interaction_request') return

    uiMessages.value.splice(index, 1, {
      ...uiMessages.value[index],
      responseState,
      responseAnswers,
    })
  }

  function sendMessage(
    content: string,
    files: (string | AttachmentContext)[] = [],
    skills: MessageSkill[] = [],
    displayAttachments?: AttachmentContext[],
    inlineSegments: InlineMessageSegment[] = []
  ) {
    ignorePermissionRequests = false
    stopRequested = false
    sendError.value = ''
    // 检查是否为内置命令（不需要 AI 处理的命令）
    const trimmed = content.trim()
    const isBuiltinCommand = /^\/(clear|clean|new|compact|help|memory|remember)(\s|$)/i.test(
      trimmed
    )

    const messageSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
    const optimisticId = `optimistic-user-${messageSuffix}`
    const clientMessageId = `user-${messageSuffix}`
    const optimisticMessage: UIMessage = {
      id: optimisticId,
      type: 'user_text',
      content,
      timestamp: Date.now(),
      attachments:
        displayAttachments ||
        files.filter((file): file is AttachmentContext => typeof file !== 'string'),
      skills,
      inlineSegments,
    }

    pendingOptimisticUserMessageIds.value.add(optimisticId)
    uiMessages.value.push(optimisticMessage)

    // 只有非内置命令才设置为 thinking 状态
    if (!isBuiltinCommand && !['waiting_permission', 'waiting_interaction'].includes(chatState.value)) {
      chatState.value = 'thinking'
    }

    vscode.postMessage({
      type: 'chat.send',
      data: { sessionId: currentSession.value?.id, messageId: clientMessageId, content, files, inlineSegments },
    })
  }

  function stopGeneration() {
    ignorePermissionRequests = true
    stopRequested = true
    clearAllPermissionResponseRetries()
    vscode.postMessage({
      type: 'chat.stop',
      data: { sessionId: currentSession.value?.id },
    })
    // flush 所有待处理的流式 rAF，确保停止前最终状态落地
    flushStreamingRafs()
    // 停止时把流式的 thinking/assistant 段定型改名，避免残留的固定 id 旧块
    // 在下一轮被 upsert 命中，导致新回答追加到旧位置产生顺序错乱
    finalizeCurrentThinkingSegment()
    finalizeCurrentAssistantSegment('commentary', 'interrupted')
    finalizePendingCompactions()
    uiMessages.value = uiMessages.value.filter(message => !pendingOptimisticUserMessageIds.value.has(message.id))
    pendingOptimisticUserMessageIds.value.clear()
    toolUseIndexCache.clear()
    expirePendingMessages()
    // 清理当前会话的思考记录 ID
    const sessionIdStop = currentSession.value?.id
    if (sessionIdStop) {
      thinkingMessageIdBySession.delete(sessionIdStop)
    }
    chatState.value = 'idle'
    streamingText.value = ''
    streamingToolInput.value = ''
    activeToolUseId.value = null
    activeToolName.value = null
    activeThinkingMessageId.value = null
  }

  function openSession(sessionId: string) {
    vscode.postMessage({
      type: 'session.load',
      data: { sessionId },
    })
  }

  function fetchSessions() {
    vscode.postMessage({
      type: 'session.list.request',
      data: null,
    })
  }

  function cancelBash(toolUseId: string, taskId?: string) {
    vscode.postMessage({
      type: 'bash.cancel',
      data: { toolUseId, taskId },
    })
  }

  function isToolCallExpanded(toolUseId: string, defaultValue = false) {
    return isExpandedState(`tool:${toolUseId}:card`, defaultValue)
  }

  function setToolCallExpanded(toolUseId: string, expanded: boolean) {
    setExpandedState(`tool:${toolUseId}:card`, expanded)
  }

  function isExpandedState(stateId: string, defaultValue = false) {
    const value = expandedStateById.value[stateId]
    return value === undefined ? defaultValue : value
  }

  function setExpandedState(stateId: string, expanded: boolean) {
    expandedStateById.value[stateId] = expanded
  }

  function moveExpandedState(fromStateId: string, toStateId: string) {
    const value = expandedStateById.value[fromStateId]
    if (value === undefined || fromStateId === toStateId) return
    expandedStateById.value[toStateId] = value
    delete expandedStateById.value[fromStateId]
  }

  function sendPermissionResponse(response: {
    requestId: string
    approved: boolean
    reason?: string
    updatedInput?: unknown
    rule?: 'once' | 'always'
  }) {
    const sessionResponse = {
      ...response,
      sessionId: currentSession.value?.id,
    }
    clearPermissionResponseRetry(response.requestId)
    pendingPermissionResponses.set(response.requestId, {
      response: sessionResponse,
      retryIndex: 0,
    })
    updatePermissionResponseState(response.requestId, response.approved ? 'approved' : 'denied')
    chatState.value = 'thinking'
    restorePendingRequestState()
    postPermissionResponse(sessionResponse)
    schedulePermissionResponseRetry(response.requestId)
  }

  function postPermissionResponse(response: {
    requestId: string
    sessionId?: string
    approved: boolean
    reason?: string
    updatedInput?: unknown
    rule?: 'once' | 'always'
  }) {
    const plainResponse = toPlainJsonSafe(response)
    vscode.postMessage({
      type: 'permission_response',
      data: plainResponse,
    })
  }

  function schedulePermissionResponseRetry(requestId: string) {
    const pending = pendingPermissionResponses.get(requestId)
    if (!pending) return

    const retryDelays = [750, 1500, 3000]
    if (pending.retryIndex >= retryDelays.length) {
      pendingPermissionResponses.delete(requestId)
      // 旧会话的重试不能重新激活当前会话的授权卡。
      if (pending.response.sessionId === currentSession.value?.id && !stopRequested) {
        updatePermissionResponseState(requestId, 'pending')
        restorePendingRequestState()
      }
      return
    }

    const delay = retryDelays[pending.retryIndex]
    const timer = window.setTimeout(() => {
      permissionResponseTimers.delete(requestId)
      const current = pendingPermissionResponses.get(requestId)
      if (!current) return
      current.retryIndex += 1
      postPermissionResponse(current.response)
      schedulePermissionResponseRetry(requestId)
    }, delay)
    permissionResponseTimers.set(requestId, timer)
  }

  function clearPermissionResponseRetry(requestId: string) {
    const timer = permissionResponseTimers.get(requestId)
    if (timer !== undefined) window.clearTimeout(timer)
    permissionResponseTimers.delete(requestId)
    pendingPermissionResponses.delete(requestId)
  }

  function clearAllPermissionResponseRetries() {
    for (const timer of permissionResponseTimers.values()) window.clearTimeout(timer)
    permissionResponseTimers.clear()
    pendingPermissionResponses.clear()
  }

  function sendInteractionResponse(response: {
    requestId: string
    answered: boolean
    answers?: unknown
    reason?: string
  }) {
    updateInteractionResponseState(
      response.requestId,
      response.answered ? 'answered' : 'cancelled',
      response.answered ? response.answers : undefined
    )
    vscode.postMessage({
      type: 'interaction_response',
      data: toPlainJsonSafe({ ...response, sessionId: currentSession.value?.id }),
    })
    chatState.value = response.answered ? 'thinking' : 'idle'
  }

  return {
    currentSession,
    verificationImage,
    requestVerificationImage,
    sessions,
    isStreaming,
    currentModel,
    messages,
    uiMessages,
    agentTaskNotifications,
    expandedStateById,
    openAgentResultToolUseId,
    activeThinkingMessageId,
    activeAssistantMessageId,
    chatState,
    streamingText,
    streamingToolInput,
    activeToolUseId,
    activeToolName,
    pendingPermission,
    pendingPermissions,
    tokenUsage,
    sendError,
    initialize,
    createNewSession,
    sendMessage,
    stopGeneration,
    openSession,
    fetchSessions,
    cancelBash,
    isToolCallExpanded,
    setToolCallExpanded,
    isExpandedState,
    setExpandedState,
    sendPermissionResponse,
    sendInteractionResponse,
    upsertPlanApprovalMessage,
    updatePlanApprovalMessage,
    isTaskToolUse,
  }
})
