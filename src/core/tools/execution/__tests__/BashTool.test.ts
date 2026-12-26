import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import type { AgentServerEvent } from '../../../../types/messages'
import { BashTool } from '../BashTool'
import { ToolExecutor } from '../ToolExecutor'

async function setup(context: TestContext, script: string) {
  const tempDir = path.resolve(os.tmpdir())
  const workspace = await mkdtemp(path.join(tempDir, 'evancod-bash-'))
  assert.equal(path.dirname(workspace), tempDir)
  context.after(() => rm(workspace, { recursive: true, force: true }))
  await writeFile(path.join(workspace, 'mutate.cjs'), script)
  const bash = new BashTool(workspace)
  const events: AgentServerEvent[] = []
  let onChanges: (event: Extract<AgentServerEvent, { type: 'tool_file_changes' }>) => void
  const changes = new Promise<Extract<AgentServerEvent, { type: 'tool_file_changes' }>>(resolve => {
    onChanges = resolve
  })
  const executor = new ToolExecutor([bash], bash, workspace, {
    requestPermission: async () => ({ approved: true }),
    requestInteraction: async () => ({ approved: true }),
    emitEvent: event => {
      events.push(event)
      if (event.type === 'tool_file_changes') onChanges(event)
    },
    notifyTaskListChange: () => undefined,
  })
  const run = (background = false) => executor.runToolUse({
    id: 'shell', name: 'bash', input: { command: 'node mutate.cjs', run_in_background: background },
  })
  return { workspace, events, changes, run }
}

test('records all shell file changes before returning, even when the command exits with an error', async context => {
  const { workspace, events, changes, run } = await setup(context, `
    const fs = require('node:fs')
    for (let i = 1; i <= 11; i++) fs.writeFileSync('edit-' + i + '.vue', 'new')
    fs.writeFileSync('added.vue', 'new')
    fs.writeFileSync('ignored.vue', 'new')
    fs.writeFileSync('.git/index', 'internal')
    fs.unlinkSync('deleted.vue')
    process.exitCode = 7
  `)
  await mkdir(path.join(workspace, '.git'))
  await writeFile(path.join(workspace, '.gitignore'), 'ignored.vue\n')
  await writeFile(path.join(workspace, 'deleted.vue'), 'old')
  await writeFile(path.join(workspace, 'already-dirty.vue'), 'keep')
  const edits = Array.from({ length: 11 }, (_, index) => `edit-${index + 1}.vue`)
  await Promise.all(edits.map(name => writeFile(path.join(workspace, name), 'old')))

  const result = await run()
  assert.equal(result.isError, true)
  assert.deepEqual(events.slice(-2).map(event => event.type), ['tool_file_changes', 'tool_result'])
  const { changes: files, toolUseId } = await changes
  assert.equal(toolUseId, 'shell')
  assert.deepEqual(new Map(files.map(file => [path.basename(file.path), file.kind])), new Map([
    ...edits.map(name => [name, 'edited'] as const),
    ['deleted.vue', 'deleted'],
    ['added.vue', 'created'],
    ['ignored.vue', 'created'],
  ]))
})

test('reports background shell changes after its launch result in a non-Git directory', { timeout: 10000 }, async context => {
  const { workspace, events, changes, run } = await setup(context, `
    require('node:fs').writeFileSync('created.vue', 'new')
  `)
  const result = await run(true)
  assert.equal(result.isError, false)
  assert.equal(events.some(event => event.type === 'tool_file_changes'), false)
  assert.deepEqual((await changes).changes, [
    { path: path.join(workspace, 'created.vue'), kind: 'created' },
  ])
})
