export interface ScreenshotRef {
  id: string
  label: string
  step: number
  mime: 'image/png'
  width: number
  height: number
  failure?: boolean
  /** 诊断图仅在工具详情中展示。相同场景保留最近一次有效截图。 */
  presentation?: 'diagnostic' | 'result'
  scene?: string
  fingerprint?: string
  repeated?: boolean
}

export interface ContentBlock {
  type: 'text' | 'image'
  text?: string
  source?: {
    type: 'base64'
    media_type: string
    data: string
  }
}

/** 工具结果的用户可见语义。isError 仅表示工具没有成功，不再承担展示等级。 */
export type ToolOutcome =
  | 'success'
  | 'no_match'
  | 'no_change'
  | 'rejected'
  | 'cancelled'
  | 'retryable_error'
  | 'error'

export interface AttachmentContext {
  path: string
  name: string
  mime?: string
  kind: 'text' | 'image' | 'binary'
  text?: string
  base64?: string
  size: number
  truncated?: boolean
  tokenEstimate?: number
  inline?: boolean
}

export interface InlineMessageSegment {
  type: 'text' | 'file' | 'skill' | 'pasted_text'
  text?: string
  path?: string
  name?: string
  description?: string
}

export interface RequestReference {
  id: string
  path: string
  name: string
  sourceSegmentIndex: number
}

/** 保留整条用户原始指令，避免二次提取时改写或遗漏明确要求。 */
export interface RequestRequirement {
  id: string
  sourceText: string
  strength: 'explicit'
  referenceIds: string[]
}

export interface RequestContext {
  id: string
  sourceMessageId: string
  rawContent: string
  references: RequestReference[]
  requirements: RequestRequirement[]
  status: 'active' | 'completed' | 'interrupted' | 'cancelled'
  createdAt: string
  updatedAt: string
}

export interface CompletionEvidence {
  requirementId: string
  summary: string
  refs?: string[]
}

export interface TaskCompletionReview {
  state: 'none' | 'reviewing' | 'passed' | 'failed'
  evidence?: CompletionEvidence[]
  issues?: string[]
  requestedAt?: string
  reviewedAt?: string
}

export interface RunState {
  id: string
  requestId: string
  status: 'running' | 'interrupted' | 'completed' | 'cancelled'
  activeTaskId?: string
  phase: 'planning' | 'implementing' | 'verifying' | 'reviewing'
  reason?: string
  retryable?: boolean
  updatedAt: number
}

export interface TokenUsage {
  /** 没有服务端 usage 时按历史消息估算，仅用于 UI 展示。 */
  estimated?: boolean
  /** 当前任务/会话累计的未缓存输入 Token（用于消耗统计） */
  inputTokens?: number
  /** 当前任务/会话累计的输出 Token（用于消耗统计） */
  outputTokens?: number
  /** 当前任务/会话累计的缓存命中输入 Token（用于消耗统计） */
  cacheReadTokens?: number
  /** 当前任务/会话累计的缓存写入输入 Token（用于消耗统计） */
  cacheWriteTokens?: number
  contextWindow?: number
  effectiveContextWindow?: number
  estimatedRemaining?: number
  /** 最后一次请求的完整 prompt Token（按 Provider 语义归一化，含缓存部分） */
  lastPromptTokens?: number
  /** 最后一次请求的输出 Token */
  lastOutputTokens?: number
  /** 最后一次请求命中的缓存输入 Token */
  lastCacheReadTokens?: number
  /** 最后一次请求写入缓存的输入 Token */
  lastCacheWriteTokens?: number
  /** 最后一次请求的 prompt + output Token */
  lastTotalTokens?: number
  /** 当前上下文估算（用于计算百分比，等于最后一次请求总量） */
  estimatedCurrentTokens?: number
  percentUsed?: number
  [key: string]: unknown
}

export interface BashRuntimeState {
  stdout: string
  stderr: string
  exitCode?: number | null
  status?: 'running' | 'completed' | 'error' | 'timeout' | 'cancelled'
  taskId?: string
}

export interface AgentTaskNotification {
  taskId: string
  toolUseId: string
  status: 'completed' | 'failed' | 'stopped'
  summary?: string
  result?: string
  outputFile?: string
  usage?: {
    totalTokens?: number
    toolUses?: number
    durationMs?: number
  }
  timestamp?: string
  description?: string
  error?: string
  cwd?: string
  isolation?: 'none' | 'worktree'
  worktreePath?: string
}

