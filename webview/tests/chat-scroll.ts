import { createApp, h, nextTick } from 'vue'
import { createPinia } from 'pinia'
import MessageList from '../src/components/chat/MessageList.vue'
import { useChatStore } from '../src/stores/chat'
import type { UIMessage } from '../src/types'
import '../src/styles/globals.scss'

const posted: unknown[] = []
window.acquireVsCodeApi = () => ({
  postMessage: message => posted.push(message), getState: () => undefined, setState: () => undefined,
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
    for (let index = 1; index <= 6; index++) {
      const toolUseId = `edit-${index}`
      transcript.push(
        { id: toolUseId, type: 'tool_use', toolUseId, toolName: 'edit_file', input: {}, timestamp: index },
        { id: `${toolUseId}:result`, type: 'tool_result', toolUseId, isError: false, timestamp: index,
          content: { success: true, metadata: { absolutePath: `D:\\Other Project\\file-${index}.ts`,
            lineChanges: { added: 3, removed: 1, line: index } } } },
      )
    }
    transcript.push({ id: 'files-final', type: 'assistant_text', content: '已完成本轮修改。',
      phase: 'commentary', status: 'streaming', timestamp: 8 })
    send('session.restored', { session: { id, transcript, messages: [], isRunning: true } })
    send('chat.status', { state: 'running' })
  },
  completeFileSummary() {
    send('agent.event', { sessionId: 'file-summary', type: 'message_complete', completed: true })
  },
}
load()
