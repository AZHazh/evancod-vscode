import * as fs from 'fs/promises'
import * as path from 'path'
import { Tool, type ToolResult } from '../base/Tool'

/** 仅允许读取本会话的归档，不扩大 read_file 的工作区权限。 */
export class ReadToolResultTool extends Tool {
  name = 'read_tool_result'
  readonly isConcurrencySafe = true
  description = '按字符 offset/limit 分段读取本会话已归档的完整工具结果。'
  parameters = {
    archive_id: { type: 'string' as const, description: '工具预览提供的 archive_id' },
    offset: { type: 'number' as const, description: '从 0 开始的字符偏移，默认 0' },
    limit: { type: 'number' as const, description: '最多读取的字符数，默认 6000，上限 8000' },
  }

  constructor(private archiveDirectory: string) { super() }

  getDefinition() {
    return { name: this.name, description: this.description,
      input_schema: { type: 'object' as const, properties: this.parameters, required: ['archive_id'] } }
  }

  async execute(input: { archive_id: string; offset?: number; limit?: number }): Promise<ToolResult> {
    if (!/^[a-zA-Z0-9._-]+-[a-f0-9]{16}\.txt$/.test(input.archive_id) ||
        !Number.isSafeInteger(input.offset ?? 0) || (input.offset ?? 0) < 0 ||
        !Number.isSafeInteger(input.limit ?? 6000) || (input.limit ?? 6000) < 1) {
      return { success: false, content: '归档 ID 或读取范围无效' }
    }
    try {
      const file = path.join(this.archiveDirectory, input.archive_id)
      const root = await fs.realpath(this.archiveDirectory)
      const actual = await fs.realpath(file)
      if (path.dirname(actual) !== root) throw new Error('归档路径越界')
      const content = await fs.readFile(actual, 'utf8')
      const offset = input.offset ?? 0
      const end = Math.min(content.length, offset + Math.min(input.limit ?? 6000, 8000))
      return { success: true, content: `字符 ${offset}-${end} / ${content.length}\n${content.slice(offset, end)}` }
    } catch (error) {
      return { success: false, content: `读取工具归档失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }
}
