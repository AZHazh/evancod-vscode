import type { AgentServerEvent } from '../../../types/messages'
import type { ScreenshotRef, ToolCall, WorkspaceFileChange } from '../../../types'
import { Tool, classifyToolOutcome, type ToolDefinition, type ToolResult } from '../base/Tool'
import type { ToolOutcome } from '../../../types'
import { BashTool, type BashExecutionContext } from './BashTool'
import { performanceLog, performanceSnapshot } from '../../../utils/performanceLogger'
import { prepareToolResultForContext } from './toolResultContext'
import { browserInputForDisplay } from '../browser/BrowserInput'
import { trackWorkspaceFileChanges } from '../file/workspaceFileChanges'

const workspaceWritingTools = new Set([
  'copy_file', 'move_file', 'delete_file', 'image_gen', 'mcp', 'enter_plan_mode', 'exit_plan_mode',
])

export interface ToolPermissionResult {
  approved: boolean
  reason?: string
  updatedInput?: unknown
}

export interface ToolExecutorCallbacks {
  requestPermission: (toolName: string, toolUseId: string, input: unknown) => Promise<ToolPermissionResult>
  requestInteraction: (toolName: string, toolUseId: string, input: unknown) => Promise<ToolPermissionResult>
  emitEvent: (event: AgentServerEvent) => void
  notifyTaskListChange: (toolName: string) => void
}

export interface ToolExecutionResult {
  toolCallId: string
  toolName: string
  content: string
  isError: boolean
  outcome?: ToolOutcome
  screenshots?: ScreenshotRef[]
  /**
   * 结构化内容块（可选）。当工具结果含图片时，携带 Anthropic 风格的
   * tool_result blocks（text + image），供 QueryEngine 存入 tool 消息，
   * 使模型能以 vision 方式"看见"图片，而非回灌 base64 文本。
   */
  contentBlocks?: unknown[]
}

export class ToolExecutor {
  private activeToolUseIds = new Set<string>()
  private cancellationWaiters = new Map<string, () => void>()
  private executionSignals = new Map<string, AbortController>()

  constructor(
    private tools: Tool[],
    private bashTool: BashTool,
    private cwd: string,
    private callbacks: ToolExecutorCallbacks,
    private archiveDirectory?: string
  ) {}

