<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, shallowReactive, watch } from 'vue'
import { ArrowDown } from 'lucide-vue-next'
import type { UIMessage } from '@/types'
import { useChatStore } from '@/stores/chat'
import { formatElapsed } from '@/utils/formatElapsed'
import MessageItem from './MessageItem.vue'
import ToolActivityGroup from './ToolActivityGroup.vue'
import TurnActivityGroup from './TurnActivityGroup.vue'
import ImageViewGroup from './ImageViewGroup.vue'
import { groupToolActivity, readFilePreviews, type ActivityItem } from '@/utils/activityGrouping'
import { base64ToDataUrl, fileName, type GalleryImage } from '@/utils/imageAttachments'
import {
  groupCompletedTurns,
  isFinalAnswer,
  type TurnActivityGroup as TurnGroup,
} from '@/utils/conversationGrouping'
import { collectFileChangesByAnswer } from '@/utils/fileChanges'

const chatStore = useChatStore()
const listRef = ref<HTMLElement>()
const contentRef = ref<HTMLElement>()
// 会话隔离：每个会话独立的思考开始时间，避免并发会话共用计时器
const thinkingStartedAtBySession = new Map<string, number>()
const now = ref(Date.now())
const isPinnedToBottom = ref(true)
const showBackToLatest = ref(false)
const timer = window.setInterval(() => {
  now.value = Date.now()
}, 1000)

const messages = computed(() => chatStore.uiMessages)

// 收集所有 agent 工具调用的 toolUseId，用于过滤其子工具调用（子工具在 AgentCard 内展示）
const agentToolUseIds = computed(() => {
  const ids = new Set<string>()
  chatStore.uiMessages.forEach(msg => {
    if (msg.type === 'tool_use' && msg.toolName === 'agent') {
      ids.add(msg.toolUseId)
    }
  })
  return ids
})

// 创建一个 Map 来关联 tool_result 到 tool_use
const toolResultMap = computed(() => {
  const map = new Map<
    string,
    Extract<UIMessage, { type: 'tool_result' }>
  >()
  messages.value.forEach(msg => {
    if (msg.type === 'tool_result') {
      map.set(msg.toolUseId, msg)
    }
  })
  return map
})

// 建立 toolUseId -> toolName 索引，避免 filter 时 O(n²) 嵌套查找
const toolUseMap = computed(() => {
  const map = new Map<string, string>()
  messages.value.forEach(msg => {
    if (msg.type === 'tool_use') {
      map.set(msg.toolUseId, msg.toolName)
    }
  })
  return map
})

const savedReadFilePreviews = computed(() => {
  const previews = new Map<string, GalleryImage[]>()
  for (const message of chatStore.currentSession?.messages || []) {
    if (message.role !== 'tool' || message.toolName !== 'read_file' || !message.toolCallId) continue
    const images = message.contentBlocks?.flatMap(block => block.type === 'image' && block.source?.data
      ? [{ src: base64ToDataUrl(block.source.data, block.source.media_type), name: '读取的图片' }]
      : [])
    if (images?.length) previews.set(message.toolCallId, images)
  }
  return previews
})

