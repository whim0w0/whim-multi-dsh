import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  executeOnNode,
  listNodes,
  listProjectFolders,
  remoteEditOnNode,
  remoteListOnNode,
  remoteReadOnNode,
  remoteWriteOnNode,
  syncProjectOnNode,
} from '../broker/server.js'

const textOutput = {
  schema: { type: 'string' as const },
  render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
}

const nodeParameter = { type: 'string', description: 'Remote node id; omitted when 本地执行 is enabled in the connected browser' } as const
const fileProjectParameter = { type: 'string', required: true, description: 'Exact current DSH project folder name under the agent data root' } as const
const filePathParameter = { type: 'string', required: true, description: 'File path relative to the project folder' } as const

export function registerRemoteTools(tools: Context['tools']) {
  tools.register(defineTool({
    name: 'whim_remote_nodes',
    description: 'List remote execution nodes connected to whim-multi-dsh.',
    parameters: {},
    output: textOutput,
    async execute() {
      return JSON.stringify(listNodes())
    },
  }))

  tools.register(defineTool({
    name: 'whim_remote_projects',
    description: 'List candidate project folders under WHIM_DSH_SOURCE_ROOT on A. Inspect this before syncing when deciding which project folder matches the current task; choose one relevant folder, never sync every candidate.',
    parameters: {},
    output: textOutput,
    async execute() {
      return JSON.stringify(await listProjectFolders())
    },
  }))

  tools.register(defineTool({
    name: 'whim_remote_sync',
    description: 'Synchronize exactly one selected project folder from A to the selected remote node. First inspect whim_remote_projects, choose only the folder relevant to the task, and sync that project name. Files are copied into data/<project> on the execution agent; unchanged files are skipped, symlinks are ignored, and files absent on A are preserved on the agent. If the DSH browser has 本地执行 enabled, it uses that selected node; otherwise provide a node id from whim_remote_nodes.',
    parameters: {
      node: nodeParameter,
      project: { type: 'string', required: true, description: 'Exact name of one candidate project folder returned by whim_remote_projects' },
    },
    output: textOutput,
    async execute(args) {
      return JSON.stringify(await syncProjectOnNode(args.node, args.project))
    },
  }))

  tools.register(defineTool({
    name: 'whim_remote_shell',
    description: 'Run a shell command on a connected remote computer. project must be the folder name of the current DSH project and match a direct subfolder under the agent data root. If the task needs A-side project files on the execution agent, first inspect whim_remote_projects and call whim_remote_sync for only the relevant project. If the DSH browser has 本地执行 enabled, the command uses its selected node; otherwise provide a node id from whim_remote_nodes.',
    parameters: {
      node: nodeParameter,
      project: { type: 'string', required: true, description: 'Folder name of the current DSH project; must exactly match a folder under the agent data root' },
      command: { type: 'string', required: true, description: 'Shell command' },
      workdir: { type: 'string', description: 'Optional directory relative to the selected project folder' },
      timeoutMs: { type: 'number', description: 'Timeout in milliseconds, max 600000' },
    },
    output: textOutput,
    async execute(args) {
      const timeout = Math.max(1000, Math.min(Number(args.timeoutMs) || 120000, 600000))
      return JSON.stringify(await executeOnNode(args.node, args.project, args.command, args.workdir, timeout))
    },
  }))

  tools.register(defineTool({
    name: 'whim_remote_list',
    description: 'List files and directories directly on the selected execution agent, inside the named DSH project. path is relative to that project and defaults to its root. Does not depend on WHIM_DSH_SOURCE_ROOT or remote_sync.',
    parameters: {
      node: nodeParameter,
      project: fileProjectParameter,
      path: { type: 'string', description: 'Directory path relative to the project; defaults to .' },
    },
    output: textOutput,
    async execute(args) {
      return JSON.stringify(await remoteListOnNode(args.node, args.project, args.path))
    },
  }))

  tools.register(defineTool({
    name: 'whim_remote_read',
    description: 'Read a UTF-8 text file directly from the execution agent, inside the named DSH project. path is relative to that project. Defaults to a 1 MiB limit; maxBytes can raise it up to 8 MiB. Does not depend on WHIM_DSH_SOURCE_ROOT or remote_sync.',
    parameters: {
      node: nodeParameter,
      project: fileProjectParameter,
      path: filePathParameter,
      maxBytes: { type: 'number', description: 'Maximum bytes to read, default 1048576 and capped at 8388608' },
    },
    output: textOutput,
    async execute(args) {
      return JSON.stringify(await remoteReadOnNode(args.node, args.project, args.path, args.maxBytes))
    },
  }))

  tools.register(defineTool({
    name: 'whim_remote_write',
    description: 'Create or replace a UTF-8 text file directly on the execution agent, inside the named DSH project. New files are created by default; existing files are never overwritten unless overwrite=true. Content is limited to 8 MiB. Does not depend on WHIM_DSH_SOURCE_ROOT or remote_sync.',
    parameters: {
      node: nodeParameter,
      project: fileProjectParameter,
      path: filePathParameter,
      content: { type: 'string', required: true, description: 'Complete UTF-8 text content to write' },
      overwrite: { type: 'boolean', description: 'Set true only when replacing an existing file is intended' },
    },
    output: textOutput,
    async execute(args) {
      return JSON.stringify(await remoteWriteOnNode(args.node, args.project, args.path, args.content, args.overwrite))
    },
  }))

  tools.register(defineTool({
    name: 'whim_remote_edit',
    description: 'Edit a UTF-8 text file directly on the execution agent by replacing an exact oldString with newString. The write is rejected if the file changed during editing. If oldString occurs more than once, set replaceAll=true to replace all occurrences. Read limit defaults to 1 MiB and maxBytes is capped at 8 MiB. Does not depend on WHIM_DSH_SOURCE_ROOT or remote_sync.',
    parameters: {
      node: nodeParameter,
      project: fileProjectParameter,
      path: filePathParameter,
      oldString: { type: 'string', required: true, description: 'Non-empty exact text to replace' },
      newString: { type: 'string', required: true, description: 'Replacement text; an empty string deletes the matched text' },
      replaceAll: { type: 'boolean', description: 'Replace every match; otherwise a repeated oldString is an error' },
      maxBytes: { type: 'number', description: 'Maximum file bytes to read, default 1048576 and capped at 8388608' },
    },
    output: textOutput,
    async execute(args) {
      return JSON.stringify(await remoteEditOnNode(args.node, args.project, args.path, args.oldString, args.newString, args.replaceAll, args.maxBytes))
    },
  }))
}
