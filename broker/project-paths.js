import path from 'node:path'

/** @param {unknown} name */
export function validFolderName(name) {
  return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\') && !name.includes(':')
}

/** Lexical containment for paths on the host. Callers resolve symlinks separately.
 * @param {string} root
 * @param {string} candidate
 */
export function isWithinDirectory(root, candidate) {
  const rel = path.relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/** Only a session workspace or a verified source project may name an agent project.
 * An ambient process cwd is not a user project, even if it has a valid basename.
 * @param {string | undefined} sessionWorkspace
 * @param {boolean} sourceRootConfigured
 * @param {boolean} sourceProjectVerified
 */
export function canInferAgentProject(sessionWorkspace, sourceRootConfigured, sourceProjectVerified) {
  return sourceRootConfigured ? sourceProjectVerified : !!sessionWorkspace?.trim()
}

export function validateRemotePath(project, relative, allowRoot = false) {
  if (!validFolderName(project)) throw new Error('project must be one folder name')
  if (allowRoot && (relative === undefined || relative === '' || relative === '.')) return ''
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || relative.includes(':') || relative.startsWith('/')) {
    throw new Error('path must be a relative path inside the selected project')
  }
  const segments = relative.split('/')
  if (segments.some(part => !part || part === '.' || part === '..')) throw new Error('path must not contain empty, "." or ".." segments')
  return relative
}
