/**
 * AgentCoordinator - 子 Agent 协调器
 *
 * 职责：
 * 1. 创建和管理子 Agent 生命周期
 * 2. 调度子 Agent 执行任务
 * 3. 收集子 Agent 结果
 * 4. 提供前台和后台执行模式
 *
 * 使用场景：
 * - 主 Agent 需要执行独立的研究任务
 * - 并行执行多个子任务
 * - 隔离执行上下文，避免污染主对话
 *
 * 设计原则：
 * - 每个子 Agent 有独立的上下文
 * - 子 Agent 不能修改主 Agent 的状态
 * - 子 Agent 的结果摘要返回给主 Agent
 * - 支持前台（阻塞）和后台（非阻塞）执行
 *
 * 子 Agent 类型：
 * - explore: 探索型 Agent，用于代码库研究、文件搜索
 * - analyze: 分析型 Agent，用于代码分析、依赖分析
 * - research: 研究型 Agent，用于查找文档、最佳实践
 */

import * as vscode from 'vscode'
import { QueryCancelledError, QueryEngine, QueryEngineConfig } from '../../core/engine/QueryEngine'
import { createApiClient } from '../../core/services/api'
import { LocalAgentTaskStore } from '../../tasks/LocalAgentTask'
import { TaskNotificationQueue } from './TaskNotificationQueue'
import { AgentWorktreeManager, type WorktreeLease } from './AgentWorktreeManager'
import type { PermissionMode, Provider } from '../../types'
import type {
  AgentServerEvent,
  SessionAgentInfo,
  SessionAgentRuntimeSnapshot,
} from '../../types/messages'
import type { TaskManager } from '../task/TaskManager'
import type { PlanModeManager } from '../plan/PlanModeManager'
import type { MCPConnectionManager } from '../mcp/MCPConnectionManager'
import type { SkillManager } from '../skill/SkillManager'
import type { MemoryManager } from '../memory/MemoryManager'
import {
  createBuiltinAgentRegistry,
  type AgentDefinition,
  type AgentRegistry,
  resolveAgentModel,
} from './AgentRegistry'
import { createBuiltinToolRegistry } from '../../core/tools/registry/BuiltinToolRegistry'
import { RuntimeProfileResolver } from '../../core/engine/RuntimeProfileResolver'
import type { ToolProfileService } from '../tools/ToolProfileService'

// 前向声明，避免循环依赖
interface IWebviewManager {
  sendAgentStarted(agent: any, sessionId?: string): void
  sendAgentCompleted(result: SubAgentResult, sessionId?: string): void
  sendAgentEvent(event: AgentServerEvent, sessionId?: string): void
  sendSubAgentToolEvent(event: AgentServerEvent, sessionId?: string): void
}

/**
 * 子 Agent 类型
 */
export type AgentType = string

/**
 * 子 Agent 执行模式
 */
export type ExecutionMode = 'foreground' | 'background'

/**
 * 子 Agent 配置
 */
export interface SubAgentConfig {
  /** 发起子 Agent 的会话 ID。 */
  sessionId?: string

  /** Agent ID */
  id: string

  /** Agent 类型 */
  type: AgentType

  /** Agent 描述 */
  description: string

  /** 任务提示词 */
  prompt: string

  /** 执行模式 */
  mode: ExecutionMode

  /** 工作目录 */
  cwd: string

  /** Provider 配置 */
  provider: Provider

  /** 模型 */
  model: string

  /** 是否详细输出 */
  verbose?: boolean

  /** 发起该 Agent 工具调用的 toolUseId */
  toolUseId?: string

  /** 可选 Agent 名称 */
  name?: string

  /** 可选团队名称，用于 UI 分组 */
  teamName?: string

  /** 隔离模式 */
  isolation?: 'none' | 'worktree'
}

/**
 * 子 Agent 结果
 */
export interface SubAgentResult {
  /** Agent ID */
  id: string

  /** 是否成功 */
  success: boolean

  /** 结果摘要 */
  summary: string

  /** 完整输出（可选） */
  fullOutput?: string

  /** 错误信息（如果失败） */
  error?: string

  /** 执行时间（毫秒） */
  duration: number

  /** 是否被取消 */
  cancelled?: boolean
}

type PermissionRequestEvent = Extract<AgentServerEvent, { type: 'permission_request' }>
type InteractionRequestEvent = Extract<AgentServerEvent, { type: 'interaction_request' }>

