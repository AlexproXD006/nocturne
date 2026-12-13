import { readFileSync, writeFileSync } from 'node:fs'
import type { BackdropRequest } from '../shared/ipc'

export const DEFAULT_BACKDROP: BackdropRequest = { enabled: false, scheme: 'system' }

/** Validates an untrusted value (IPC payload or file content). */
export function parseBackdropRequest(raw: unknown): BackdropRequest {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    enabled: r['enabled'] === true,
    scheme: r['scheme'] === 'light' || r['scheme'] === 'dark' ? r['scheme'] : 'system'
  }
}

/** The last backdrop the renderer asked for, so the window is created with the right material (no flash). */
export function loadBackdrop(file: string): BackdropRequest {
  try {
    return parseBackdropRequest(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return { ...DEFAULT_BACKDROP }
  }
}

export function saveBackdrop(file: string, req: BackdropRequest): void {
  try {
    writeFileSync(file, JSON.stringify(req))
  } catch {
    /* non-fatal */
  }
}
