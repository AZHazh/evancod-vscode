/**
 * VSCode Evancod Extension 入口文件
 *
 * 职责：
 * 1. 插件生命周期管理（activate/deactivate）
 * 2. 服务初始化和依赖注入
 * 3. 命令注册
 * 4. 资源清理
 *
 * 设计模式：依赖注入 + 服务定位器
 */

import * as vscode from 'vscode'
import { ChatService } from './services/chat/ChatService'
import { WebviewManager } from './services/webview/WebviewManager'
import { ProviderService } from './services/provider/ProviderService'
import { StatusBarService } from './services/ui/StatusBarService'
import { TaskManager } from './services/task/TaskManager'
import { PlanModeManager } from './services/plan/PlanModeManager'
import { AgentCoordinator } from './services/agent/AgentCoordinator'
import { MCPConnectionManager } from './services/mcp/MCPConnectionManager'
import { SkillManager } from './services/skill/SkillManager'
import { MemoryManager } from './services/memory/MemoryManager'
import { VSCodeStorageAdapter } from './adapters/StorageAdapter'
import { createBuiltinToolRegistry } from './core/tools/registry/BuiltinToolRegistry'
import { createBuiltinAgentRegistry } from './services/agent/AgentRegistry'
import { ToolProfileService } from './services/tools/ToolProfileService'
import { AgentDefinitionStore } from './services/agent/AgentDefinitionStore'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  initializePerformanceLogger,
  performanceLog,
  performanceMeasure,
} from './utils/performanceLogger'

// 使用模块级变量（而非全局变量）保存服务实例
// 这样可以保证作用域隔离，且通过 ExtensionContext 管理生命周期
let chatService: ChatService
let webviewManager: WebviewManager
let providerService: ProviderService
let statusBarService: StatusBarService
let taskManager: TaskManager
let planModeManager: PlanModeManager
let agentCoordinator: AgentCoordinator
let mcpManager: MCPConnectionManager
let skillManager: SkillManager
let memoryManager: MemoryManager
let toolProfileService: ToolProfileService
let agentDefinitionStore: AgentDefinitionStore

/**
 * 插件激活入口
 * VSCode 会在以下情况调用此函数：
 * - 用户执行插件命令
 * - 满足 activationEvents 条件（onStartupFinished）
 *
 * @param context - VSCode 扩展上下文，用于注册资源和订阅事件
 */