interface PendingAgentRequest<TEvent extends PermissionRequestEvent | InteractionRequestEvent> {
  agentId: string
  sessionId?: string
  engine: QueryEngine
  event: TEvent
  requestedAt: number
}

/**
 * 运行中的子 Agent
 */
interface RunningAgent {
  id: string
  config: SubAgentConfig
  engine: QueryEngine
  startTime: number
  promise: Promise<SubAgentResult>
  cancelRequested: boolean
  finalized: boolean
  worktree?: WorktreeLease
  effectiveCwd: string
}

export class AgentCoordinator {
  private static readonly AGENT_MAX_RUNTIME_MS = 30 * 60 * 1000
  private static readonly AGENT_INACTIVITY_TIMEOUT_MS = 6 * 60 * 1000
  /** 运行中的 Agent 列表 */
  private runningAgents: Map<string, RunningAgent> = new Map()

  /** 已完成的 Agent 结果 */
  private completedResults: Map<string, SubAgentResult> = new Map()

  /** 按 Agent ID 缓存可恢复的展示状态，sessionId 决定其会话归属。 */
  private readonly agentSnapshots = new Map<string, SessionAgentInfo>()

  /** Webview 管理器（可选，用于发送消息到 UI） */
  private webviewManager?: IWebviewManager

  private readonly taskStore: LocalAgentTaskStore
  private readonly taskNotificationQueue = new TaskNotificationQueue()
  private readonly worktreeManager = new AgentWorktreeManager()
  private readonly agentRegistry: AgentRegistry
  private readonly toolProfileService?: ToolProfileService
  private readonly permissionRequests = new Map<
    string,
    PendingAgentRequest<PermissionRequestEvent>
  >()
  private readonly interactionRequests = new Map<
    string,
    PendingAgentRequest<InteractionRequestEvent>
  >()
  /** 切换期间已超时/取消的权限卡片，保留到对应 Agent 历史被清理。 */
  private readonly deferredPermissionEvents = new Map<
    string,
    Omit<PendingAgentRequest<PermissionRequestEvent>, 'engine'>
  >()
  /** 切换期间已超时/取消的交互卡片，保留到对应 Agent 历史被清理。 */
  private readonly deferredInteractionEvents = new Map<
    string,
    Omit<PendingAgentRequest<InteractionRequestEvent>, 'engine'>
  >()
  private sharedServices?: {
    taskManager?: TaskManager
    planModeManager?: PlanModeManager
    mcpManager?: MCPConnectionManager
    skillManager?: SkillManager
    memoryManager?: MemoryManager
    onTaskListChange?: () => void
    getPermissionMode?: () => PermissionMode
  }

  /**
   * 构造函数
   *
   * @param context - VSCode Extension Context
   */
  constructor(
    private context: vscode.ExtensionContext,
    options?: {
      agentRegistry?: AgentRegistry
      toolProfileService?: ToolProfileService
    }
  ) {
    this.taskStore = new LocalAgentTaskStore(context)
    this.agentRegistry = options?.agentRegistry || createBuiltinAgentRegistry()
    this.toolProfileService = options?.toolProfileService
  }

  /**
   * 设置 Webview 管理器
   * 用于发送消息到 UI
   *
   * @param manager - Webview 管理器实例
   */
  setWebviewManager(manager: IWebviewManager): void {
    this.webviewManager = manager
  }

  setSharedServices(services: {
    taskManager?: TaskManager
    planModeManager?: PlanModeManager
    mcpManager?: MCPConnectionManager
    skillManager?: SkillManager
    memoryManager?: MemoryManager
    onTaskListChange?: () => void
    getPermissionMode?: () => PermissionMode
  }): void {
    this.sharedServices = services
  }

