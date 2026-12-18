import { createHash } from 'node:crypto'
import * as path from 'node:path'
import type { Message, ToolCall } from '../../../types'
import type { ToolExecutionResult } from '../../tools/execution/ToolExecutor'
import { observeShellCommand } from './readOnlyShell'

const WINDOW_TURNS = 6
const AUDIT_TURNS = 12
const AUDIT_MIN_TOTAL_TURNS = 24
const MAX_REMINDERS = 3
const REMINDER_INTERVAL = 3
const MAX_EVIDENCE = 4096
const MAX_RESULT_CHARS = 64 * 1024
const MAX_LINES = 512
const MAX_CALLS = 32
const EXACT_THRESHOLDS = [3, 5, 8]
const BOOKKEEPING = new Set(['task_create', 'task_update', 'task_list', 'task_get'])
const WAITING = new Set(['wait_agent', 'job_output', 'ask_user_question', 'exit_plan_mode'])
const WRITES = new Set([
  'edit_file', 'write_file', 'delete_file', 'move_file', 'copy_file', 'notebook_edit',
])
const READS = new Set(['read_file', 'grep', 'glob', 'find', 'list_directory', 'lsp', 'read_tool_result'])

type Result = Pick<ToolExecutionResult, 'toolCallId' | 'toolName' | 'content' | 'isError'>
interface Evidence {
  kind: 'read' | 'verification' | 'mutation' | 'unknown' | 'ignored' | 'waiting'
  units?: string[]
  source?: string
  sourceKey?: string
  rangeUnit?: string
  signature?: string
}
interface TurnEvidence {
  newEvidence: number
  repeatedEvidence: number
  reads: number
  revisits: number
  freshCoverage: boolean
  sources: string[]
}
export interface ProgressSnapshot {
  toolTurns: number
  investigationTurns: number
  newEvidence: number
  repeatedEvidence: number
  verificationResults: number
  mutationBoundaries: number
  unknownCalls: number
  skippedObservations: number
  reminders: number
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => [key, stableValue(item)]))
}

/** 有界、无 IO 的旁路观察器。判断结果不参与去重、权限、续跑或终止。 */
export class ProgressObserver {
  private seen = new Set<string>()
  // 只用于“曾读取过”的客观核对，不据此声称未知调用前后的文件版本相同。
  private historicalEvidence = new Set<string>()
  private sources = new Set<string>()
  private validations = new Set<string>()
  private turns: TurnEvidence[] = []
  private audit: TurnEvidence[] = []
  private exactKey = ''
  private exactCount = 0
  private lastReminderTurn = -REMINDER_INTERVAL
  private disabled = false
  private checkpointUsed = false
  private stats: ProgressSnapshot = this.emptySnapshot()

  constructor(private cwd: string) {}

  private emptySnapshot(): ProgressSnapshot {
    return {
      toolTurns: 0, investigationTurns: 0, newEvidence: 0, repeatedEvidence: 0,
      verificationResults: 0, mutationBoundaries: 0, unknownCalls: 0,
      skippedObservations: 0, reminders: 0,
    }
  }

  /** 用户新指令重新开始计数；摘要边界只 resetEvidence，保留提醒总预算。 */
  reset(): void {
    this.resetEvidence()
    this.stats = this.emptySnapshot()
    this.lastReminderTurn = -REMINDER_INTERVAL
    this.disabled = false
    this.checkpointUsed = false
  }

  resetEvidence(): void {
    this.seen.clear()
    this.historicalEvidence.clear()
    this.sources.clear()
    this.validations.clear()
    this.turns = []
    this.audit = []
    this.exactKey = ''
    this.exactCount = 0
  }

  getSnapshot(): ProgressSnapshot {
    return { ...this.stats }
  }

  observe(
    calls: ToolCall[], results: Result[], remindersEnabled = true, readOnly = false
  ): Message | undefined {
    if (this.disabled) return undefined
    try {
      return this.observeTurn(calls, results, remindersEnabled, readOnly)
    } catch {
      // 统计失败只关闭本次请求的观察，不能影响已经完成的工具或后续主循环。
      this.stats.skippedObservations++
      this.disabled = true
      this.resetEvidence()
      return undefined
    }
  }

