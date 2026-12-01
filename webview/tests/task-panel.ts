import type { TaskItem } from '../src/stores/task'

window.acquireVsCodeApi = () => ({
  postMessage: () => {},
  getState: () => undefined,
  setState: () => undefined,
})

function send(type: string, data: unknown) {
  window.dispatchEvent(new MessageEvent('message', { data: { type, data } }))
}

function tasks(sessionId: string, count = 1): TaskItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `task-${index + 1}-${sessionId}`,
    sessionId,
    subject: `${sessionId} 的任务 ${index + 1}`,
    description: '',
    status: 'pending',
    blocks: [],
    blockedBy: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }))
}

function setTasks(sessionId: string, count: number) {
  send('task.list', { sessionId, tasks: tasks(sessionId, count) })
}

function load(sessionId: string, count = 1, messageCount = 0) {
  send('session.restored', { session: {
    id: sessionId, name: sessionId, messages: [],
    transcript: Array.from({ length: messageCount }, (_, index) => ({
      id: `${sessionId}:message-${index}`,
      type: index % 2 ? 'assistant_text' : 'user_text',
      content: index % 2
        ? `正在处理当前会话的任务 ${index}。${'这段内容用于验证任务入口不遮挡对话正文。'.repeat(8)}`
        : `请继续处理第 ${index + 1} 步`,
      phase: 'final', status: 'complete', timestamp: index + 1,
    })),
    createdAt: 1, updatedAt: 1, isRunning: false,
  } })
  setTasks(sessionId, count)
}

// 通过生产入口和宿主消息验证，避免在测试中重写面板的显示条件。
void import('../src/main').then(() => {
  ;(window as any).taskPanelHarness = { load, setTasks, send }
  send('runtime.state', { permissionMode: 'bypassPermissions', currentModel: 'test-model' })
  load('first')
})