  async restorePersistedTasks(): Promise<void> {
    const tasks = await this.taskStore.list()
    for (const task of tasks) {
      let restoredTask = task
      if (task.status === 'running') {
        restoredTask = await this.taskStore.update(task.id, {
          status: 'stopped',
          completedAt: new Date().toISOString(),
          error: 'Agent was interrupted by VS Code reload before completion.',
        })
      }

      if (restoredTask.status === 'completed' || restoredTask.status === 'failed') {
        const fullOutput = await this.taskStore.readOutput(task.id)
        this.completedResults.set(task.id, {
          id: task.id,
          success: restoredTask.status === 'completed',
          summary:
            restoredTask.summary ||
            (restoredTask.status === 'completed' ? 'Agent 执行完成' : 'Agent 执行失败'),
          fullOutput,
          error: restoredTask.error,
          duration: restoredTask.durationMs || 0,
        })
      }

      if (restoredTask.sessionId) {
        this.agentSnapshots.set(restoredTask.id, {
          id: restoredTask.id,
          sessionId: restoredTask.sessionId,
          type: restoredTask.type,
          description: restoredTask.description,
          status: restoredTask.status,
          startTime: restoredTask.startedAt,
          endTime: restoredTask.completedAt,
          duration: restoredTask.durationMs,
          summary: restoredTask.summary,
          fullOutput:
            restoredTask.status === 'completed' || restoredTask.status === 'failed'
              ? await this.taskStore.readOutput(restoredTask.id)
              : undefined,
          error: restoredTask.error,
          toolUseId: restoredTask.toolUseId,
          outputFile: restoredTask.outputFile,
          cwd: restoredTask.cwd,
        })
      }
    }
  }

  /**
   * 启动子 Agent
   *
   * @param config - 子 Agent 配置
   * @returns 子 Agent 结果（前台模式）或 Agent ID（后台模式）
   */
  async startAgent(config: SubAgentConfig): Promise<SubAgentResult | string> {
    const definition = this.agentRegistry.get(config.type)
    if (!definition) throw new Error(`未找到 Agent 定义: ${config.type}`)
    if (!definition.enabled) throw new Error(`Agent 已禁用: ${config.type}`)

    const worktree =
      config.isolation === 'worktree'
        ? await this.worktreeManager.prepare({ agentId: config.id, cwd: config.cwd })
        : undefined
    const effectiveCwd = worktree?.worktreePath || config.cwd

    const runtimeProfile = this.toolProfileService
      ? this.toolProfileService.resolve(definition)
      : new RuntimeProfileResolver(createBuiltinToolRegistry()).resolve({ agent: definition })
    for (const warning of runtimeProfile.warnings) {
      console.warn(`[AgentCoordinator] ${warning}`)
    }

    const effectiveModel = resolveAgentModel(definition, config.provider, config.model)

    // 创建 QueryEngine
    const engineConfig: QueryEngineConfig = {
      cwd: effectiveCwd,
      provider: config.provider,
      model: effectiveModel,
      messages: [],
      verbose: config.verbose || false,
      skillManager: this.sharedServices?.skillManager,
      memoryManager: this.sharedServices?.memoryManager,
      permissionMode: this.getEffectivePermissionMode(definition.permissionMode),
      readOnly: definition.readOnly,
      effortLevel: definition.effortLevel,
      maxIterations: definition.maxIterations,
      toolSnapshot: runtimeProfile.toolSnapshot,
      systemPrompt: this.buildSystemPrompt(definition, config.description),
      isDevelopment: this.context.extensionMode === vscode.ExtensionMode.Development,
      progressRemindersEnabled: () => vscode.workspace.getConfiguration('evancod')
        .get<boolean>('progressReminders.enabled', true),
    }

    const engine = new QueryEngine(engineConfig)

    // 记录开始时间
    const startTime = Date.now()
    const startedAt = new Date(startTime).toISOString()

    await this.taskStore.create({
      id: config.id,
      sessionId: config.sessionId,
      toolUseId: config.toolUseId,
      type: config.type,
      description: config.description,
      prompt: config.prompt,
      cwd: effectiveCwd,
      model: effectiveModel,
      status: 'running',
      startedAt,
      updatedAt: startedAt,
    })

    if (config.sessionId) {
      this.agentSnapshots.set(config.id, {
        id: config.id,
        sessionId: config.sessionId,
        type: config.type,
        description: config.description,
        status: 'running',
        startTime,
        toolUseId: config.toolUseId,
        mode: config.mode,
        isolation: config.isolation || 'none',
        cwd: effectiveCwd,
      })
    }

    const activity = { touch: () => undefined }
    const emitSubAgentEvent = async (event: AgentServerEvent) => {
      await this.taskStore.appendTranscript(config.id, {
        timestamp: new Date().toISOString(),
        event,
      })
    }
    engine.onAgentEvent(event => {
      activity.touch()
      void emitSubAgentEvent(event)
      if (event.type === 'permission_request') {
        const requestedAt = Date.now()
        const requestEvent: PermissionRequestEvent = {
          ...event,
          description: event.description
            ? `子 Agent「${config.description}」：${event.description}`
            : `子 Agent「${config.description}」请求执行 ${event.toolName}`,
          requestedAt,
        }
        this.permissionRequests.set(event.requestId, {
          agentId: config.id,
          sessionId: config.sessionId,
          engine,
          event: requestEvent,
          requestedAt,
        })
        this.webviewManager?.sendAgentEvent(requestEvent, config.sessionId)
      } else if (event.type === 'interaction_request') {
        const requestedAt = Date.now()
        const requestEvent: InteractionRequestEvent = {
          ...event,
          description: `子 Agent「${config.description}」需要用户输入`,
          requestedAt,
        }
        this.interactionRequests.set(event.requestId, {
          agentId: config.id,
          sessionId: config.sessionId,
          engine,
          event: requestEvent,
          requestedAt,
        })
        this.webviewManager?.sendAgentEvent(requestEvent, config.sessionId)
      } else if (event.type === 'tool_use_complete' || event.type === 'tool_result') {
        this.webviewManager?.sendSubAgentToolEvent(
          {
            ...event,
            parentToolUseId: event.parentToolUseId || config.toolUseId,
          },
          config.sessionId
        )
      } else if (event.type === 'tool_file_changes') {
        this.webviewManager?.sendSubAgentToolEvent(event, config.sessionId)
      } else if (event.type === 'bash_output' || event.type === 'bash_status') {
        this.webviewManager?.sendAgentEvent(event, config.sessionId)
      } else if (event.type === 'permission_response') {
        const pending = this.permissionRequests.get(event.requestId)
        if (
          pending &&
          !event.approved &&
          (event.reason?.includes('timed out') || event.reason?.includes('超时'))
        ) {
          this.deferredPermissionEvents.set(event.requestId, {
            agentId: pending.agentId,
            sessionId: pending.sessionId,
            requestedAt: pending.requestedAt,
            event: { ...pending.event, responseState: 'expired' },
          })
        }
        this.permissionRequests.delete(event.requestId)
        this.webviewManager?.sendAgentEvent(event, config.sessionId)
      }
    })

    // 创建执行 Promise
    const promise = this.executeAgent(config, engine, startTime, activity)

    // 保存到运行中列表
    const runningAgent: RunningAgent = {
      id: config.id,
      config,
      engine,
      startTime,
      promise,
      cancelRequested: false,
      finalized: false,
      worktree,
      effectiveCwd,
    }
    this.runningAgents.set(config.id, runningAgent)

    // 发送启动消息到 Webview
    if (this.webviewManager) {
      this.webviewManager.sendAgentStarted(
        {
          id: config.id,
          type: config.type,
          description: config.description,
          mode: config.mode,
          isolation: config.isolation || 'none',
          cwd: effectiveCwd,
          startTime,
        },
        config.sessionId
      )
    }

    // 根据执行模式返回
    if (config.mode === 'foreground') {
      // 前台模式：等待完成
      const result = await promise
      await this.finalizeAgent(config, result)

      return result
    } else {
      // 后台模式：立即返回 Agent ID
      promise.then(result => {
        void this.finalizeAgent(config, result)
      })
      return config.id
    }
  }

