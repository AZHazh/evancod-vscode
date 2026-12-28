import type { Plan } from '@/stores/plan'

export interface WorkspaceFileChange {
  path: string
  kind: 'created' | 'edited' | 'deleted'
}

export type ToolOutcome =
  | 'success'
  | 'no_match'
  | 'no_change'
  | 'rejected'
  | 'cancelled'
  | 'retryable_error'
  | 'error'

export interface SlashCommand {
  name: string
  description?: string
  argumentHint?: string
  command?: string
  desc?: string
  usage?: string
}

export interface WorkspaceReference {
  id: string
  type: 'file' | 'directory'
  name: string
  path: string
  relativePath: string
  startLine?: number
  endLine?: number
}

export type ComposerAttachment =
  | {
      id: string
      type: 'image'
      name: string
      mimeType: string
      size: number
      data?: string
      previewUrl?: string
      path?: string
    }
  | {
      id: string
      type: 'file'
      name: string
      mimeType?: string
      size?: number
      data?: string
      path?: string
    }

export interface FileSearchEntry {
  name: string
  path: string
  relativePath: string
  type: 'file' | 'directory'
}

export interface SkillEntry {
  name: string
  description: string
  trigger: string
  source: 'builtin' | 'global' | 'workspace'
}

export interface AgentDefinition {
  id: string
  name: string
  description: string
  systemPrompt: string
  modelTier?: 'main' | 'sonnet' | 'opus' | 'haiku'
  model?: string
  effortLevel?: 'low' | 'medium' | 'high' | 'max'
  enabledTools: string[]
  enabledSkills?: string[]
  readOnly: boolean
  permissionMode: 'default' | 'acceptEdits' | 'plan'
  maxIterations: number
  isolation: 'none' | 'worktree'
  defaultMode?: 'foreground' | 'background'
  enabled: boolean
  source: 'builtin' | 'global' | 'workspace'
}