  private observeTurn(
    calls: ToolCall[], results: Result[], enabled: boolean, readOnly: boolean
  ): Message | undefined {
    this.stats.toolTurns++
    if (calls.length > MAX_CALLS) {
      this.stats.skippedObservations++
      this.resetEvidence()
      return undefined
    }
    const byId = new Map(results.map(result => [result.toolCallId, result]))
    const turn: TurnEvidence = {
      newEvidence: 0, repeatedEvidence: 0, reads: 0, revisits: 0,
      freshCoverage: false, sources: [],
    }
    let uncertain = false
    let exactRepeat: { tool: string; count: number } | undefined
    for (const call of calls) {
      const result = byId.get(call.id)
      if (!result) {
        this.seen.clear()
        this.validations.clear()
        this.turns = []
        uncertain = true
        continue
      }
      const input = call.input ?? call.args ?? {}
      if (BOOKKEEPING.has(call.name)) continue
      if (WAITING.has(call.name) || input.run_in_background) {
        this.resetEvidence()
        exactRepeat = undefined
        uncertain = true
        continue
      }
      const signatureInput = { ...input }
      if (call.name === 'bash') delete signatureInput.description
      const serialized = JSON.stringify(stableValue(signatureInput))
      if (serialized.length > MAX_RESULT_CHARS) {
        this.seen.clear()
        this.validations.clear()
        this.turns = []
        uncertain = true
        continue
      }
      const key = digest(`${call.name}:${serialized}`)
      this.exactCount = key === this.exactKey ? this.exactCount + 1 : 1
      this.exactKey = key
      if (EXACT_THRESHOLDS.includes(this.exactCount)) {
        exactRepeat = { tool: call.name, count: this.exactCount }
      }

      const evidence = this.extract(call, result)
      if (evidence.kind === 'ignored') continue
      if (evidence.kind === 'mutation') {
        this.stats.mutationBoundaries++
        this.resetEvidence()
        exactRepeat = undefined
        uncertain = true
      } else if (evidence.kind === 'unknown' || evidence.kind === 'waiting') {
        this.stats.unknownCalls++
        // 未知脚本可能修改文件，旧证据不能被当作仍然有效。
        this.seen.clear()
        this.validations.clear()
        this.turns = []
        uncertain = true
      } else if (evidence.kind === 'verification') {
        if (!this.validations.has(evidence.signature!)) {
          this.remember(this.validations, evidence.signature!)
          this.stats.verificationResults++
        }
        // 验证脚本也可能生成文件；不把它当成只读调查。
        this.seen.clear()
        this.turns = []
        uncertain = true
      } else {
        const previousNewEvidence = turn.newEvidence
        const knownSource = this.sources.has(evidence.sourceKey!)
        const newRange = evidence.rangeUnit && !this.historicalEvidence.has(evidence.rangeUnit)
        const priorContent = evidence.units!.some(unit =>
          unit !== evidence.rangeUnit && this.historicalEvidence.has(unit))
        turn.freshCoverage ||= !knownSource || Boolean(newRange)
        turn.reads++
        if (knownSource && !newRange && priorContent) turn.revisits++
        this.remember(this.sources, evidence.sourceKey!)
        if (evidence.source && !turn.sources.includes(evidence.source)) {
          turn.sources.push(evidence.source)
        }
        for (const unit of evidence.units!) {
          this.remember(this.historicalEvidence, unit)
          if (this.seen.has(unit)) turn.repeatedEvidence++
          else {
            turn.newEvidence++
            this.remember(this.seen, unit)
          }
        }
        if (turn.newEvidence > previousNewEvidence) {
          // 相同命令返回新内容也可能是正常轮询，不能只凭参数重复提醒。
          this.exactCount = 1
          exactRepeat = undefined
        }
      }
    }
    this.stats.newEvidence += turn.newEvidence
    this.stats.repeatedEvidence += turn.repeatedEvidence
    if (turn.reads) this.stats.investigationTurns++
    // 同一批调用若在深入新文件/新范围，不能被其中的常规复查掩盖。
    if (turn.freshCoverage) turn.revisits = 0
    this.audit.push(turn)
    if (this.audit.length > AUDIT_TURNS) this.audit.shift()
    if (uncertain || turn.newEvidence) this.turns = []
    else if (turn.reads) {
      this.turns.push(turn)
      if (this.turns.length > WINDOW_TURNS) this.turns.shift()
    }
    const repeatedInvestigation = this.turns.length === WINDOW_TURNS &&
      this.turns.every(item => item.repeatedEvidence > 0)
    const auditReads = this.audit.filter(item => item.reads > 0).length
    const auditRevisits = this.audit.filter(item => item.revisits > 0).length
    // 路径回访并不等于没有进展，只给中性的调查核对提醒，不宣称证据充分。
    const investigationCheckpoint = !this.checkpointUsed &&
      this.stats.toolTurns >= AUDIT_MIN_TOTAL_TURNS && this.audit.length === AUDIT_TURNS &&
      auditReads >= 8 && auditRevisits >= 2
    if (!enabled || this.stats.reminders >= MAX_REMINDERS ||
      this.stats.toolTurns - this.lastReminderTurn < REMINDER_INTERVAL ||
      (!exactRepeat && !repeatedInvestigation && !investigationCheckpoint)) return undefined

    this.stats.reminders++
    this.lastReminderTurn = this.stats.toolTurns
    if (!exactRepeat && !repeatedInvestigation) this.checkpointUsed = true
    const reason = exactRepeat
      ? `工具 ${JSON.stringify(exactRepeat.tool)} 连续 ${exactRepeat.count} 次使用相同执行参数。`
      : repeatedInvestigation
        ? `最近 ${WINDOW_TURNS} 个调查工具轮次重复取得已有内容，观察器未识别出新证据。`
        : `最近 ${AUDIT_TURNS} 个工具轮次中识别到 ${auditReads} 轮调查，` +
          `其中 ${auditRevisits} 轮再次读取已涉及的对象并返回部分已有内容。` +
          '结果仍可能包含有用的新信息，请核对继续调查是否对应一个具体的证据缺口。'
    const relevantTurns = investigationCheckpoint ? this.audit : this.turns
    const sources = [...new Set(relevantTurns.flatMap(item => item.sources))].slice(0, 3)
    const instruction = readOnly
      ? '保持当前只读或计划模式约束，整理已有结论或计划；如有关键缺口，用下一次调查直接验证它。'
      : '请对照当前用户要求收敛下一步。若任务要求实施且已有充分证据与权限，执行最小修改并验证；' +
        '若仍缺关键事实，请明确指出缺口，并用下一次调查直接验证它；研究或评审任务则形成有证据的结论。'
    const content = '[内部进展提醒：仅供参考，不代表任务完成或必须停止]\n' + reason +
      (sources.length ? `\n涉及的读取对象：${JSON.stringify(sources)}` : '') +
      '\n' + instruction + '不要为了响应提醒而越过权限或省略必要调查。' +
      '无需向用户转述本提醒或重复已经说明的原因。'
    return {
      id: `progress-reminder-${this.stats.toolTurns}-${this.stats.reminders}`,
      role: 'user', internal: true, timestamp: Date.now(),
      content,
      runtimeContext: { key: 'progress-reminder', digest: digest(content) },
    }
  }