  /**
   * 执行子 Agent
   *
   * @param config - 子 Agent 配置
   * @param engine - QueryEngine 实例
   * @param startTime - 开始时间
   * @returns 子 Agent 结果
   */
  private async executeAgent(
    config: SubAgentConfig,
    engine: QueryEngine,
    startTime: number,
    activity: { touch: () => void }
  ): Promise<SubAgentResult> {
    let timeoutReason: string | undefined
    let inactivityTimeout: NodeJS.Timeout | undefined
    const cancelForTimeout = (reason: string) => {
      timeoutReason = reason
      engine.cancel(reason)
    }
    const resetInactivityTimeout = () => {
      clearTimeout(inactivityTimeout)
      inactivityTimeout = setTimeout(
        () =>
          cancelForTimeout(
            `子 Agent 连续 ${AgentCoordinator.AGENT_INACTIVITY_TIMEOUT_MS / 60_000} 分钟没有活动，已自动停止`
          ),
        AgentCoordinator.AGENT_INACTIVITY_TIMEOUT_MS
      )
    }
    activity.touch = resetInactivityTimeout
    resetInactivityTimeout()
    const runtimeTimeout = setTimeout(
      () =>
        cancelForTimeout(
          `子 Agent 执行超过 ${AgentCoordinator.AGENT_MAX_RUNTIME_MS / 60_000} 分钟，已自动停止`
        ),
      AgentCoordinator.AGENT_MAX_RUNTIME_MS
    )
    try {
      // 执行查询
      const message = await engine.query(config.prompt, [])
      resetInactivityTimeout()

      // 为主 Agent 生成一份保留结论与证据的语义摘要。完整输出仍单独保存，
      // 避免为了节省上下文而把关键结论简单截掉，导致主 Agent 重复调查。
      const summary = await this.summarizeResult(config, message.content)
      const duration = Date.now() - startTime

      return {
        id: config.id,
        success: true,
        summary,
        fullOutput: message.content,
        duration,
      }
    } catch (error) {
      const duration = Date.now() - startTime
      if (timeoutReason) {
        return {
          id: config.id,
          success: false,
          summary: 'Agent 执行超时',
          error: timeoutReason,
          duration,
        }
      }
      if (error instanceof QueryCancelledError || engine.isCancelled()) {
        return {
          id: config.id,
          success: false,
          cancelled: true,
          summary: 'Agent 已停止',
          error: error instanceof Error ? error.message : 'Agent 已停止',
          duration,
        }
      }

      return {
        id: config.id,
        success: false,
        summary: 'Agent 执行失败',
        error: error instanceof Error ? error.message : String(error),
        duration,
      }
    } finally {
      activity.touch = () => undefined
      clearTimeout(inactivityTimeout)
      clearTimeout(runtimeTimeout)
    }
  }

