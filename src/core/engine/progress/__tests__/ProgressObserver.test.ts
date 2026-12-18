import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ProgressObserver } from '../ProgressObserver'
import { observeShellCommand } from '../readOnlyShell'
import { selectRetainedMessages } from '../../../../services/compact/budgetCompaction'
import { prepareSessionForPersistence } from '../../../../services/persistence/sessionSerialization'
import type { Session, ToolCall } from '../../../../types'

const code = 'const state = 1\nexport { state }'
let sequence = 0

function toolTurn(
  observer: ProgressObserver,
  name: string,
  input: Record<string, unknown>,
  content = code,
  options: { enabled?: boolean; readOnly?: boolean; isError?: boolean } = {}
) {
  const call: ToolCall = { id: `call-${++sequence}`, name, input }
  return observer.observe([call], [{
    toolCallId: call.id, toolName: name, content, isError: options.isError ?? false,
  }], options.enabled ?? true, options.readOnly)
}

describe('read-only shell observations', () => {
  it('recognizes bounded reads, pipelines and one-shot verification commands', () => {
    for (const command of [
      'cat src/a.ts', 'head -20 src/a.ts', 'tail -n 10 src/a.ts',
      'sed -n 10,30p src/a.ts', 'grep -n "state\\|value" src/a.ts | head -40',
      'rg -n state src/a.ts', 'cat src/a.ts && wc -l src/a.ts',
    ]) {
      assert.equal(observeShellCommand(command)?.kind, 'read', command)
    }
    assert.deepEqual(observeShellCommand('grep -n state src/a.ts | head -40')?.targets,
      ['src/a.ts'])
    assert.equal(observeShellCommand('npm run test')?.kind, 'verification')
    assert.equal(observeShellCommand('npm test')?.kind, 'verification')
  })

  it('leaves scripts, expansion, redirects, unknown flags and background polling unclassified', () => {
    for (const command of [
      'node inspect.js', 'python inspect.py', 'sed -i s/a/b/ src/a.ts',
      'rg --pre transform state src/a.ts', 'find . -delete',
      'cat src/a.ts > copy.ts', 'cat src/a.ts 2>/dev/null',
      'cat $(get-file)', 'cat "$TARGET"', 'cat `get-file`',
      'cat src/a.ts && node mutate.js', 'cat src/a.ts || cat src/b.ts',
      'cat src/a.ts &', 'npm run test -- --watch',
      'cat src/a.ts |', 'cat "unterminated',
    ]) {
      assert.equal(observeShellCommand(command), undefined, command)
    }
  })
})

