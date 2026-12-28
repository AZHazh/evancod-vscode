import { createApp, h, nextTick } from 'vue'
import { createPinia } from 'pinia'
import MessageList from '../src/components/chat/MessageList.vue'
import { useChatStore } from '../src/stores/chat'
import type { UIMessage } from '../src/types'
import '../src/styles/globals.scss'

const posted: unknown[] = []
window.acquireVsCodeApi = () => ({
  postMessage: message => {
    posted.push(message)
    if (message.type === 'verification.image.request') {
      queueMicrotask(() => send('verification.image.response', { ...message.data,
        base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKuoAAAAASUVORK5CYII=',
      }))
    }
  },
  getState: () => undefined, setState: () => undefined,
})
const app = createApp({
  render: () => h('main', { class: 'scroll-test-shell', style: {
    display: 'flex', flexDirection: 'column', height: '100vh', overflow: 'hidden',
  } }, [h(MessageList)]),
})
app.use(createPinia())
const store = useChatStore()
store.initialize()
app.mount('#app')

function send(type: string, data: unknown) {
  window.dispatchEvent(new MessageEvent('message', { data: { type, data } }))
}

function load(id = 'scroll-test', count = 40) {
  const transcript: UIMessage[] = []
  for (let index = 0; index < count; index++) {
    transcript.push({ id: `${id}:user-${index}`, type: 'user_text',
      content: `历史问题 ${index}`, timestamp: index * 2 })
    transcript.push({ id: `${id}:answer-${index}`, type: 'assistant_text',
      content: `历史答复 ${index}。\n\n${'用于验证查看历史时位置保持稳定。'.repeat(12)}`,
      phase: 'final', status: 'complete', timestamp: index * 2 + 1 })
  }
  transcript.push({ id: `${id}:user-live`, type: 'user_text', content: '继续分析当前问题', timestamp: 1000 })
  transcript.push({ id: `${id}:live`, type: 'assistant_text', content: '当前回答。',
    phase: 'commentary', status: 'streaming', timestamp: 1001 })
  send('session.restored', { session: { id, transcript, messages: [], isRunning: true,
    createdAt: 1, updatedAt: 1 } })
  send('chat.status', { state: 'running' })
}

function append(text: string) {
  send('agent.event', { sessionId: store.currentSession?.id, type: 'content_delta',
    itemId: `${store.currentSession?.id}:live`, text })
}

;(window as any).scrollHarness = {
  load, append, nextTick, posted,
  addTool() {
    store.uiMessages.push({ id: 'scroll-tool', type: 'tool_use', toolUseId: 'scroll-tool',
      toolName: 'grep', input: { pattern: 'storeMap' }, isPending: true, timestamp: 1002 })
    store.setExpandedState('activity:scroll-tool', true)
  },
  finishTool() {
    send('agent.event', { sessionId: store.currentSession?.id, type: 'tool_result',
      toolUseId: 'scroll-tool', content: '搜索结果\n'.repeat(200), isError: false })
  },
  loadFileSummary() {
    const id = 'file-summary'
    const transcript: UIMessage[] = [
      { id: 'files-user', type: 'user_text', content: '修改文件', timestamp: 0 },
    ]
    for (let index = 1; index <= 4; index++) {
      const toolUseId = `edit-${index}`
      transcript.push(
        { id: toolUseId, type: 'tool_use', toolUseId, toolName: 'edit_file', input: {}, timestamp: index },
        { id: `${toolUseId}:result`, type: 'tool_result', toolUseId, isError: false, timestamp: index,
          content: { success: true, metadata: { absolutePath: `D:\\Other Project\\file-${index}.ts`,
            lineChanges: { added: 3, removed: 1, line: index } } } },
      )
    }
    transcript.push({ id: 'script', type: 'tool_use', toolUseId: 'script', toolName: 'bash',
      input: { command: 'node update.cjs' }, timestamp: 5 })
    transcript.push({ id: 'files-final', type: 'assistant_text', content: '已完成本轮修改。',
      phase: 'commentary', status: 'streaming', timestamp: 8 })
    send('session.restored', { session: { id, transcript, messages: [], isRunning: true } })
    send('chat.status', { state: 'running' })
    send('agent.event', { sessionId: id, type: 'tool_file_changes', toolUseId: 'script',
      changes: Array.from({ length: 14 }, (_, index) => ({
        path: 'D:\\Other Project\\file-' + (index + 5) + '.ts', kind: 'edited',
      })) })
  },
  completeFileSummary() {
    send('agent.event', { sessionId: 'file-summary', type: 'message_complete', completed: true })
  },
  loadVerification() {
    const toolUseId = 'verify-browser'
    const transcript: UIMessage[] = [
      { id: 'verify-user', type: 'user_text', content: '给我看页面截图', timestamp: 1 },
      { id: 'diagnose', type: 'tool_use', toolUseId: 'probe', toolName: 'browser_verify', input: {}, timestamp: 1 },
      { id: 'diagnose-result', type: 'tool_result', toolUseId: 'probe', content: '等待数据', isError: true, timestamp: 1,
        screenshots: [{ id: 'probe-image', label: '诊断', step: 1, mime: 'image/png', width: 1280, height: 800,
          presentation: 'diagnostic' }],
      },
      { id: toolUseId, type: 'tool_use', toolUseId, toolName: 'browser_verify', input: {}, timestamp: 2 },
      { id: `${toolUseId}:result`, type: 'tool_result', toolUseId, content: '已截图', isError: false, timestamp: 3,
        screenshots: ['列表', '弹窗', '导入'].map((label, index) => ({
          id: `image-${index}`, label, step: index + 1, mime: 'image/png', width: 1280, height: 800,
        })),
      },
      { id: 'verify-final', type: 'assistant_text', content: '已执行验证', phase: 'final', status: 'complete', timestamp: 4 },
    ]
    send('session.restored', { session: { id: 'verification-view', transcript, messages: [] } })
    send('chat.status', { state: 'idle' })
  },
}
load()