  listAgentDefinitions(): readonly Readonly<AgentDefinition>[] {
    return this.agentRegistry.list()
  }

  hasAgentDefinition(id: string): boolean {
    return Boolean(this.agentRegistry.get(id)?.enabled)
  }

  getAgentDefinition(id: string): Readonly<AgentDefinition> | undefined {
    return this.agentRegistry.get(id)
  }

  private async finalizeAgent(config: SubAgentConfig, result: SubAgentResult): Promise<void> {
    const running = this.runningAgents.get(config.id)
    if (running?.finalized) return
    if (running) running.finalized = true

    const finalStatus =
      running?.cancelRequested || result.cancelled
        ? 'stopped'
        : result.success
          ? 'completed'
          : 'failed'
    const finalResult: SubAgentResult = {
      ...result,
      success: finalStatus === 'completed',
      cancelled: finalStatus === 'stopped' ? true : result.cancelled,
      summary: finalStatus === 'stopped' ? result.summary || 'Agent 已停止' : result.summary,
      error: finalStatus === 'stopped' ? result.error || 'Agent 已停止' : result.error,
    }

    this.completedResults.set(config.id, finalResult)

    const outputText = finalResult.success
      ? finalResult.fullOutput || finalResult.summary
      : finalResult.error || finalResult.summary
    const outputFile = await this.taskStore.writeOutput(config.id, outputText || '')
    const completedAt = new Date().toISOString()

    await this.taskStore.update(config.id, {
      status: finalStatus,
      summary: finalResult.summary,
      outputFile,
      completedAt,
      durationMs: finalResult.duration,
      error: finalResult.error,
    })

    if (config.sessionId) {
      this.agentSnapshots.set(config.id, {
        id: config.id,
        sessionId: config.sessionId,
        type: config.type,
        description: config.description,
        status: finalStatus,
        startTime: running?.startTime || Date.now() - finalResult.duration,
        endTime: completedAt,
        duration: finalResult.duration,
        summary: finalResult.summary,
        fullOutput: finalResult.fullOutput,
        error: finalResult.error,
        toolUseId: config.toolUseId,
        outputFile,
        mode: config.mode,
        isolation: config.isolation || 'none',
        cwd: running?.effectiveCwd || config.cwd,
      })
    }

    let cleanupWarning: string | undefined
    if (running?.worktree) {
      cleanupWarning = await this.worktreeManager.cleanup(running.worktree)
      if (cleanupWarning) {
        await this.taskStore.update(config.id, {
          error: finalResult.error ? `${finalResult.error}\n\n${cleanupWarning}` : cleanupWarning,
        })
      }
    }

    this.runningAgents.delete(config.id)
    this.archivePendingRequests(config.id, finalStatus === 'stopped' ? 'cancelled' : 'expired')
    this.clearPermissionRequests(config.id)
    this.clearInteractionRequests(config.id)

    if (!this.webviewManager) return

    this.webviewManager.sendAgentCompleted(finalResult, config.sessionId)
    const notification = this.taskNotificationQueue.buildAgentNotification({
      taskId: finalResult.id,
      toolUseId: config.toolUseId,
      status: finalStatus,
      summary: finalResult.summary,
      result: finalResult.success ? finalResult.fullOutput : finalResult.error,
      outputFile,
      usage: {
        durationMs: finalResult.duration,
      },
      description: config.description,
      error: cleanupWarning
        ? finalResult.error
          ? `${finalResult.error}\n\n${cleanupWarning}`
          : cleanupWarning
        : finalResult.error,
      cwd: running?.effectiveCwd || config.cwd,
      isolation: config.isolation || 'none',
      worktreePath: running?.worktree?.worktreePath,
    })
    if (notification) {
      this.webviewManager.sendAgentEvent(
        {
          type: 'system_notification',
          subtype: 'task_notification',
          message: `Agent "${config.description}" ${finalStatus}`,
          data: notification,
        },
        config.sessionId
      )
    }
  }

