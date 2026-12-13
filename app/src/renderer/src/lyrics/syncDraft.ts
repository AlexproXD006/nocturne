import { readJson, removeKey, writeJson } from '../lib/storage'
import type { SyncLine } from './tapSync'

/** In-progress tap-sync, kept in localStorage so a crash or an accidental close does not lose the work. */
export interface SyncDraft {
  v: 1
  trackId: string
  phase: 'sync' | 'tune'
  lines: SyncLine[]
  cursor: number
  offsetMs: number
  savedAt: number
}

const PREFIX = 'nocturne.lyricsSync.'
export const DRAFT_MAX_AGE_MS = 14 * 24 * 3600 * 1000

const keyFor = (trackId: string): string => PREFIX + trackId

function isLine(v: unknown): v is SyncLine {
  if (!v || typeof v !== 'object') return false
  const l = v as Record<string, unknown>
  return typeof l.text === 'string' && (l.time === null || (typeof l.time === 'number' && Number.isFinite(l.time)))
}

function isDraft(v: unknown): v is SyncDraft {
  if (!v || typeof v !== 'object') return false
  const d = v as Record<string, unknown>
  return (
    d.v === 1 &&
    typeof d.trackId === 'string' &&
    (d.phase === 'sync' || d.phase === 'tune') &&
    Array.isArray(d.lines) &&
    d.lines.every(isLine) &&
    typeof d.cursor === 'number' &&
    typeof d.offsetMs === 'number' &&
    typeof d.savedAt === 'number'
  )
}

export function saveDraft(d: Omit<SyncDraft, 'v' | 'savedAt'>, now = Date.now()): void {
  writeJson(keyFor(d.trackId), { ...d, v: 1, savedAt: now } satisfies SyncDraft)
}

/** The saved draft of a track, or null when none / corrupt / older than two weeks / without any progress. */
export function loadDraft(trackId: string, now = Date.now()): SyncDraft | null {
  const d = readJson<SyncDraft | null>(keyFor(trackId), null, isDraft)
  if (!d || d.trackId !== trackId) return null
  if (now - d.savedAt > DRAFT_MAX_AGE_MS) {
    clearDraft(trackId)
    return null
  }
  if (d.phase === 'sync' && d.cursor <= 0) return null
  return d
}

export function clearDraft(trackId: string): void {
  removeKey(keyFor(trackId))
}