// 增强的消息列表，将 tool_result 数据注入到 tool_use 中。
// 复用消息与工具包装对象，流式更新只修改对应节点，保留展开状态与选区。
const enhancedToolCache = new Map<string, UIMessage>()
// 稳定数组也需要追踪同 ID 的对象替换，否则 streaming → final 会被后续投影缓存。
let enhancedItems: UIMessage[] = shallowReactive([])
let enhancedKeys = ''
const enhancedMessages = computed(() => {
  const nextItems: UIMessage[] = []
  messages.value.forEach(msg => {
    if (msg.type === 'permission_request') return
    // 过滤掉 agent 子工具调用（在 AgentCard 内展示，不在主消息流重复）
    if (
      (msg.type === 'tool_use' || msg.type === 'tool_result') &&
      msg.parentToolUseId &&
      agentToolUseIds.value.has(msg.parentToolUseId)
    ) {
      return
    }
    // 匹配到调用的结果统一注入对应详情卡，避免在工具组内重复显示。
    if (msg.type === 'tool_result') {
      const toolName = toolUseMap.value.get(msg.toolUseId)
      if (toolName) return
    }
    // 为工具项复用一个 reactive 包装对象。这样结果流式更新时既能刷新内容，
    // 又不会因为每次 map 都创建新对象而重建已有详情卡。
    if (msg.type === 'tool_use') {
      let cached = enhancedToolCache.get(msg.id)
      if (!cached || cached.type !== 'tool_use') {
        cached = reactive({ ...msg }) as UIMessage
        enhancedToolCache.set(msg.id, cached)
      }
      Object.assign(cached, msg)
      const result = toolResultMap.value.get(msg.toolUseId)
      if (cached.type === 'tool_use' && msg.toolName === 'read_file') {
        const previews = readFilePreviews(result?.content)
        const inputPath = (msg.input as { path?: unknown } | undefined)?.path
        const name = typeof inputPath === 'string' ? fileName(inputPath) : undefined
        cached.imagePreviews = previews.length ? previews : savedReadFilePreviews.value.get(msg.toolUseId)?.map(image => ({
          ...image, name: name || image.name,
        }))
      }
      if (result) {
        Object.assign(cached, msg, {
          result: result.content,
          resultError: result.isError,
          resultOutcome: result.outcome,
          screenshots: result.screenshots,
        })
        nextItems.push(cached)
        return
      }
      if ('result' in cached) delete (cached as any).result
      if ('resultError' in cached) delete (cached as any).resultError
      if ('resultOutcome' in cached) delete (cached as any).resultOutcome
      if (cached.type === 'tool_use') delete cached.screenshots
      nextItems.push(cached)
      return
    }
    nextItems.push(msg)
  })

  const nextKeys = nextItems.map(item => item.id).join('|')
  if (nextKeys === enhancedKeys && nextItems.length === enhancedItems.length) {
    nextItems.forEach((item, index) => {
      enhancedItems[index] = item
    })
    return enhancedItems
  }

  enhancedKeys = nextKeys
  enhancedItems = shallowReactive(nextItems)
  return enhancedItems
})
const activityCache = new Map<string, Extract<ActivityItem, { type: 'tool_activity_group' }>>()
const activityItems = computed(() => {
  const items = groupToolActivity(enhancedMessages.value)
  const ids = new Set<string>()
  const projected = items.map(item => {
    if (item.type !== 'tool_activity_group') return item
    ids.add(item.id)
    const cached = activityCache.get(item.id)
    if (cached) {
      cached.messages = item.messages
      cached.details = item.details
      return cached
    }
    const group = reactive(item)
    activityCache.set(item.id, group)
    return group
  })
  for (const id of activityCache.keys()) if (!ids.has(id)) activityCache.delete(id)
  return projected
})
const turnCache = new Map<string, TurnGroup>()
const conversationItems = computed(() => {
  const isRunning = chatStore.chatState !== 'idle' && chatStore.chatState !== 'stopped'
  const items = groupCompletedTurns(activityItems.value, isRunning)
  const ids = new Set<string>()
  const projected = items.map(item => {
    if (item.type !== 'turn_activity_group') return item
    ids.add(item.id)
    const cached = turnCache.get(item.id)
    if (cached) {
      Object.assign(cached, item)
      return cached
    }
    const group = reactive(item)
    turnCache.set(item.id, group)
    return group
  })
  for (const id of turnCache.keys()) if (!ids.has(id)) turnCache.delete(id)
  return projected
})
const fileChangesByAnswer = computed(() => {
  const finalAnswerIds = new Set(conversationItems.value.flatMap(item =>
    item.type !== 'turn_activity_group' && isFinalAnswer(item) ? [item.id] : []
  ))
  return collectFileChangesByAnswer(messages.value, finalAnswerIds)
})
const showThinkingIndicator = computed(() => {
  // 如果消息列表中已有活跃的 thinking 块，不显示底部指示器（避免重复）
  const hasActiveThinking = enhancedMessages.value.some(
    message => message.type === 'thinking' && message.id === chatStore.activeThinkingMessageId
  )
  if (hasActiveThinking) return false

  return (
    (chatStore.chatState !== 'idle' && chatStore.chatState !== 'stopped') ||
    enhancedMessages.value.some(
      message =>
        message.type === 'tool_use' && message.isPending && message.toolName !== 'image_gen'
    )
  )
})
const streamingVerb = computed(() => {
  if (chatStore.chatState === 'waiting_permission') return '等待授权'
  if (chatStore.chatState === 'waiting_interaction') return '等待回答'
  const active = [...messages.value].reverse().find(
    message => message.type === 'tool_use' && message.isPending
  )
  if (active?.type === 'tool_use') {
    const verbs: Record<string, string> = {
      read_file: '正在读取文件',
      grep: '正在搜索',
      glob: '正在查找文件',
      edit_file: '正在编辑文件',
      write_file: '正在写入文件',
      bash: '正在执行命令',
      agent: 'Agent 执行中',
      image_gen: '正在生成图片',
      browser_verify: '正在验证页面',
      visual_preview: '正在截取实际效果',
    }
    return verbs[active.toolName] || `正在执行 ${active.toolName}`
  }
  return '正在处理'
})
const thinkingElapsedSeconds = computed(() => {
  const sessionId = chatStore.currentSession?.id
  if (!sessionId) return 0
  const startedAt = thinkingStartedAtBySession.get(sessionId)
  if (!startedAt) return 0
  return Math.max(0, Math.floor((now.value - startedAt) / 1000))
})
const formattedThinkingElapsed = computed(() => formatElapsed(thinkingElapsedSeconds.value))
const thinkingTokenCount = computed(() => {
  const activeThinking = enhancedMessages.value.find(
    message => message.type === 'thinking' && message.id === chatStore.activeThinkingMessageId
  )
  return activeThinking?.type === 'thinking' ? estimateTokenCount(activeThinking.content) : 0
})

