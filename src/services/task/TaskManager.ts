/**
 * TaskManager - 任务管理服务
 *
 * 职责：
 * 1. 创建、更新、查询、删除任务
 * 2. 管理任务依赖关系（blocks/blockedBy）
 * 3. 任务持久化到工作区 .evancod/tasks.json
 * 4. 任务状态验证和约束检查
 *
 * 使用场景：
 * - AI Agent 拆解复杂任务
 * - 追踪任务执行进度
 * - 展示任务列表和依赖关系
 * - 用户手动查看和管理任务
 *
 * 设计原则：
 * - 任务 ID 全局唯一（UUID）
 * - blockedBy 为空才能开始执行
 * - 删除任务时自动解除依赖关系
 * - 任务持久化延迟写入（debounce）
 */

import * as vscode from 'vscode'
import { AsyncLocalStorage } from 'node:async_hooks'
import { TaskStore } from '../../tasks/TaskStore'
import type {
  CompletionEvidence,
  RequestContext,
  TaskItem,
  TaskStatus,
  TaskList,
} from '../../types'

// 前向声明，避免循环依赖
interface IWebviewManager {
  sendTaskCreated(task: TaskItem, sessionId?: string): void
  sendTaskUpdated(task: TaskItem, sessionId?: string): void
  sendTaskDeleted(taskId: string, sessionId?: string): void
  sendTaskList(tasks: TaskItem[], sessionId?: string): void
}

interface TaskSessionContext {
  sessionId: string
  activeRequestContext?: RequestContext
}

export class TaskManager {
  /** 工作区存储适配器 */
  private workspaceState: vscode.Memento

  /** 每个会话对应一个 TaskStore 实例 */
  private taskStores: Map<string, TaskStore> = new Map()

  /** 内存中的任务列表 */
  private tasks: Map<string, TaskItem> = new Map()

  /** 每个会话独立的持久化延迟定时器 */
  private saveTimers = new Map<string, NodeJS.Timeout>()

  /** 已载入内存的会话，防止切回时用尚未落盘的旧数据覆盖后台更新。 */
  private loadedSessionIds = new Set<string>()

  /** 延迟写入时间（毫秒） */
  private readonly SAVE_DELAY = 1000

  /** Webview 管理器（可选，用于发送消息到 UI） */
  private webviewManager?: IWebviewManager

  /** 当前会话 ID，用于按对话隔离任务 */
  private currentSessionId: string | null = null

  /** 当前用户请求；只用于新任务自动继承，不创建独立持久化通道。 */
  private activeRequestContext?: RequestContext

  /** 将异步 Agent 调用绑定到发起时的会话，不受 UI 切换影响。 */
  private readonly sessionContext = new AsyncLocalStorage<TaskSessionContext>()