export interface SessionListItem {
  id: string
  title: string
  workDir?: string
  projectRoot?: string
  createdAt: string
  modifiedAt: string
  messageCount: number
  /** 扩展进程中是否仍有该会话的 Agent 请求在执行。 */
  isRunning?: boolean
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

/**
 * 生成图片引用（与 extension 侧 GeneratedImageRef 保持一致）。
 * base64 仅运行时使用；path 用于持久化后读盘重显。
 */
export interface GeneratedImageRef {
  base64?: string
  path?: string
  mime: string
  name?: string
}

export interface ScreenshotRef {
  id: string
  label: string
  step: number
  mime: 'image/png'
  width: number
  height: number
  failure?: boolean
  presentation?: 'diagnostic' | 'result'
  scene?: string
  fingerprint?: string
  repeated?: boolean
}

export interface VerificationImageRequest {
  sessionId: string
  imageId: string
  requestId: string
  size: 'thumbnail' | 'original'
}

export interface Message {
  screenshots?: ScreenshotRef[]
  id: string
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  timestamp: number
  steering?: boolean
  internal?: boolean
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
  input?: any
  args?: any
  result?: any
  error?: string
  status: 'pending' | 'running' | 'success' | 'error'
  startTime?: number
  endTime?: number
}

export interface Session {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  messages: Message[]
  workDir: string
  transcript?: UIMessage[]
  agentTaskNotifications?: Record<string, AgentTaskNotification>
  runtimeConfig?: {
    model?: string
    effortLevel?: string
    permissionMode?: string
  }
  tokenUsage?: TokenUsage
  compactSummary?: string
  attachments?: AttachmentContext[]
  requestContexts?: RequestContext[]
  activeRun?: RunState
  /** 历史列表使用的轻量运行态，由 session.list 同步。 */
  isRunning?: boolean
  // 性能优化：缓存消息数量，避免每次遍历计算
  messageCount?: number
}

export interface UIAttachment {
  path: string
  name: string
  type?: string
}

export interface MessageSkill {
  name: string
  description?: string
  trigger?: string
}

export interface InlineMessageSegment {
  type: 'text' | 'file' | 'skill' | 'pasted_text'
  text?: string
  path?: string
  name?: string
  description?: string
  startLine?: number
  endLine?: number
}

export interface RequestReference {
  id: string
  path: string
  name: string
  sourceSegmentIndex: number
}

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

export type UIMessage =
  | {
      id: string
      type: 'user_text'
      steering?: boolean
      content: string
      timestamp: number
      attachments?: AttachmentContext[]
      skills?: MessageSkill[]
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
      type: 'tool_use'
      toolName: string
      toolUseId: string
      input: unknown
      timestamp: number
      isPending?: boolean
      partialInput?: string
      executionStatus?: 'completed' | 'failed' | 'cancelled'
      parentToolUseId?: string
      bash?: BashRuntimeState
      workspaceFileChanges?: WorkspaceFileChange[]
      notification?: AgentTaskNotification
      screenshots?: ScreenshotRef[]
      imagePreviews?: { src: string; name: string }[]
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
      deferred?: boolean
      requestedAt?: number
      responseState?: 'pending' | 'approved' | 'denied' | 'cancelled' | 'expired'
      timestamp: number
    }
  | {
      id: string
      type: 'interaction_request'
      requestId: string
      toolName: string
      toolUseId?: string
      input: unknown
      description?: string
      deferred?: boolean
      requestedAt?: number
      responseState?: 'pending' | 'answered' | 'cancelled' | 'expired'
      timestamp: number
      responseAnswers?: unknown
    }
  | {
      id: string
      type: 'plan_approval'
      plan: Plan
      timestamp: number
    }
  | {
      id: string
      type: 'image_generation'
      imageId: string
      timestamp: number
      isPending?: boolean
      prompt?: string
      image?: GeneratedImageRef
    }

export type BashStatus = 'running' | 'completed' | 'error' | 'timeout' | 'cancelled'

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

/** 扩展端下发的会话级子 Agent 展示状态。 */
export interface SessionAgentInfo {
  id: string
  sessionId: string
  type: string
  description: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  startTime: string | number
  endTime?: string | number
  duration?: number
  summary?: string
  fullOutput?: string
  error?: string
  toolUseId?: string
  outputFile?: string
  mode?: 'foreground' | 'background'
  isolation?: 'none' | 'worktree'
  cwd?: string
}

/** 切换会话时恢复 Agent 列表和权限/交互卡片的快照。 */
export interface SessionAgentRuntimeSnapshot {
  sessionId: string
  agents: SessionAgentInfo[]
  /** 包含仍在等待，以及用户离开期间已超时或取消的请求。 */
  pendingEvents: Array<
    Extract<AgentServerEvent, { type: 'permission_request' | 'interaction_request' }>
  >
}

export interface BashRuntimeState {
  stdout: string
  stderr: string
  exitCode?: number | null
  status?: BashStatus
  taskId?: string
}

export interface PermissionResponse {
  requestId: string
  approved: boolean
  reason?: string
  updatedInput?: unknown
}

export type AgentServerEvent =
  | { type: 'user_input'; message: Message }
  | {
      type: 'content_start'
      blockType: 'text' | 'tool_use'
      toolName?: string
      toolUseId?: string
      parentToolUseId?: string
    }
  | { type: 'content_delta'; text?: string; toolInput?: string; itemId?: string }
  | { type: 'content_discard'; itemId?: string }
  | { type: 'stream_retry'; message: string; id?: string; timestamp?: number }
  | {
      type: 'tool_use_complete'
      toolName: string
      toolUseId: string
      input: unknown
      parentToolUseId?: string
    }
  | {
      type: 'tool_result'
      screenshots?: ScreenshotRef[]
      toolUseId: string
      content: unknown
      isError: boolean
      outcome?: ToolOutcome
      parentToolUseId?: string
    }
  | { type: 'tool_file_changes'; toolUseId: string; changes: WorkspaceFileChange[] }
  | {
      type: 'permission_request'
      requestId: string
      toolName: string
      toolUseId?: string
      input: unknown
      description?: string
      deferred?: boolean
      requestedAt?: number
      responseState?: 'pending' | 'approved' | 'denied' | 'cancelled' | 'expired'
    }
  | {
      type: 'permission_response'
      requestId: string
      approved: boolean
      reason?: string
      updatedInput?: unknown
      rule?: 'once' | 'always'
    }
  | {
      type: 'interaction_request'
      requestId: string
      toolName: string
      toolUseId?: string
      input: unknown
      description?: string
      deferred?: boolean
      requestedAt?: number
      responseState?: 'pending' | 'answered' | 'cancelled' | 'expired'
    }
  | { type: 'thinking'; text: string; blockId?: string }
  | {
      type: 'image_generation'
      imageId: string
      phase: 'start' | 'complete'
      prompt?: string
      image?: GeneratedImageRef
    }
  | {
      type: 'message_complete'
      usage?: unknown
      terminationReason?: string
      completed?: boolean
    }
  | { type: 'context_usage'; usage: TokenUsage }
  | { type: 'status'; state: string; verb?: string }
  | {
      type: 'system_notification'
      subtype:
        | 'task_started'
        | 'task_progress'
        | 'task_notification'
        | 'compact_started'
        | 'compact_complete'
        | 'runtime_notice'
      message?: string
      data?: AgentTaskNotification | Record<string, unknown>
    }
  | {
      type: 'bash_output'
      toolUseId: string
      stream: 'stdout' | 'stderr'
      text: string
      taskId?: string
    }
  | {
      type: 'bash_status'
      toolUseId: string
      status: BashStatus
      exitCode?: number | null
      taskId?: string
    }

export interface PermissionRequest {
  requestId: string
  toolName: string
  toolUseId?: string
  input: unknown
  description?: string
}

export interface TokenUsage {
  estimated?: boolean
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  contextWindow?: number
  effectiveContextWindow?: number
  estimatedRemaining?: number
  lastPromptTokens?: number
  lastOutputTokens?: number
  lastCacheReadTokens?: number
  lastCacheWriteTokens?: number
  lastTotalTokens?: number
  estimatedCurrentTokens?: number
  percentUsed?: number
  [key: string]: unknown
}