watch(
  () => chatStore.chatState,
  (state, previousState) => {
    if (state !== 'idle' && previousState === 'idle') {
      const sessionId = chatStore.currentSession?.id
      if (sessionId) {
        thinkingStartedAtBySession.set(sessionId, Date.now())
        now.value = Date.now()
      }
    }
  }
)

// 切换会话时主动跟随最新内容；普通流式更新无权重新开启跟随。
watch(
  () => chatStore.currentSession?.id,
  () => scrollToLatest(),
  { flush: 'post' }
)

let followRaf = 0
let lastScrollTop = 0
let resizeObserver: ResizeObserver | undefined

function handleScroll() {
  const element = listRef.value
  if (!element) return
  const movingUp = element.scrollTop < lastScrollTop - 1
  lastScrollTop = element.scrollTop
  if (movingUp) pauseFollowing()
  else if (element.scrollHeight - element.scrollTop - element.clientHeight <= 2) {
    isPinnedToBottom.value = true
    showBackToLatest.value = false
  }
}

function pauseFollowing() {
  isPinnedToBottom.value = false
  showBackToLatest.value = true
  if (followRaf) window.cancelAnimationFrame(followRaf)
  followRaf = 0
}

function handleWheel(event: WheelEvent) {
  if (event.deltaY < 0) pauseFollowing()
}

let lastTouchY = 0
function handleTouchStart(event: TouchEvent) {
  lastTouchY = event.touches[0]?.clientY ?? 0
}
function handleTouchMove(event: TouchEvent) {
  const y = event.touches[0]?.clientY ?? 0
  // 手指下移 = 内容上滚查看历史
  if (y > lastTouchY) pauseFollowing()
  lastTouchY = y
}

function handleKeydown(event: KeyboardEvent) {
  const target = event.target as HTMLElement
  if (target.closest('input, textarea, select, [contenteditable="true"]')) return
  if (
    ['ArrowUp', 'PageUp', 'Home'].includes(event.key) ||
    (event.key === ' ' && event.shiftKey)
  ) {
    pauseFollowing()
  }
}

function handlePointerDown(event: PointerEvent) {
  // 原生滚动条拖动也应立即取消已排队的自动滚动。
  if (event.target === listRef.value) pauseFollowing()
}

function followBottom() {
  const element = listRef.value
  if (!element || !isPinnedToBottom.value) return
  element.scrollTop = element.scrollHeight
  lastScrollTop = element.scrollTop
}

function scheduleFollowBottom() {
  if (!isPinnedToBottom.value || followRaf) return
  followRaf = window.requestAnimationFrame(() => {
    followRaf = 0
    followBottom()
  })
}

function scrollToLatest() {
  isPinnedToBottom.value = true
  showBackToLatest.value = false
  followBottom()
  scheduleFollowBottom()
}

function estimateTokenCount(value: string) {
  // 底部状态只需要近似值，按长度估算可避免每个增量扫描完整回答。
  return Math.max(0, Math.ceil(value.length / 3))
}

function bindScrollElement(el: HTMLElement) {
  el.addEventListener('scroll', handleScroll, { passive: true })
  el.addEventListener('wheel', handleWheel, { passive: true })
  el.addEventListener('touchstart', handleTouchStart, { passive: true })
  el.addEventListener('touchmove', handleTouchMove, { passive: true })
  el.addEventListener('keydown', handleKeydown)
  el.addEventListener('pointerdown', handlePointerDown, { passive: true })
}

function unbindScrollElement(el: HTMLElement) {
  el.removeEventListener('scroll', handleScroll)
  el.removeEventListener('wheel', handleWheel)
  el.removeEventListener('touchstart', handleTouchStart)
  el.removeEventListener('touchmove', handleTouchMove)
  el.removeEventListener('keydown', handleKeydown)
  el.removeEventListener('pointerdown', handlePointerDown)
}

// 观察真实内容与视口高度，在浏览器绘制前跟随 Markdown、工具详情和图片的异步增长。
// 消息使用原生文档流，避免动态高度估算及节点回收造成空白、闪烁和位置跳动。
watch(
  [listRef, contentRef],
  ([element, content], [previousElement]) => {
    if (previousElement) unbindScrollElement(previousElement)
    resizeObserver?.disconnect()
    if (!element || !content) return
    bindScrollElement(element)
    resizeObserver = new ResizeObserver(followBottom)
    resizeObserver.observe(element)
    resizeObserver.observe(content)
    followBottom()
  },
  { immediate: true, flush: 'post' }
)

