import { startConnections } from './connections.js'
import { listProjects, syncFile, syncProject } from './project-sync.js'

export {
  closeBroker,
  executeOnNode,
  handleBrokerUpgrade,
  isNodeConnected,
  listNodes,
  localExecutionSelection,
  localExecutionState,
  preferredNode,
  requestFilesystem,
  sendFilesystemFrame,
  setBrokerToken,
  streamFilesystemRead,
} from './connections.js'

export { remoteEditOnNode, remoteListOnNode, remoteReadOnNode, remoteWriteOnNode } from './remote-files.js'

let configuredSourceRoot

export function startBroker({ sourceRoot = process.env.WHIM_DSH_SOURCE_ROOT, token = process.env.WHIM_DSH_TOKEN || '' } = {}) {
  configuredSourceRoot = sourceRoot
  return startConnections(token)
}

export function listProjectFolders() {
  return listProjects(configuredSourceRoot)
}

export function syncFileOnNode(node, project, relative) {
  return syncFile(configuredSourceRoot, node, project, relative)
}

export function syncProjectOnNode(node, project) {
  return syncProject(configuredSourceRoot, node, project)
}