  /**
   * 获取子 Agent 结果
   *
   * @param agentId - Agent ID
   * @returns 子 Agent 结果，如果还在运行则返回 null
   */
  getAgentResult(agentId: string): SubAgentResult | null {
    return this.completedResults.get(agentId) || null
  }

  /**
   * 等待子 Agent 完成
   *
   * @param agentId - Agent ID
   * @returns 子 Agent 结果
   */
  async waitForAgent(agentId: string): Promise<SubAgentResult> {
    // 检查是否已完成
    const completed = this.completedResults.get(agentId)
    if (completed) {
      return completed
    }

    // 检查是否正在运行
    const running = this.runningAgents.get(agentId)
    if (running) {
      return await running.promise
    }

    throw new Error(`Agent not found: ${agentId}`)
  }

  /**
   * 列出所有运行中的 Agent
   *
   * @returns Agent ID 列表
   */
  listRunningAgents(): string[] {
    return Array.from(this.runningAgents.keys())
  }

  /** @returns 指定会话是否仍有运行中的子 Agent。 */
  isSessionRunning(sessionId: string): boolean {
    return Array.from(this.runningAgents.values()).some(
      running => running.config.sessionId === sessionId
    )
  }

  /**
   * 列出所有已完成的 Agent
   *
   * @returns Agent ID 列表
   */
  listCompletedAgents(): string[] {
    return Array.from(this.completedResults.keys())
  }

  /**
   * 返回指定会话的可恢复运行快照。
   *
   * 待处理及后台超时/取消的请求标记为 deferred，前端据此提示用户：请求
   * 在查看其他会话期间一直等待，并没有被转移到当前会话。
   *
   * @param sessionId - 要恢复的会话 ID
   * @returns 子 Agent 列表和待恢复的权限/交互卡片
   */
  getSessionRuntimeSnapshot(sessionId: string): SessionAgentRuntimeSnapshot {
    const agents = Array.from(this.agentSnapshots.values()).filter(
      agent => agent.sessionId === sessionId
    )
    const pendingEvents: Array<PermissionRequestEvent | InteractionRequestEvent> = []

    for (const request of this.permissionRequests.values()) {
      if (request.sessionId !== sessionId) continue
      pendingEvents.push({
        ...request.event,
        deferred: true,
        requestedAt: request.requestedAt,
      })
    }
    for (const request of this.interactionRequests.values()) {
      if (request.sessionId !== sessionId) continue
      pendingEvents.push({
        ...request.event,
        deferred: true,
        requestedAt: request.requestedAt,
      })
    }
    for (const request of this.deferredPermissionEvents.values()) {
      if (request.sessionId !== sessionId) continue
      pendingEvents.push({
        ...request.event,
        deferred: true,
        requestedAt: request.requestedAt,
      })
    }
    for (const request of this.deferredInteractionEvents.values()) {
      if (request.sessionId !== sessionId) continue
      pendingEvents.push({
        ...request.event,
        deferred: true,
        requestedAt: request.requestedAt,
      })
    }

    pendingEvents.sort((left, right) => (left.requestedAt || 0) - (right.requestedAt || 0))
    return { sessionId, agents, pendingEvents }
  }