  async runToolUse(toolCall: ToolCall): Promise<ToolExecutionResult> {
    const { id, name, input } = toolCall
    const startedAt = performance.now()
    performanceLog('tool.start', { toolName: name, toolUseId: id, inputBytes: JSON.stringify(input || {}).length })
    const tool = this.tools.find(candidate => candidate.name === name)

    if (!tool) {
      return this.emitErrorResult(id, name, `Tool "${name}" not found`)
    }

    const schemaError = this.validateInput(tool.getDefinition(), input)
    if (schemaError) {
      return this.emitErrorResult(id, name, schemaError)
    }

    const permission = name === 'ask_user_question'
      ? await this.callbacks.requestInteraction(name, id, input)
      : await this.callbacks.requestPermission(name, id, input)
    if (!permission.approved) {
      return this.emitErrorResult(id, name, permission.reason || 'Permission denied')
    }

    const executionInput = this.resolveExecutionInput(name, input, permission.updatedInput)

    const controller = new AbortController()
    this.executionSignals.set(id, controller)
    this.activeToolUseIds.add(id)
    this.callbacks.emitEvent({
      type: 'content_start',
      blockType: 'tool_use',
      toolName: name,
      toolUseId: id,
    })
    this.callbacks.emitEvent({
      type: 'tool_use_complete',
      toolName: name,
      toolUseId: id,
      input: name === 'browser_verify' ? browserInputForDisplay(executionInput) : executionInput,
    })

    try {
      const execution = this.executeTool(tool, name, id, executionInput, controller.signal)
      const cancelled = new Promise<ToolResult>(resolve => {
        this.cancellationWaiters.set(id, () =>
          resolve({ success: false, content: '工具执行已取消', error: '工具执行已取消' })
        )
      })
      const toolResult = name === 'browser_verify' ? await execution : await Promise.race([execution, cancelled])
      const outcome: ToolOutcome = toolResult.success
        ? 'success'
        : toolResult.outcome || classifyToolOutcome(name, toolResult.error || toolResult.content, toolResult.metadata)
      toolResult.outcome = outcome
      // 发送给前端的内容保留完整 metadata（含仅供 Webview 的预览数据，如图片 base64）
      const webviewContent = this.formatToolResultContent(toolResult, { forWebview: true })
      // 回灌给 LLM 的内容剔除 _webviewOnly 与 image（大体积 base64），避免灌入模型上下文
      const rawLlmContent = this.formatToolResultContent(toolResult, { forWebview: false })
      let prepared
      try {
        prepared = await prepareToolResultForContext(
          this.cwd, id, name, rawLlmContent, this.archiveDirectory
        )
      } catch (error) {
        const content = `工具已经执行，但完整结果归档失败：${error instanceof Error ? error.message : String(error)}。` +
          '原始输出已保留在会话的工具展示中。请先修复存储问题，不要重复执行可能有副作用的原工具。'
        this.callbacks.emitEvent({ type: 'tool_result', toolUseId: id,
          content: `${webviewContent}\n\n${content}`, isError: true, outcome: 'error', screenshots: toolResult.screenshots })
        this.callbacks.notifyTaskListChange(name)
        return { toolCallId: id, toolName: name, content, isError: true, outcome: 'error', screenshots: toolResult.screenshots }
      }
      const llmContent = prepared.content
      // 若结果含图片，构造 vision block：文本占位 + image block，让模型真正"看见"图片
      const contentBlocks = this.buildVisionBlocks(toolResult, llmContent)
      this.callbacks.emitEvent({ type: 'tool_result', toolUseId: id, content: webviewContent, isError: !toolResult.success, outcome, screenshots: toolResult.screenshots })
      this.callbacks.notifyTaskListChange(name)
      performanceLog('tool.complete', { toolName: name, toolUseId: id, durationMs: Math.round(performance.now() - startedAt), resultBytes: llmContent.length, ...performanceSnapshot() })
      return {
        toolCallId: id,
        toolName: name,
        content: llmContent,
        contentBlocks,
        screenshots: toolResult.screenshots,
        isError: !toolResult.success,
        outcome,
      }
    } catch (error) {
      const content = `Error: ${error instanceof Error ? error.message : '未知错误'}`
      performanceLog('tool.error', { toolName: name, toolUseId: id, durationMs: Math.round(performance.now() - startedAt), error: error instanceof Error ? error.message : String(error), ...performanceSnapshot() })
      const outcome = classifyToolOutcome(name, content)
      this.callbacks.emitEvent({ type: 'tool_result', toolUseId: id, content, isError: true, outcome })
      this.callbacks.notifyTaskListChange(name)
      return { toolCallId: id, toolName: name, content, isError: true, outcome }
    } finally {
      this.activeToolUseIds.delete(id)
      this.executionSignals.delete(id)
      this.cancellationWaiters.delete(id)
    }
  }

  cancelAll(): void {
    for (const toolUseId of this.activeToolUseIds) {
      this.executionSignals.get(toolUseId)?.abort()
      this.cancellationWaiters.get(toolUseId)?.()
      this.bashTool.cancel(toolUseId)
    }
    this.bashTool.cancelAll()
  }

  /**
   * 发出「命中去重缓存」的工具事件。
   * 这类调用没有真正执行，但仍需在 UI 上留痕，
   * 否则用户会看到模型行为与界面不一致。
   */
  emitCachedResult(toolCall: ToolCall, content: string): void {
    this.callbacks.emitEvent({
      type: 'content_start',
      blockType: 'tool_use',
      toolName: toolCall.name,
      toolUseId: toolCall.id,
    })
    this.callbacks.emitEvent({
      type: 'tool_use_complete',
      toolName: toolCall.name,
      toolUseId: toolCall.id,
      input: toolCall.input ?? toolCall.args,
    })
    this.callbacks.emitEvent({
      type: 'tool_result',
      toolUseId: toolCall.id,
      content,
      isError: false,
    })
  }

  private async executeTool(tool: Tool, toolName: string, toolUseId: string, input: unknown, signal: AbortSignal): Promise<ToolResult> {
    const reportFileChanges = (changes: WorkspaceFileChange[]) => {
      if (changes.length) this.callbacks.emitEvent({ type: 'tool_file_changes', toolUseId, changes })
    }
    if (toolName !== 'bash') {
      if (!workspaceWritingTools.has(toolName)) return tool.execute(input, { toolUseId, signal })

      const collectFileChanges = await trackWorkspaceFileChanges(this.cwd)
      if (signal.aborted) return { success: false, error: '工具执行已取消' }
      try {
        return await tool.execute(input, { toolUseId, signal })
      } finally {
        reportFileChanges(await collectFileChanges())
      }
    }

    const context: BashExecutionContext = {
      toolUseId,
      onFileChanges: reportFileChanges,
      onOutput: event => this.callbacks.emitEvent({
        type: 'bash_output',
        toolUseId: event.toolUseId,
        taskId: event.taskId,
        stream: event.stream,
        text: event.text,
      }),
      onStatus: event => this.callbacks.emitEvent({
        type: 'bash_status',
        toolUseId: event.toolUseId,
        taskId: event.taskId,
        status: event.status,
        exitCode: event.exitCode,
      }),
    }

    return this.bashTool.execute(input as any, context)
  }