/**
 * 生成图片的引用数据。
 * - base64：仅运行时/展示使用，不写入会话持久化（体积大，且不应进入 LLM 上下文）。
 * - path：相对工作区的磁盘路径，持久化后据此读盘重显。
 */
export interface GeneratedImageRef {
  base64?: string
  path?: string
  mime: string
  name?: string
}

export interface WorkspaceFileChange {
  path: string
  kind: 'created' | 'edited' | 'deleted'
}

export type AgentTranscriptBlock =
  | {
      id: string
      type: 'user_text'
      steering?: boolean
      content: string
      timestamp: number
      attachments?: AttachmentContext[]
      inlineSegments?: InlineMessageSegment[]
    }
  | {
      id: string
      type: 'assistant_text'
      content: string
      timestamp: number
      model?: string
      phase?: 'commentary' | 'final'
      status?: 'streaming' | 'complete' | 'interrupted'
      endedAt?: number
    }
  | { id: string; type: 'thinking'; content: string; timestamp: number; endedAt?: number }
  | { id: string; type: 'stream_retry'; message: string; timestamp: number }
  | {
      id: string
      type: 'context_compaction'
      status: 'compacting' | 'completed' | 'failed'
      message: string
      timestamp: number
      automatic?: boolean
    }
  | {
      id: string
      type: 'image_generation'
      imageId: string
      timestamp: number
      isPending?: boolean
      prompt?: string
      /** 持久化时仅保留 path/mime/name，不含 base64 */
      image?: GeneratedImageRef
    }
  | {
      id: string
      type: 'tool_use'
      toolName: string
      toolUseId: string
      input: unknown
      timestamp: number
      isPending?: boolean
      partialInput?: string
      executionStatus?: 'completed' | 'failed' | 'cancelled'
      parentToolUseId?: string
      notification?: AgentTaskNotification
      bash?: BashRuntimeState
      workspaceFileChanges?: WorkspaceFileChange[]
    }
  | {
      id: string
      type: 'tool_result'
      screenshots?: ScreenshotRef[]
      toolUseId: string
      content: unknown
      isError: boolean
      outcome?: ToolOutcome
      timestamp: number
      parentToolUseId?: string
    }
  | {
      id: string
      type: 'permission_request'
      requestId: string
      toolName: string
      toolUseId?: string
      input: unknown
      description?: string
      /** 会话恢复时提示该请求曾在后台等待。 */
      deferred?: boolean
      requestedAt?: number
      timestamp: number
      expired?: boolean
      responseState?: 'pending' | 'approved' | 'denied' | 'cancelled' | 'expired'
    }
  | {
      id: string
      type: 'interaction_request'
      requestId: string
      toolName: string
      toolUseId?: string
      input: unknown
      description?: string
      /** 会话恢复时提示该请求曾在后台等待。 */
      deferred?: boolean
      requestedAt?: number
      timestamp: number
      responseState?: 'pending' | 'answered' | 'cancelled' | 'expired'
      responseAnswers?: unknown
    }

export interface Message {
  screenshots?: ScreenshotRef[]
  id: string
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  timestamp: number
  steering?: boolean
  /** 仅供模型运行时控制流程；会持久化以支持恢复，但不在 UI 展示。 */
  internal?: boolean
  /** 已发送的运行时快照，随历史持久化，恢复后只追加发生变化的状态。 */
  runtimeContext?: { key: string; digest: string }
  toolCalls?: ToolCall[]
  toolCallId?: string
  toolName?: string
  contentBlocks?: ContentBlock[]
  attachments?: AttachmentContext[]
  inlineSegments?: InlineMessageSegment[]
}

export interface ToolCall {
  id: string
  name: string
  input: any
  args?: any
  result?: any
  error?: string
  status?: 'pending' | 'running' | 'success' | 'error'
  startTime?: number
  endTime?: number
}