  /**
   * 将权限响应路由到发起请求的子 Agent。
   *
   * @returns 是否命中了子 Agent 的待处理权限请求
   */
  handlePermissionResponse(response: {
    requestId: string
    sessionId?: string
    approved: boolean
    reason?: string
    updatedInput?: unknown
    rule?: 'once' | 'always'
  }): boolean {
    const request = this.permissionRequests.get(response.requestId)
    if (!request || (response.sessionId && request.sessionId !== response.sessionId)) return false

    this.permissionRequests.delete(response.requestId)
    this.deferredPermissionEvents.delete(response.requestId)
    return request.engine.handlePermissionResponse(response)
  }

  handleInteractionResponse(response: {
    requestId: string
    sessionId?: string
    answered: boolean
    answers?: unknown
    reason?: string
  }): boolean {
    const request = this.interactionRequests.get(response.requestId)
    if (!request || (response.sessionId && request.sessionId !== response.sessionId)) return false

    this.interactionRequests.delete(response.requestId)
    this.deferredInteractionEvents.delete(response.requestId)
    request.engine.handleInteractionResponse(response)
    return true
  }

  /**
   * 取消子 Agent
   *
   * @param agentId - Agent ID
   */
  cancelAgent(agentId: string, reason = 'Agent cancelled by user'): void {
    const running = this.runningAgents.get(agentId)
    if (!running || running.cancelRequested) return

    running.cancelRequested = true
    running.engine.cancel(reason)
    this.archivePendingRequests(agentId, 'cancelled')
    this.clearPermissionRequests(agentId)
    this.clearInteractionRequests(agentId)
  }

  /**
   * 取消并等待当前所有子 Agent 完成清理。
   */
  async cancelAllAgents(reason = 'Agent cancelled by user'): Promise<void> {
    const runningAgents = Array.from(this.runningAgents.values())
    for (const running of runningAgents) {
      this.cancelAgent(running.id, reason)
    }

    await Promise.allSettled(
      runningAgents.map(async running => {
        const result = await running.promise
        await this.finalizeAgent(running.config, result)
      })
    )
  }

  /**
   * 取消并等待指定会话创建的全部子 Agent，其他会话继续执行。
   *
   * @param sessionId - 所属会话 ID
   * @param reason - 取消原因
   */
  async cancelAgentsForSession(
    sessionId: string,
    reason = 'Agent cancelled by user'
  ): Promise<void> {
    const runningAgents = Array.from(this.runningAgents.values()).filter(
      running => running.config.sessionId === sessionId
    )
    for (const running of runningAgents) this.cancelAgent(running.id, reason)

    await Promise.allSettled(
      runningAgents.map(async running => {
        const result = await running.promise
        await this.finalizeAgent(running.config, result)
      })
    )
  }

  private clearPermissionRequests(agentId: string): void {
    for (const [requestId, request] of this.permissionRequests) {
      if (request.agentId === agentId) {
        this.permissionRequests.delete(requestId)
      }
    }
  }

  private clearInteractionRequests(agentId: string): void {
    for (const [requestId, request] of this.interactionRequests) {
      if (request.agentId === agentId) {
        this.interactionRequests.delete(requestId)
      }
    }
  }

  /**
   * 在 Agent 因超时或停止结束时，把仍在等待的请求转为可恢复的只读卡片。
   */
  private archivePendingRequests(agentId: string, state: 'cancelled' | 'expired'): void {
    for (const [requestId, request] of this.permissionRequests) {
      if (request.agentId !== agentId) continue
      this.deferredPermissionEvents.set(requestId, {
        agentId,
        sessionId: request.sessionId,
        requestedAt: request.requestedAt,
        event: { ...request.event, responseState: state },
      })
    }
    for (const [requestId, request] of this.interactionRequests) {
      if (request.agentId !== agentId) continue
      this.deferredInteractionEvents.set(requestId, {
        agentId,
        sessionId: request.sessionId,
        requestedAt: request.requestedAt,
        event: { ...request.event, responseState: state },
      })
    }
  }

  /**
   * 清理已完成的 Agent 结果
   *
   * @param agentId - Agent ID（可选，不提供则清理所有）
   */
  clearResults(agentId?: string): void {
    if (agentId) {
      this.completedResults.delete(agentId)
      if (this.agentSnapshots.get(agentId)?.status !== 'running') {
        this.agentSnapshots.delete(agentId)
      }
      for (const [requestId, request] of this.deferredPermissionEvents) {
        if (request.agentId === agentId) this.deferredPermissionEvents.delete(requestId)
      }
      for (const [requestId, request] of this.deferredInteractionEvents) {
        if (request.agentId === agentId) this.deferredInteractionEvents.delete(requestId)
      }
    } else {
      this.completedResults.clear()
      for (const [id, agent] of this.agentSnapshots) {
        if (agent.status !== 'running') this.agentSnapshots.delete(id)
      }
      this.deferredPermissionEvents.clear()
      this.deferredInteractionEvents.clear()
    }
  }

