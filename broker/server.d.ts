import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { WebSocketServer } from 'ws'
export function startBroker(options?: { sourceRoot?: string; token?: string }): WebSocketServer
export function handleBrokerUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void
export function setBrokerToken(token: string): void
export function closeBroker(): void
export function listNodes(): string[]
export function preferredNode(): string | undefined
export function localExecutionSelection(): string | undefined
export function localExecutionState(): { enabled: boolean; node: string; connected: boolean }
export function isNodeConnected(node: string): boolean
export function requestFilesystem(node: string, type: string, expected: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, any>>
export function sendFilesystemFrame(node: string, payload: Record<string, unknown>): Promise<void>
export function streamFilesystemRead(node: string, payload: Record<string, unknown>, signal?: AbortSignal): AsyncIterable<Uint8Array>
export function syncFileOnNode(node: string, project: string, relative: string): Promise<{ node: string; project: string; path: string; missing?: boolean; skipped?: boolean; reason?: string; bytes?: number }>
export function listProjectFolders(): Promise<Array<{ project: string; entries: string[]; omittedEntries: number }>>
export function syncProjectOnNode(node: string | undefined, project: string): Promise<{
  node: string
  project: string
  files: number
  transferredFiles: number
  skippedFiles: number
  bytes: number
  deletedOnTarget: number
}>
export function executeOnNode(node: string | undefined, project: string, command: string, workdir: string | undefined, timeoutMs: number): Promise<{
  exitCode: number | null
  signal?: string | null
  stdout: string
  stderr: string
  cwd?: string
  truncated?: boolean
  timedOut?: boolean
}>
export function remoteListOnNode(node: string | undefined, project: string, path?: string): Promise<{ node: string; project: string; path: string; entries: Array<{ name: string; type: string; path: string; version?: string; size?: number }> }>
export function remoteReadOnNode(node: string | undefined, project: string, path: string, maxBytes?: number): Promise<{ node: string; project: string; path: string; bytes: number; version: string; content: string }>
export function remoteWriteOnNode(node: string | undefined, project: string, path: string, content: string, overwrite?: boolean): Promise<{ node: string; project: string; path: string; bytes: number; write?: { operation: string; version: string } }>
export function remoteEditOnNode(node: string | undefined, project: string, path: string, oldString: string, newString: string, replaceAll?: boolean, maxBytes?: number): Promise<{ node: string; project: string; path: string; bytes: number; replaced: number; previousBytes: number; write?: { operation: string; version: string } }>