export interface CompactionRecord {
  version: 1
  id: string
  timestamp: number
  trigger: 'automatic' | 'manual' | 'context-overflow'
  providerId: string
  model: string
  promptVersion: string
  contextWindow: number
  beforeTokens: number
  afterTokens: number
  retainTokens: number
  protectedUserTokens: number
  sourceDigest: string
  replacementDigest: string
  sourceMessages: Message[]
  replacementMessages: Message[]
  summaryMessageId: string
  retainedMessageIds: string[]
  protectedUserMessageIds: string[]
  requestContext: { systemPrompt: string; tools: unknown[] }
}

export interface Session {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  messages: Message[]
  workDir: string
  transcript?: AgentTranscriptBlock[]
  agentTaskNotifications?: Record<string, AgentTaskNotification>
  runtimeConfig?: {
    model?: string
    effortLevel?: EffortLevel
    permissionMode?: PermissionMode
  }
  tokenUsage?: TokenUsage
  compactSummary?: string
  compactions?: CompactionRecord[]
  attachments?: AttachmentContext[]
  requestContexts?: RequestContext[]
  activeRun?: RunState
  // 性能优化：缓存消息数量，避免每次遍历计算
  messageCount?: number
}

export type ProviderType = 'anthropic' | 'bedrock' | 'vertex' | 'azure' | 'custom'
export type ProviderApiFormat = 'anthropic' | 'openai_chat' | 'openai_responses' | 'openai_image'
export type ProviderAuthStrategy =
  'api_key' | 'auth_token' | 'auth_token_empty_api_key' | 'dual_same_token' | 'dual_dummy'
export type ProviderRuntimeKind = 'anthropic_compatible' | 'openai_oauth'

export interface Provider {
  id: string
  name: string
  type: ProviderType
  presetId?: string
  apiFormat: ProviderApiFormat
  runtimeKind?: ProviderRuntimeKind
  authStrategy?: ProviderAuthStrategy
  baseUrl?: string
  apiKey: string
  models: {
    main: string
    sonnet: string
    opus: string
    haiku: string
  }
  autoCompactWindow?: number
  modelContextWindows?: Record<string, number>
  /**
   * 模型能力覆盖配置
   * 用于选择 Anthropic 推理参数形态，例如：{ "my-model": ["adaptive_thinking"] }
   * 旧的 thinking 条目保留兼容，但不再控制推理开关；开关由用户 effortLevel 决定。
   */
  modelCapabilities?: Record<string, string[]>
  createdAt: string
  source?: 'manual' | 'newapi-sync'
}

export interface ChatState {
  currentSessionId: string | null
  sessions: Session[]
  isStreaming: boolean
  currentModel: string
}

export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'
export type EffortLevel = 'low' | 'medium' | 'high' | 'max'

/**
 * 任务状态
 * - pending: 待开始
 * - in_progress: 进行中
 * - completed: 已完成
 * - deleted: 已删除
 */
export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted'

/**
 * 任务项
 * 用于 AI Agent 拆解复杂任务并追踪执行进度
 */
export interface TaskItem {
  /** 任务唯一标识 */
  id: string

  /** 所属会话 ID，用于将任务隔离到具体对话 */
  sessionId?: string

  /** 任务简短标题（祈使句形式，如 "创建用户认证模块"） */
  subject: string

  /** 任务详细描述 */
  description: string

  /** 任务当前状态 */
  status: TaskStatus

  /** 进行中时的现在进行时描述（如 "正在创建用户认证模块"），用于 UI 展示 */
  activeForm?: string

  /** 任务负责人（Agent 名称或用户） */
  owner?: string

  /** 此任务阻塞的其他任务 ID 列表（这些任务依赖当前任务完成） */
  blocks: string[]

  /** 阻塞此任务的其他任务 ID 列表（必须先完成这些任务才能开始当前任务） */
  blockedBy: string[]

  /** 创建时间（ISO 8601 格式） */
  createdAt: string

  /** 最后更新时间（ISO 8601 格式） */
  updatedAt: string

  /** 任意元数据，用于扩展 */
  metadata?: Record<string, any>

  /** 创建任务时自动继承，不能通过改写 description 静默删除。 */
  requestId?: string
  requirementIds?: string[]
  referenceIds?: string[]
  completion?: TaskCompletionReview
}

/**
 * 任务列表容器
 */
export interface TaskList {
  /** 所有任务 */
  tasks: TaskItem[]

  /** 最后更新时间 */
  lastUpdated: string
}