  /**
   * 构造函数
   *
   * @param context - VSCode Extension Context
   */
  constructor(private context: vscode.ExtensionContext) {
    this.workspaceState = context.workspaceState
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

  setCurrentSession(sessionId: string | null): void {
    this.currentSessionId = sessionId
    this.activeRequestContext = undefined

    // 如果设置了新会话，确保该会话有对应的 TaskStore
    if (sessionId && !this.taskStores.has(sessionId)) {
      this.taskStores.set(sessionId, new TaskStore(this.context, sessionId))
    }
  }

  getCurrentSessionId(): string | null {
    return this.currentSessionId
  }

  setActiveRequestContext(context: RequestContext | undefined): void {
    const scoped = this.sessionContext.getStore()
    if (scoped) {
      scoped.activeRequestContext = context
      return
    }
    this.activeRequestContext = context
  }

  getActiveRequestContext(): RequestContext | undefined {
    return this.sessionContext.getStore()?.activeRequestContext || this.activeRequestContext
  }

  /**
   * 在指定会话的异步上下文中执行任务操作。
   *
   * @param sessionId - 请求所属会话 ID
   * @param callback - 在会话上下文中运行的异步函数
   * @returns callback 的返回值
   */
  runInSession<T>(sessionId: string, callback: () => Promise<T>): Promise<T> {
    const activeRequestContext = this.sessionContext.getStore()?.activeRequestContext
    return this.sessionContext.run({ sessionId, activeRequestContext }, callback)
  }

  getRequirementsForTask(task: TaskItem) {
    const activeRequestContext = this.getActiveRequestContext()
    if (!task.requestId || task.requestId !== activeRequestContext?.id) return []
    const ids = new Set(task.requirementIds || [])
    return activeRequestContext.requirements.filter(item => ids.has(item.id))
  }

  /** @returns 当前异步请求所属会话；没有请求上下文时返回 UI 当前会话。 */
  private getEffectiveSessionId(): string | null {
    return this.sessionContext.getStore()?.sessionId || this.currentSessionId
  }

  /** 兼容历史短 ID；为旧任务及其引用补上会话范围，仍使用同一个共享 Map。 */
  private resolveTaskId(taskId: string, sessionId = this.getEffectiveSessionId()): string {
    return sessionId && /^task-\d+$/.test(taskId) ? `${taskId}-${sessionId}` : taskId
  }

  /**
   * 获取当前会话的 TaskStore
   */
  private getCurrentTaskStore(): TaskStore | null {
    const sessionId = this.getEffectiveSessionId()
    if (!sessionId) return null
    if (!this.taskStores.has(sessionId)) {
      this.taskStores.set(sessionId, new TaskStore(this.context, sessionId))
    }
    return this.taskStores.get(sessionId) || null
  }

  private isTaskInCurrentSession(task: TaskItem): boolean {
    const sessionId = this.getEffectiveSessionId()
    return !!sessionId && task.sessionId === sessionId
  }

  private listCurrentSessionTasks(includeDeleted = true): TaskItem[] {
    return Array.from(this.tasks.values()).filter(
      task => this.isTaskInCurrentSession(task) && (includeDeleted || task.status !== 'deleted')
    )
  }

  /**
   * 加载任务列表
   *
   * 从持久化存储中恢复当前会话的任务
   *
   * @returns 任务列表
   */
  async load(): Promise<TaskItem[]> {
    const sessionId = this.getEffectiveSessionId()
    const taskStore = this.getCurrentTaskStore()
    if (!taskStore) {
      console.warn('Cannot load tasks: no current session')
      return []
    }

    if (sessionId && this.loadedSessionIds.has(sessionId)) {
      return this.listCurrentSessionTasks(false)
    }

    try {
      const tasks = await taskStore.load()

      // 只加载当前会话的任务到内存
      for (const [taskId, task] of this.tasks) {
        if (task.sessionId === sessionId) this.tasks.delete(taskId)
      }
      for (const task of tasks) {
        if (task.sessionId === sessionId) {
          const id = this.resolveTaskId(task.id, sessionId)
          this.tasks.set(id, {
            ...task,
            id,
            blocks: task.blocks.map(taskId => this.resolveTaskId(taskId, sessionId)),
            blockedBy: task.blockedBy.map(taskId => this.resolveTaskId(taskId, sessionId)),
          })
        }
      }

      if (sessionId) this.loadedSessionIds.add(sessionId)

      return Array.from(this.tasks.values()).filter(task => task.sessionId === sessionId)
    } catch (error) {
      console.error('Failed to load tasks:', error)
      return []
    }
  }

  /**
   * 创建新任务
   *
   * @param params - 任务参数
   * @returns 创建的任务
   */
  async createTask(params: {
    subject: string
    description: string
    activeForm?: string
    owner?: string
    blockedBy?: string[]
    metadata?: Record<string, any>
  }): Promise<TaskItem> {
    const taskStore = this.getCurrentTaskStore()
    if (!taskStore) {
      throw new Error('Cannot create task: no current session')
    }

    // 生成唯一 ID
    const id = this.resolveTaskId(await taskStore.nextTaskId())
    const now = new Date().toISOString()
    params = {
      ...params,
      blockedBy: params.blockedBy?.map(taskId => this.resolveTaskId(taskId)),
    }

    // 验证 blockedBy 任务是否存在
    if (params.blockedBy && params.blockedBy.length > 0) {
      for (const taskId of params.blockedBy) {
        const blockedByTask = this.tasks.get(taskId)
        if (!blockedByTask || !this.isTaskInCurrentSession(blockedByTask)) {
          throw new Error(`Blocked-by task not found: ${taskId}`)
        }
      }
    }

    // 创建任务
    const task: TaskItem = {
      id,
      sessionId: this.getEffectiveSessionId() || undefined,
      subject: params.subject,
      description: params.description,
      status: 'pending',
      activeForm: params.activeForm,
      owner: params.owner,
      blocks: [],
      blockedBy: params.blockedBy || [],
      createdAt: now,
      updatedAt: now,
      metadata: params.metadata,
      requestId: this.getActiveRequestContext()?.id,
      requirementIds: this.getActiveRequestContext()?.requirements.map(item => item.id) || [],
      referenceIds: this.getActiveRequestContext()?.references.map(item => item.id) || [],
      completion: { state: 'none' },
    }

    // 保存到内存
    this.tasks.set(id, task)

    // 更新 blockedBy 任务的 blocks 字段
    if (params.blockedBy && params.blockedBy.length > 0) {
      for (const blockedByTaskId of params.blockedBy) {
        const blockedByTask = this.tasks.get(blockedByTaskId)
        if (blockedByTask && this.isTaskInCurrentSession(blockedByTask)) {
          blockedByTask.blocks.push(id)
          blockedByTask.updatedAt = now
        }
      }
    }

    // 延迟持久化
    this.scheduleSave()

    // 发送消息到 Webview
    this.webviewManager?.sendTaskCreated(task, task.sessionId)

    return task
  }

  /**
   * 更新任务
   *
   * @param taskId - 任务 ID
   * @param updates - 更新内容
   * @returns 更新后的任务
   */
  async updateTask(
    taskId: string,
    updates: {
      subject?: string
      description?: string
      status?: TaskStatus
      activeForm?: string
      owner?: string
      addBlocks?: string[]
      addBlockedBy?: string[]
      metadata?: Record<string, any>
      completionEvidence?: CompletionEvidence[]
    }
  ): Promise<TaskItem> {
    taskId = this.resolveTaskId(taskId)
    updates = {
      ...updates,
      addBlocks: updates.addBlocks?.map(id => this.resolveTaskId(id)),
      addBlockedBy: updates.addBlockedBy?.map(id => this.resolveTaskId(id)),
    }
    const task = this.tasks.get(taskId)
    if (!task || !this.isTaskInCurrentSession(task)) {
      throw new Error(`Task not found: ${taskId}`)
    }

    const now = new Date().toISOString()

    // 更新基本字段
    if (updates.subject !== undefined) {
      task.subject = updates.subject
    }
    if (updates.description !== undefined) {
      task.description = updates.description
    }
    if (updates.status !== undefined) {
      // 状态验证
      const previousStatus = task.status
      const previousCompletion = task.completion
      // 复核与重试沿用持久化证据，不依赖模型在长会话中逐字重建。
      const completionEvidence =
        updates.completionEvidence ??
        (previousStatus === 'completed' ? previousCompletion?.evidence : undefined)
      this.validateStatusTransition(task.status, updates.status)
      if (updates.status === 'completed') {
        const missing = this.findMissingCompletionEvidence(task, completionEvidence)
        if (missing.length) {
          task.completion = {
            state: 'failed',
            evidence: completionEvidence,
            issues: [`以下用户要求缺少完成证据: ${missing.join(', ')}`],
            requestedAt: now,
          }
          task.updatedAt = now
          this.scheduleSave()
          this.webviewManager?.sendTaskUpdated(task, task.sessionId)
          throw new Error(
            `Cannot complete task: every inherited user requirement needs completionEvidence. Missing: ${missing.join(', ')}`
          )
        }
      }
      task.status = updates.status
      if (updates.status === 'completed') {
        const passed =
          previousStatus === 'completed' &&
          (previousCompletion?.state === 'reviewing' || previousCompletion?.state === 'passed')
        task.completion = {
          state: passed ? 'passed' : 'reviewing',
          evidence: completionEvidence,
          requestedAt: previousStatus === 'completed' ? previousCompletion?.requestedAt || now : now,
          reviewedAt: passed ? previousCompletion?.reviewedAt || now : undefined,
        }
      } else if (updates.status === 'in_progress' && previousStatus === 'completed') {
        task.completion = {
          ...task.completion,
          state: 'failed',
          issues: ['完成复核未通过，任务已重新打开。'],
          reviewedAt: now,
        }
      }
    }
    if (updates.activeForm !== undefined) {
      task.activeForm = updates.activeForm
    }
    if (updates.owner !== undefined) {
      task.owner = updates.owner
    }

    // 添加 blocks 依赖
    if (updates.addBlocks && updates.addBlocks.length > 0) {
      for (const blockTaskId of updates.addBlocks) {
        const blockTask = this.tasks.get(blockTaskId)
        if (!blockTask || !this.isTaskInCurrentSession(blockTask)) {
          throw new Error(`Block task not found: ${blockTaskId}`)
        }
        if (!task.blocks.includes(blockTaskId)) {
          task.blocks.push(blockTaskId)

          // 更新被阻塞任务的 blockedBy 字段
          if (!blockTask.blockedBy.includes(taskId)) {
            blockTask.blockedBy.push(taskId)
            blockTask.updatedAt = now
          }
        }
      }
    }

    // 添加 blockedBy 依赖
    if (updates.addBlockedBy && updates.addBlockedBy.length > 0) {
      for (const blockedByTaskId of updates.addBlockedBy) {
        const blockedByTask = this.tasks.get(blockedByTaskId)
        if (!blockedByTask || !this.isTaskInCurrentSession(blockedByTask)) {
          throw new Error(`Blocked-by task not found: ${blockedByTaskId}`)
        }
        if (!task.blockedBy.includes(blockedByTaskId)) {
          task.blockedBy.push(blockedByTaskId)

          // 更新阻塞任务的 blocks 字段
          if (!blockedByTask.blocks.includes(taskId)) {
            blockedByTask.blocks.push(taskId)
            blockedByTask.updatedAt = now
          }
        }
      }
    }

    // 合并元数据
    if (updates.metadata) {
      task.metadata = { ...task.metadata, ...updates.metadata }
    }

    task.updatedAt = now

    // 延迟持久化
    this.scheduleSave()

    // 发送消息到 Webview
    this.webviewManager?.sendTaskUpdated(task, task.sessionId)

    return task
  }

  /**
   * 获取单个任务
   *
   * @param taskId - 任务 ID
   * @returns 任务对象
   */
  getTask(taskId: string): TaskItem | undefined {
    const task = this.tasks.get(this.resolveTaskId(taskId))
    return task && this.isTaskInCurrentSession(task) ? task : undefined
  }

  /**
   * 获取所有任务
   *
   * @returns 任务列表
   */
  listTasks(): TaskItem[] {
    // 默认不返回 deleted 任务，避免 UI 列表累加已删除任务
    return this.listCurrentSessionTasks(false)
  }

  /**
   * 按状态过滤任务
   *
   * @param status - 任务状态
   * @returns 符合条件的任务列表
   */
  listTasksByStatus(status: TaskStatus): TaskItem[] {
    return this.listCurrentSessionTasks().filter(task => task.status === status)
  }

  /**
   * 获取可执行的任务（状态为 pending 且没有被阻塞）
   *
   * @returns 可执行的任务列表
   */
  listAvailableTasks(): TaskItem[] {
    return this.listCurrentSessionTasks().filter(
      task => task.status === 'pending' && task.blockedBy.length === 0
    )
  }

  notifyTaskList(): void {
    const sessionId = this.getEffectiveSessionId()
    if (sessionId) this.webviewManager?.sendTaskList(this.listTasks(), sessionId)
  }

  /**
   * 删除任务
   *
   * 删除任务时会自动解除依赖关系：
   * - 从所有 blockedBy 任务的 blocks 中移除
   * - 从所有 blocks 任务的 blockedBy 中移除
   *
   * @param taskId - 任务 ID
   */
  async deleteTask(taskId: string): Promise<void> {
    taskId = this.resolveTaskId(taskId)
    const task = this.tasks.get(taskId)
    if (!task || !this.isTaskInCurrentSession(task)) {
      throw new Error(`Task not found: ${taskId}`)
    }

    const now = new Date().toISOString()

    // 解除 blockedBy 依赖
    for (const blockedByTaskId of task.blockedBy) {
      const blockedByTask = this.tasks.get(blockedByTaskId)
      if (blockedByTask) {
        blockedByTask.blocks = blockedByTask.blocks.filter(id => id !== taskId)
        blockedByTask.updatedAt = now
      }
    }

    // 解除 blocks 依赖
    for (const blockTaskId of task.blocks) {
      const blockTask = this.tasks.get(blockTaskId)
      if (blockTask) {
        blockTask.blockedBy = blockTask.blockedBy.filter(id => id !== taskId)
        blockTask.updatedAt = now
      }
    }

    // 从内存中删除
    this.tasks.delete(taskId)

    // 延迟持久化
    this.scheduleSave()

    // 发送消息到 Webview
    this.webviewManager?.sendTaskDeleted(taskId, task.sessionId)
  }

  /**
   * 清空所有任务
   */
  async clearAllTasks(): Promise<void> {
    const sessionId = this.getEffectiveSessionId()
    for (const [taskId, task] of this.tasks) {
      if (task.sessionId === sessionId) this.tasks.delete(taskId)
    }
    await this.saveImmediate()
  }

  /**
   * 验证状态转换是否合法
   *
   * 合法的状态转换：
   * - pending -> in_progress
   * - pending -> deleted
   * - in_progress -> completed
   * - in_progress -> pending (回退)
   * - in_progress -> deleted
   * - completed -> deleted
   * - deleted 不能转换到其他状态
   *
   * @param from - 原状态
   * @param to - 目标状态
   */
  private validateStatusTransition(from: TaskStatus, to: TaskStatus): void {
    if (from === to) {
      return
    }

    // deleted 状态不能转换
    if (from === 'deleted') {
      throw new Error('Cannot change status of a deleted task')
    }

    // 定义合法的转换
    const validTransitions: Record<TaskStatus, TaskStatus[]> = {
      pending: ['in_progress', 'deleted'],
      in_progress: ['completed', 'pending', 'deleted'],
      // 完成复核发现未满足用户要求时，允许退回继续修复。
      completed: ['in_progress', 'deleted'],
      deleted: [],
    }

    const allowed = validTransitions[from] || []
    if (!allowed.includes(to)) {
      throw new Error(`Invalid status transition: ${from} -> ${to}`)
    }
  }

  private findMissingCompletionEvidence(
    task: TaskItem,
    evidence: CompletionEvidence[] | undefined
  ): string[] {
    const requirementIds = task.requirementIds || []
    if (!requirementIds.length) return []

    const covered = new Set(
      (evidence || [])
        .filter(item => item.summary.trim().length > 0)
        .map(item => item.requirementId)
    )
    return requirementIds.filter(id => !covered.has(id))
  }

  /**
   * 延迟持久化
   *
   * 使用 debounce 策略，避免频繁写入文件
   */
  private scheduleSave(): void {
    const sessionId = this.getEffectiveSessionId()
    if (!sessionId) return
    const existing = this.saveTimers.get(sessionId)
    if (existing) clearTimeout(existing)

    const timer = setTimeout(() => {
      this.saveTimers.delete(sessionId)
      void this.runInSession(sessionId, () => this.saveImmediate())
    }, this.SAVE_DELAY)
    this.saveTimers.set(sessionId, timer)
  }

  /**
   * 立即持久化
   */
  private async saveImmediate(): Promise<void> {
    const taskStore = this.getCurrentTaskStore()
    const sessionId = this.getEffectiveSessionId()
    if (!taskStore) {
      console.warn('Cannot save tasks: no current session')
      return
    }

    try {
      const tasks = Array.from(this.tasks.values()).filter(task => task.sessionId === sessionId)
      await taskStore.saveTasks(tasks)
      await this.workspaceState.update('tasks', {
        tasks,
        lastUpdated: new Date().toISOString(),
      } satisfies TaskList)
    } catch (error) {
      console.error('Failed to save tasks:', error)
    }
  }

  /**
   * 销毁服务
   *
   * 清理定时器，立即持久化
   */
  async dispose(): Promise<void> {
    const sessionIds = Array.from(this.saveTimers.keys())
    for (const timer of this.saveTimers.values()) clearTimeout(timer)
    this.saveTimers.clear()
    await Promise.all(
      sessionIds.map(sessionId => this.runInSession(sessionId, () => this.saveImmediate()))
    )
  }
}
