import { createHash, randomUUID } from 'node:crypto'
import type { Message } from '../../types'

export function runtimeSnapshot(message: Message): Message {
  return { ...message, runtimeContext: {
    key: message.id,
    digest: createHash('sha256').update(message.content).digest('hex'),
  } }
}

/** 快照进入规范历史，旧内容保持不变；摘要提交后则从新的基线开始。 */
export function appendRuntimeContext(history: Message[], snapshots: Message[]): Message[] {
  const messages = history.filter(message => message.runtimeContext ||
    !(message.id === 'runtime-context' || /^compact-task-(state|recovery)-/.test(message.id)))
  for (const snapshot of snapshots) {
    const current = snapshot.runtimeContext ? snapshot : runtimeSnapshot(snapshot)
    const previous = [...messages].reverse().find(message =>
      message.runtimeContext?.key === current.runtimeContext!.key)
    if (previous?.runtimeContext?.digest === current.runtimeContext!.digest) continue
    messages.push({ ...current, id: `runtime-state-${randomUUID()}` })
  }
  return messages
}