  private emitErrorResult(toolUseId: string, toolName: string, error: string): ToolExecutionResult {
    const content = JSON.stringify({ success: false, error })
    const outcome = classifyToolOutcome(toolName, error)
    this.callbacks.emitEvent({ type: 'tool_result', toolUseId, content, isError: true, outcome })
    return { toolCallId: toolUseId, toolName, content, isError: true, outcome }
  }

  private resolveExecutionInput(toolName: string, input: unknown, updatedInput: unknown): unknown {
    if (toolName === 'ask_user_question' && updatedInput && typeof updatedInput === 'object') {
      return { ...(input as Record<string, unknown>), ...(updatedInput as Record<string, unknown>) }
    }

    return updatedInput ?? input
  }

  private validateInput(definition: ToolDefinition, input: unknown): string | null {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return `Invalid input for ${definition.name}: expected object`
    }

    const record = input as Record<string, unknown>
    for (const requiredKey of definition.input_schema.required || []) {
      if (!(requiredKey in record)) {
        return `Invalid input for ${definition.name}: missing required field "${requiredKey}"`
      }
    }

    for (const [key, parameter] of Object.entries(definition.input_schema.properties)) {
      if (!(key in record) || record[key] === undefined || record[key] === null) continue
      const types = Array.isArray(parameter.type) ? parameter.type : [parameter.type]
      if (!types.some(type => this.matchesType(record[key], type))) {
        return `Invalid input for ${definition.name}: field "${key}" must be ${parameter.type}`
      }
    }

    return null
  }

  private matchesType(value: unknown, type: string): boolean {
    if (type === 'array') return Array.isArray(value)
    if (type === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value)
    return typeof value === type
  }

  private formatToolResultContent(toolResult: ToolResult, options?: { forWebview?: boolean }): string {
    if (toolResult.metadata) {
      let metadata = toolResult.metadata
      // image 已由 buildVisionBlocks 单独转为 vision block，前端预览走 _webviewOnly.previews，
      // 两条通道都不需要 metadata.image 的裸 base64，一律剔除避免重复的大体积数据。
      if (metadata.image !== undefined) {
        metadata = { ...metadata }
        delete metadata.image
      }
      if (toolResult.screenshots && metadata.verification) {
        const verification = { ...metadata.verification }
        delete verification.screenshots
        metadata = { ...metadata, verification }
      }
      // 回灌 LLM 时额外剔除 _webviewOnly（仅供前端展示的大体积数据，如图片 base64）
      if (!options?.forWebview && metadata._webviewOnly !== undefined) {
        metadata = { ...metadata }
        delete metadata._webviewOnly
      }
      // Bash 的 stdout/stderr 已完整存在于 content；再次放进 metadata 会把同一份
      // 大输出回灌两遍。Webview 仍保留原 metadata，模型侧只去掉这两个重复字段。
      if (!options?.forWebview && (metadata.stdout !== undefined || metadata.stderr !== undefined)) {
        metadata = { ...metadata }
        delete metadata.stdout
        delete metadata.stderr
      }
      return JSON.stringify({
        success: toolResult.success,
        content: toolResult.content,
        error: toolResult.error,
        outcome: toolResult.outcome,
        metadata,
      })
    }

    return toolResult.success ? toolResult.content || 'Success' : `Error: ${toolResult.error}`
  }

  /**
   * 若工具结果 metadata 含 image（base64 + mime），构造 Anthropic 风格的
   * tool_result content blocks：一个 text 占位块 + 一个 image 块。
   * 这样模型能以 vision 方式"看见"图片，而不是收到裸 base64 文本。
   *
   * @param toolResult 工具执行结果
   * @param llmText    已剔除大体积数据的文本内容（作为 text 占位块）
   * @returns 含图片时返回 blocks 数组，否则返回 undefined
   */
  private buildVisionBlocks(toolResult: ToolResult, llmText: string): unknown[] | undefined {
    const image = toolResult.metadata?.image as { base64?: string; mime?: string } | undefined
    if (!image?.base64 || !image?.mime) {
      return undefined
    }

    return [
      { type: 'text', text: llmText },
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: image.mime,
          data: image.base64,
        },
      },
    ]
  }
}