  private remember(set: Set<string>, key: string): void {
    if (set.size >= MAX_EVIDENCE) set.delete(set.values().next().value!)
    set.add(key)
  }

  private normalizeTarget(target: string): string {
    const windows = /^[a-z]:[\\/]/i.test(this.cwd)
    const normalized = windows ? path.win32.resolve(this.cwd, target) : path.resolve(this.cwd, target)
    return windows ? normalized.toLowerCase() : normalized
  }

  private extract(call: ToolCall, result: Result): Evidence {
    if (result.content.length > MAX_RESULT_CHARS ||
      /结果过长：.*以下仅展示头尾预览/.test(result.content) ||
      result.content.startsWith('[重复调用') || result.content.startsWith('[已拦截重复调用]')) {
      return { kind: 'unknown' }
    }
    let text = result.content
    let metadata: Record<string, any> = {}
    if (text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text)
        if (typeof parsed.content === 'string') text = parsed.content
        if (parsed.metadata && typeof parsed.metadata === 'object') metadata = parsed.metadata
      } catch { /* 普通正文无需 JSON 解析。 */ }
    }
    const input = call.input ?? call.args ?? {}
    if (/^\[(已读取图片|图片文件|二进制文件)/.test(text)) return { kind: 'unknown' }
    if (WRITES.has(call.name)) {
      if (result.isError) return { kind: 'unknown' }
      if (call.name === 'edit_file' && input.old_string === input.new_string) {
        return { kind: 'ignored' }
      }
      // 成功写工具只是潜在版本边界，不据此宣称文件内容确实变化。
      return { kind: 'mutation' }
    }
    let targets: string[]
    let numbered = false
    let range = ''
    if (call.name === 'bash') {
      const command = metadata.command ?? input.command
      if (typeof command !== 'string' || metadata.runInBackground) return { kind: 'unknown' }
      const shell = observeShellCommand(command)
      if (!shell) return { kind: 'unknown' }
      if (shell.kind === 'verification') {
        return {
          kind: 'verification', signature: digest(`${command}:${result.isError}:${text}`),
        }
      }
      if (result.isError) return { kind: 'unknown' }
      targets = shell.targets
      numbered = shell.numbered
      range = shell.range || ''
    } else if (READS.has(call.name)) {
      if (result.isError || metadata.image || metadata._webviewOnly) return { kind: 'unknown' }
      const target = metadata.absolutePath ?? input.path ?? input.file_path ?? input.archive_id
      if (typeof target !== 'string') return { kind: 'unknown' }
      targets = [target]
      if (call.name === 'read_file') {
        const offset = metadata.returnedOffset ?? input.offset ?? 0
        if (offset || metadata.truncated || input.limit !== undefined) {
          range = `bytes:${offset}:${metadata.returnedBytes ?? input.limit ?? ''}`
        }
      }
    } else return { kind: 'unknown' }

    const normalized = [...new Set(targets.map(target => this.normalizeTarget(target)))].sort()
    const scope = normalized.join('\0')
    const lines = text.replace(/\r\n/g, '\n').split('\n').filter(line => line.trim())
    if (lines.length > MAX_LINES || !scope) return { kind: 'unknown' }
    const units = [...new Set(lines.map(line => digest(`${scope}\n${numbered
      ? line.replace(/^\s*\d+(?:[:-]|\t)/, '') : line}`)))]
    if (!units.length) units.push(digest(`${scope}\n${text}`))
    const rangeUnit = range ? digest(`${scope}\n${range}`) : undefined
    if (rangeUnit) units.push(rangeUnit)
    return {
      kind: 'read', units, sourceKey: digest(scope), rangeUnit,
      source: normalized.map(target => target.slice(0, 160)).join(', ').slice(0, 200),
    }
  }
}