describe('progress observations and bounded reminders', () => {
  it('keeps new files, new ranges and changing results progressing', () => {
    const observer = new ProgressObserver('/workspace')
    for (let i = 0; i < 20; i++) {
      assert.equal(toolTurn(observer, 'read_file', { path: `src/${i}.ts` }), undefined)
      assert.equal(toolTurn(observer, 'read_file', { path: 'large.ts', offset: i * 100, limit: 100 }),
        undefined)
      assert.equal(toolTurn(observer, 'bash', { command: 'cat live.ts' }, `state = ${i}`), undefined)
    }
    assert.equal(observer.getSnapshot().reminders, 0)
  })

  it('recognizes exact bash repeats despite changed display descriptions', () => {
    const observer = new ProgressObserver('/workspace')
    let reminder
    for (let i = 0; i < 3; i++) {
      reminder = toolTurn(observer, 'bash', {
        command: 'cat src/a.ts', description: `another description ${i}`,
      }, JSON.stringify({ success: true, content: code, metadata: { description: `label ${i}` } }))
      if (i < 2) assert.equal(reminder, undefined)
    }
    assert.equal(reminder?.internal, true)
    assert.equal(reminder?.runtimeContext?.key, 'progress-reminder')
    assert.match(reminder!.content, /连续 3 次/)
    assert.match(reminder!.content, /若仍缺关键事实/)
  })

  it('recognizes repeated evidence across different commands and structured reads', () => {
    const observer = new ProgressObserver('/workspace')
    const reminders = []
    for (let i = 0; i < 4; i++) {
      const observations = [
        toolTurn(observer, 'read_file', { path: 'src/a.ts' }, JSON.stringify({
          content: code, metadata: { absolutePath: '/workspace/src/a.ts' },
        })),
        toolTurn(observer, 'bash', { command: 'grep -n state src/a.ts' },
          '1:const state = 1\n2:export { state }'),
        toolTurn(observer, 'bash', { command: 'sed -n 1,2p src/a.ts' }),
        toolTurn(observer, 'bash', { command: 'cat src/a.ts | head -20' }),
      ]
      reminders.push(...observations.filter(Boolean))
    }
    assert.ok(reminders.some(message => /调查工具轮次/.test(message!.content)))
    assert.ok(reminders.every(message => !/连续 \d+ 次使用相同执行参数/.test(message!.content)))
    assert.ok(observer.getSnapshot().repeatedEvidence > observer.getSnapshot().newEvidence)
  })

  it('uses a neutral checkpoint when revisiting sources still yields some new information', () => {
    const observer = new ProgressObserver('/workspace')
    let reminder
    for (let i = 0; i < 24; i++) {
      reminder = toolTurn(observer, 'bash', { command: 'grep -n state src/a.ts' },
        `1:const state = 1\n2:const observation${i} = state`)
    }
    assert.ok(reminder)
    assert.match(reminder.content, /结果仍可能包含有用的新信息/)
    assert.doesNotMatch(reminder.content, /未识别出新证据/)
    for (let i = 24; i < 70; i++) {
      assert.equal(toolTurn(observer, 'bash', { command: 'grep -n state src/a.ts' },
        `1:const state = 1\n2:const observation${i} = state`), undefined)
    }
    assert.equal(observer.getSnapshot().reminders, 1)
  })

  it('does not treat routine rereads alongside new files as stalled investigation', () => {
    const observer = new ProgressObserver('/workspace')
    for (let i = 0; i < 25; i++) {
      const calls = [
        { id: `new-${i}`, name: 'read_file', input: { path: `src/${i}.ts` } },
        { id: `shared-${i}`, name: 'read_file', input: { path: 'src/shared.ts' } },
      ]
      assert.equal(observer.observe(calls, calls.map(call => ({
        toolCallId: call.id, toolName: call.name, content: code, isError: false,
      }))), undefined)
    }
    assert.equal(observer.getSnapshot().reminders, 0)
  })

  it('allows the same command to monitor changing content without repeated-call reminders', () => {
    const observer = new ProgressObserver('/workspace')
    for (let i = 0; i < 25; i++) {
      assert.equal(toolTurn(observer, 'bash', { command: 'cat status.txt' }, `status ${i}`),
        undefined)
    }
    assert.equal(observer.getSnapshot().reminders, 0)
  })

  it('treats successful writes as version boundaries and does not claim no-op edits as changes', () => {
    const observer = new ProgressObserver('/workspace')
    toolTurn(observer, 'bash', { command: 'cat src/a.ts' })
    toolTurn(observer, 'bash', { command: 'head -20 src/a.ts' })
    toolTurn(observer, 'edit_file', { file_path: 'src/a.ts', old_string: 'a', new_string: 'a' })
    assert.equal(observer.getSnapshot().mutationBoundaries, 0)
    toolTurn(observer, 'edit_file', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' })
    assert.equal(observer.getSnapshot().mutationBoundaries, 1)
    const before = observer.getSnapshot().newEvidence
    assert.equal(toolTurn(observer, 'bash', { command: 'cat src/a.ts' }), undefined)
    assert.ok(observer.getSnapshot().newEvidence > before)
  })

  it('keeps unknown and missing results from supporting a stagnation conclusion', () => {
    const observer = new ProgressObserver('/workspace')
    for (let i = 0; i < 12; i++) {
      assert.equal(toolTurn(observer, 'bash', { command: 'cat src/a.ts' }), undefined)
      assert.equal(toolTurn(observer, 'bash', { command: `node inspect-${i}.js` }), undefined)
    }
    assert.equal(observer.getSnapshot().reminders, 0)
    assert.equal(observer.getSnapshot().unknownCalls, 12)
    const missing: ToolCall = { id: 'missing', name: 'bash', input: { command: 'node mutate.js' } }
    assert.equal(observer.observe([missing], []), undefined)
  })

  it('distinguishes verification results and permits investigation after verification scripts', () => {
    const observer = new ProgressObserver('/workspace')
    const options = { isError: true }
    toolTurn(observer, 'bash', { command: 'npm test' }, 'failure A', options)
    toolTurn(observer, 'bash', { command: 'npm test' }, 'failure A', options)
    toolTurn(observer, 'bash', { command: 'npm test' }, 'failure B', options)
    assert.equal(observer.getSnapshot().verificationResults, 2)
    const before = observer.getSnapshot().newEvidence
    assert.equal(toolTurn(observer, 'read_file', { path: 'src/a.ts' }), undefined)
    assert.ok(observer.getSnapshot().newEvidence > before)
  })

  it('excludes legitimate waits and background work from repeat reminders', () => {
    const observer = new ProgressObserver('/workspace')
    for (let i = 0; i < 15; i++) {
      assert.equal(toolTurn(observer, 'wait_agent', { id: 'worker' }), undefined)
      assert.equal(toolTurn(observer, 'job_output', { taskId: 'job' }), undefined)
      assert.equal(toolTurn(observer, 'bash', {
        command: 'npm run test', run_in_background: true,
      }), undefined)
    }
    assert.equal(observer.getSnapshot().reminders, 0)
  })

  it('does not let task status updates hide an exact repeat chain', () => {
    const observer = new ProgressObserver('/workspace')
    toolTurn(observer, 'bash', { command: 'cat src/a.ts' })
    toolTurn(observer, 'task_update', { id: 'one', status: 'in_progress' })
    toolTurn(observer, 'bash', { command: 'cat src/a.ts' })
    toolTurn(observer, 'task_update', { id: 'one', status: 'in_progress' })
    assert.ok(toolTurn(observer, 'bash', { command: 'cat src/a.ts' }))
  })

  it('records without reminding when disabled and caps messages across evidence resets', () => {
    const observer = new ProgressObserver('/workspace')
    for (let i = 0; i < 20; i++) {
      assert.equal(toolTurn(observer, 'bash', { command: 'cat src/a.ts' }, code,
        { enabled: false }), undefined)
    }
    assert.ok(observer.getSnapshot().repeatedEvidence > 0)
    assert.equal(observer.getSnapshot().reminders, 0)
    for (let i = 0; i < 8; i++) {
      observer.resetEvidence()
      for (let j = 0; j < 10; j++) toolTurn(observer, 'bash', { command: 'cat src/a.ts' })
    }
    assert.equal(observer.getSnapshot().reminders, 3)
    observer.reset()
    for (let i = 0; i < 3; i++) toolTurn(observer, 'bash', { command: 'cat src/a.ts' })
    assert.equal(observer.getSnapshot().reminders, 1)
  })

  it('keeps read-only reminders within the current permission mode', () => {
    const observer = new ProgressObserver('/workspace')
    let reminder
    for (let i = 0; i < 3; i++) {
      reminder = toolTurn(observer, 'bash', { command: 'cat src/a.ts' }, code, { readOnly: true })
    }
    assert.match(reminder!.content, /保持当前只读或计划模式约束/)
    assert.doesNotMatch(reminder!.content, /执行最小修改/)
  })

  it('fails open for malformed observations and overly large results', () => {
    const observer = new ProgressObserver('/workspace')
    assert.equal(toolTurn(observer, 'bash', { command: 'cat large.ts' }, 'x'.repeat(100_000)),
      undefined)
    const broken = { id: 'bad', name: 'bash', get input(): never { throw new Error('bad data') } }
    assert.doesNotThrow(() => observer.observe([broken], [{
      toolCallId: 'bad', toolName: 'bash', content: code, isError: false,
    }]))
    assert.equal(observer.getSnapshot().skippedObservations, 1)
    assert.equal(toolTurn(observer, 'bash', { command: 'cat src/a.ts' }), undefined)
  })

  it('persists hidden reminders without promoting them into retained user requirements', () => {
    const observer = new ProgressObserver('/workspace')
    let reminder
    for (let i = 0; i < 3; i++) reminder = toolTurn(observer, 'bash', { command: 'cat src/a.ts' })
    const user = { id: 'user', role: 'user' as const, content: 'Explain the code', timestamp: 0 }
    const session = { id: 'one', messages: [user, reminder!], workDir: '/workspace',
      createdAt: 0, updatedAt: 0, name: 'test' } as Session
    const restored = JSON.parse(JSON.stringify(prepareSessionForPersistence(session))) as Session
    assert.equal(restored.messages[1].internal, true)
    assert.equal(restored.messages[1].runtimeContext?.key, 'progress-reminder')
    const retained = selectRetainedMessages(restored.messages, 10_000, 10_000)
    assert.deepEqual(retained.messages, [user])
    assert.deepEqual(retained.protectedUserMessageIds, ['user'])
  })
})