  /**
   * 构造系统提示词
   *
   * @param type - Agent 类型
   * @param description - Agent 描述
   * @returns 系统提示词
   */
  private buildSystemPrompt(definition: Readonly<AgentDefinition>, description: string): string {
    const basePrompt = `你是一个专门的子 Agent，负责执行特定的任务。

任务描述：${description}

执行约束：
- 信息足以回答后立即给出最终结果，不要继续扩大调查范围。
- 工具已完整返回某个文件时，不要为了重新定位内容而分段重复读取该文件。
- 只有工具结果明确标记为截断时，才继续读取缺失部分。
- 遇到模型或工具异常时基于已有证据收尾，不要无限重试。

`
    return basePrompt + definition.systemPrompt
  }

  private getEffectivePermissionMode(agentMode: PermissionMode): PermissionMode {
    const sessionMode = this.sharedServices?.getPermissionMode?.() || 'default'
    const rank: Record<PermissionMode, number> = {
      plan: 0,
      default: 1,
      acceptEdits: 2,
      bypassPermissions: 3,
    }
    return rank[agentMode] <= rank[sessionMode] ? agentMode : sessionMode
  }

  /**
   * 将子 Agent 的完整报告压缩为可直接交给主 Agent 继续工作的语义摘要。
   *
   * 短报告无需二次改写；长报告优先使用低成本模型提炼。摘要失败时返回
   * 完整报告，而不是做有损的字符截断，确保主 Agent 不会因证据缺失而重做。
   */
  private async summarizeResult(config: SubAgentConfig, fullOutput: string): Promise<string> {
    const normalizedOutput = fullOutput.trim()
    if (!normalizedOutput) return '子 Agent 已完成，但没有返回文本结果。'
    if (normalizedOutput.length <= 1200) return normalizedOutput

    const summaryModel = config.provider.models.haiku?.trim() || config.model
    const summaryClient = createApiClient({
      provider: config.provider,
      model: summaryModel,
      systemPrompt: `你负责把子 Agent 的执行报告整理成供主 Agent 直接继续工作的高保真摘要。

要求：
- 只依据报告内容，不补充、猜测或美化事实。
- 优先保留最终结论、根因、已完成工作、验证结果、失败信息和未解决事项。
- 保留关键文件路径、符号名、命令、错误文本、配置值和其他可复查证据。
- 明确区分已验证事实、推断和建议；任务未完成时必须明确说明阻塞点。
- 删除重复的探索过程、寒暄和无助于后续行动的细节。
- 摘要必须自包含，使主 Agent 无需重新读取相同文件或重复相同调查。
- 使用简体中文和清晰的小标题；不要输出前言，也不要声称查看了原报告之外的内容。`,
      maxTokens: 1800,
      temperature: 0.2,
      effortLevel: 'low',
    })

    try {
      const summary = await summaryClient.sendMessage([
        {
          id: `agent-summary-${config.id}`,
          role: 'user',
          content: `子 Agent 任务：${config.description}\n\n任务指令：\n${config.prompt}\n\n完整执行报告：\n${normalizedOutput}`,
          timestamp: Date.now(),
        },
      ])
      const normalizedSummary = summary.trim()
      if (normalizedSummary) return normalizedSummary
      console.warn(`[AgentCoordinator] Agent ${config.id} 摘要模型返回空内容，使用完整输出`)
    } catch (error) {
      console.warn(`[AgentCoordinator] Agent ${config.id} 语义摘要生成失败，使用完整输出:`, error)
    }

    return `摘要生成失败，以下为子 Agent 的完整结果：\n\n${normalizedOutput}`
  }

  /**
   * 销毁协调器
   */
  dispose(): void {
    // 取消所有运行中的 Agent
    for (const agentId of this.runningAgents.keys()) {
      this.cancelAgent(agentId)
    }

    this.runningAgents.clear()
    this.completedResults.clear()
    this.agentSnapshots.clear()
    this.permissionRequests.clear()
    this.interactionRequests.clear()
    this.deferredPermissionEvents.clear()
    this.deferredInteractionEvents.clear()
  }
}