export async function activate(context: vscode.ExtensionContext) {
  console.log(`Evancod ${context.extension.packageJSON.version} activated`)
  const isDevelopment = context.extensionMode === vscode.ExtensionMode.Development
  const logPath = initializePerformanceLogger(
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    isDevelopment
  )
  performanceLog('extension.activate.start', { logPath })

  /**
   * 先注册命令，再初始化服务。
   * 如果服务初始化失败，命令仍然存在，并会提示具体错误，而不是 command not found。
   */
  context.subscriptions.push(
    vscode.commands.registerCommand('evancod.openChat', () => {
      if (!webviewManager) {
        vscode.window.showErrorMessage('Evancod 尚未初始化完成，请查看 Debug Console 中的错误。')
        return
      }
      webviewManager.show()
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand('evancod.newSession', async () => {
      if (!chatService || !webviewManager) {
        vscode.window.showErrorMessage('Evancod 尚未初始化完成，请查看 Debug Console 中的错误。')
        return
      }
      await chatService.createNewSession()
      webviewManager.show({ createFreshSessionOnOpen: false })
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand('evancod.syncNewApi', () => {
      if (!webviewManager) {
        vscode.window.showErrorMessage('Evancod 尚未初始化完成，请查看 Debug Console 中的错误。')
        return
      }
      webviewManager.startNewApiSync()
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand('evancod.pickFiles', async () => {
      console.log('[Extension] evancod.pickFiles command called')

      try {
        console.log('[Extension] Calling showOpenDialog...')
        const files = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          // 附件处理链路按文件读取；允许选择目录会让 Windows 原生对话框进入目录选择模式。
          canSelectFolders: false,
          canSelectMany: true,
          openLabel: '添加到上下文',
          title: '选择要添加到 Evancod 上下文的文件或图片',
          defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
        })

        console.log('[Extension] showOpenDialog returned:', files)

        if (webviewManager && files?.length) {
          webviewManager.handlePickedFiles(files)
        } else {
          console.log('[Extension] No files selected or webviewManager not available')
        }
      } catch (error) {
        console.error('[Extension] Error in pickFiles:', error)
        vscode.window.showErrorMessage(`文件选择失败: ${error}`)
      }
    })
  )

  // 从资源管理器添加文件到对话框
  context.subscriptions.push(
    vscode.commands.registerCommand('evancod.addFileToChat', async (uri: vscode.Uri) => {
      if (!webviewManager) {
        vscode.window.showErrorMessage('Evancod 尚未初始化完成，请查看 Debug Console 中的错误。')
        return
      }

      // 打开聊天面板（如果未打开）
      webviewManager.show()

      // 添加文件到输入框（等待 webview 准备就绪）
      await webviewManager.handlePickedFiles([uri])
    })
  )

  // 从编辑器添加选中内容到对话框
  context.subscriptions.push(
    vscode.commands.registerCommand('evancod.addSelectionToChat', async () => {
      if (!webviewManager) {
        vscode.window.showErrorMessage('Evancod 尚未初始化完成，请查看 Debug Console 中的错误。')
        return
      }

      const editor = vscode.window.activeTextEditor
      if (!editor || editor.selection.isEmpty) {
        return
      }

      const document = editor.document
      const selection = editor.selection
      const selectedText = document.getText(selection)

      // 打开聊天面板（如果未打开）
      webviewManager.show()

      // 发送选中的代码片段（等待 webview 准备就绪）
      await webviewManager.handleCodeSelection({
        path: document.uri.fsPath,
        name: path.basename(document.uri.fsPath),
        startLine: selection.start.line + 1, // VSCode 行号从 0 开始，显示时从 1 开始
        endLine: selection.end.line + 1,
        content: selectedText,
      })
    })
  )

  try {
    // 只在激活关键路径加载 Provider 和 Task；其余重量级服务在扩展可用后后台初始化，
    // 避免多个文件扫描/解析任务同时争用 Extension Host 的事件循环。
    providerService = new ProviderService(context)
    taskManager = new TaskManager(context)
    planModeManager = new PlanModeManager(context)
    const toolRegistry = createBuiltinToolRegistry()
    toolProfileService = new ToolProfileService(new VSCodeStorageAdapter(context), toolRegistry)
    const agentRegistry = createBuiltinAgentRegistry()
    agentDefinitionStore = new AgentDefinitionStore(
      agentRegistry,
      path.join(os.homedir(), '.evancod', 'agents'),
      vscode.workspace.workspaceFolders?.[0]
        ? path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, '.evancod', 'agents')
        : undefined
    )
    await performanceMeasure('startup.agentRegistry.load', () => agentDefinitionStore.initialize())
    agentCoordinator = new AgentCoordinator(context, {
      agentRegistry,
      toolProfileService,
    })
    mcpManager = new MCPConnectionManager(context, toolRegistry)
    skillManager = new SkillManager(context)
    memoryManager = new MemoryManager(context)
    await performanceMeasure('startup.provider.initialize', () => providerService.initialize())
    await performanceMeasure('startup.task.load', () => taskManager.load())

    // 初始化聊天服务（传入所有服务）
    chatService = new ChatService(
      context,
      providerService,
      taskManager,
      planModeManager,
      agentCoordinator,
      mcpManager,
      skillManager,
      memoryManager,
      toolProfileService
    )
    await performanceMeasure('startup.chat.initialize', () => chatService.initialize())

    // 初始化 Webview 管理器（传入所有需要的服务）
    webviewManager = new WebviewManager(
      context,
      chatService,
      providerService,
      taskManager,
      planModeManager,
      agentCoordinator,
      toolProfileService,
      agentDefinitionStore
    )

    context.subscriptions.push(
      vscode.window.registerWebviewViewProvider('evancod.chatView', webviewManager, {
        webviewOptions: {
          retainContextWhenHidden: true,
        },
      })
    )

    // 将 WebviewManager 注入到服务中（反向依赖注入）
    taskManager.setWebviewManager(webviewManager)
    planModeManager.setWebviewManager(webviewManager)
    agentCoordinator.setWebviewManager(webviewManager)
    agentCoordinator.setSharedServices({
      taskManager,
      planModeManager,
      mcpManager,
      skillManager,
      memoryManager,
      onTaskListChange: () => taskManager.notifyTaskList(),
      getPermissionMode: () => chatService.getRuntimeState().permissionMode,
    })
    await performanceMeasure('startup.agent.restorePersistedTasks', () =>
      agentCoordinator.restorePersistedTasks()
    )

    // 初始化状态栏服务
    statusBarService = new StatusBarService(context, providerService)
    statusBarService.show()

    console.log('Evancod services initialized')
    performanceLog('extension.activate.complete')

    // 后台初始化不阻塞激活完成；各服务内部已有错误隔离，单项失败不影响扩展可用。
    void Promise.resolve()
      .then(() => performanceMeasure('startup.mcp.initialize', () => mcpManager.initialize()))
      .then(() => performanceMeasure('startup.skill.initialize', () => skillManager.initialize()))
      .then(() => performanceMeasure('startup.memory.initialize', () => memoryManager.initialize()))
      .catch(error => {
        performanceLog('startup.background.error', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('Evancod initialization failed:', error)
    vscode.window.showErrorMessage(`Evancod 初始化失败：${message}`)
  }
}

/**
 * 插件停用清理
 * VSCode 会在以下情况调用此函数：
 * - 用户禁用插件
 * - VSCode 关闭
 * - 插件重新加载
 *
 * 注意：通过 context.subscriptions 注册的资源会自动清理
 * 这里只需要处理特殊的清理逻辑
 */
export async function deactivate() {
  console.log('Evancod extension is deactivated')

  // 清理 TaskManager
  if (taskManager) {
    taskManager.dispose()
  }

  // 清理 PlanModeManager
  if (planModeManager) {
    planModeManager.dispose()
  }

  // 清理 AgentCoordinator
  if (agentCoordinator) {
    agentCoordinator.dispose()
  }

  // 清理 MCPConnectionManager
  if (mcpManager) {
    mcpManager.dispose()
  }

  // 清理 SkillManager
  if (skillManager) {
    skillManager.dispose()
  }

  // 清理 MemoryManager
  if (memoryManager) {
    memoryManager.dispose()
  }

  if (chatService) {
    try {
      await chatService.flush()
    } finally {
      chatService.dispose()
    }
  }

  // TODO: 关闭打开的连接
}