watch(conversationItems, scheduleFollowBottom, { flush: 'post' })

onBeforeUnmount(() => {
  window.clearInterval(timer)
  if (followRaf) window.cancelAnimationFrame(followRaf)
  resizeObserver?.disconnect()
  const el = listRef.value
  if (el) unbindScrollElement(el)
})
</script>

<template>
  <!-- 让选中文本时焦点留在消息区，避免 VS Code 复制前恢复输入框焦点并清空选区。 -->
  <section class="chat-list" tabindex="0" aria-label="聊天消息">
    <div v-if="enhancedMessages.length === 0" class="empty-state">
      <div class="empty-icon">✦</div>
      <div class="empty-text">开始新对话</div>
      <div class="empty-hint">输入消息或使用 / 命令</div>
    </div>

    <div v-else ref="listRef" class="chat-scroller" tabindex="0">
      <div ref="contentRef" class="chat-scroller__content">
        <div
          v-for="item in conversationItems"
          :key="item.id"
          class="chat-list__row"
          :data-message-id="item.id"
        >
          <TurnActivityGroup v-if="item.type === 'turn_activity_group'" :group="item" />
          <ToolActivityGroup v-else-if="item.type === 'tool_activity_group'" :group="item" />
          <ImageViewGroup v-else-if="item.type === 'image_view_group'" :group="item" />
          <MessageItem v-else :message="item" :file-changes="fileChangesByAnswer.get(item.id)" />
        </div>
        <div v-if="showThinkingIndicator" class="chat-list__row">
          <div class="streaming-indicator">
            <span class="streaming-indicator__spark" aria-hidden="true">✦</span>
            <span class="streaming-indicator__verb">{{ streamingVerb }}</span>
            <span class="streaming-indicator__meta">{{ formattedThinkingElapsed }}</span>
            <span class="streaming-indicator__meta">↓ {{ thinkingTokenCount }} tokens</span>
          </div>
        </div>
      </div>
    </div>

    <button v-if="showBackToLatest" class="back-to-latest" @click="scrollToLatest()">
      <ArrowDown />
      回到最新
    </button>
  </section>
</template>

<style scoped lang="scss">
.chat-list {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  background: var(--chat-color-background);
  color: var(--chat-color-text-primary);
  font-family: var(--chat-font-body);
}

.chat-scroller {
  flex: 1;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  scrollbar-gutter: stable;
  scrollbar-color: var(--vscode-scrollbarSlider-background, rgba(128, 128, 128, 0.35)) transparent;
}

.chat-scroller__content {
  display: flow-root;
  min-height: 100%;
  padding: 24px 0 12px;
}

.chat-list__row {
  width: 100%;
  max-width: min(860px, 100%);
  margin: 0 auto;
  padding: 0 20px 16px;
}

.empty-state {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: var(--chat-color-text-tertiary);
  text-align: center;
}

.empty-icon {
  margin-bottom: 12px;
  color: var(--chat-color-brand);
  font-size: 28px;
  animation: chat-shimmer 1.5s ease-in-out infinite;
}

.empty-text {
  margin-bottom: 6px;
  color: var(--chat-color-text-primary);
  font-size: 16px;
  font-weight: 650;
}

.empty-hint {
  font-size: 13px;
}

.streaming-indicator {
  display: inline-flex;
  min-height: 28px;
  align-items: center;
  gap: 6px;
  margin: 6px 0 12px;
  padding: 0 10px;
  border: 1px solid color-mix(in srgb, var(--chat-color-border) 45%, transparent);
  border-radius: var(--chat-radius-full);
  background: color-mix(in srgb, var(--chat-color-surface-container-low) 82%, transparent);
  color: var(--chat-color-text-tertiary);
  font-size: 10px;
  line-height: 1;
}

.streaming-indicator__spark {
  color: #c084fc;
  font-size: 12px;
  line-height: 1;
}

.streaming-indicator__verb {
  color: var(--chat-color-text-secondary);
  font-weight: 600;
}

.streaming-indicator__meta {
  color: var(--chat-color-text-tertiary);
  font-size: 11px;
  white-space: nowrap;
}

.back-to-latest {
  position: absolute;
  right: 18px;
  bottom: 18px;
  z-index: 20;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-surface-container) 92%, transparent);
  color: var(--color-text-primary);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.25);
  cursor: pointer;

  svg {
    width: 15px;
    height: 15px;
  }
}

@media (max-width: 640px) {
  .chat-list__row {
    padding-right: 12px;
    padding-left: 12px;
  }
}
</style>
