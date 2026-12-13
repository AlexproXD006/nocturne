import { useCallback, useEffect, useState } from 'react'
import type { LyricsTranslation } from '../api/types'
import { isSameLanguageError, pickTarget } from '../lyrics/translation'
import { describeError } from '../api/errors'
import { api } from '../services'
import { LruCache } from '../lib/lru'
import { readJson, writeJson } from '../lib/storage'
import { create } from 'zustand'

export type TranslationState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; data: LyricsTranslation }
  | { status: 'same'; detected?: string }
  | { status: 'error'; message: string }

const cache = new LruCache<string, LyricsTranslation>(60)
export const translationKey = (trackId: string, lang: string): string => `${trackId}|${lang}`
export function clearTranslationCache(): void {
  cache.clear()
  detectedByTrack.clear()
}

/** Lyrics language per track learned from `same_language` answers (skips a doomed request next time). */
const detectedByTrack = new LruCache<string, string>(200)

const PREF_KEY = 'nocturne.lyricsTranslate'

interface TranslatePref {
  on: boolean
  set(on: boolean): void
}
/** Whether the translation under the lines is switched on (remembered between sessions). */
export const useTranslatePref = create<TranslatePref>((set) => ({
  on: readJson<boolean>(PREF_KEY, false, (v): v is boolean => typeof v === 'boolean'),
  set: (on) => {
    writeJson(PREF_KEY, on)
    set({ on })
  }
}))

const TARGET_KEY = 'nocturne.lyricsTranslateTo'

interface TargetPref {
  /** Last language picked with "Translate to…", per signed-in user. */
  byUser: Record<string, string>
  set(userId: string, lang: string | null): void
}
const isStrMap = (v: unknown): v is Record<string, string> => typeof v === 'object' && v !== null && !Array.isArray(v)
export const useTranslateTarget = create<TargetPref>((set, get) => ({
  byUser: readJson<Record<string, string>>(TARGET_KEY, {}, isStrMap),
  set: (userId, lang) => {
    const next = { ...get().byUser }
    if (lang) next[userId] = lang
    else delete next[userId]
    writeJson(TARGET_KEY, next)
    set({ byUser: next })
  }
}))

/**
 * Loads the translated lines of a track while `enabled`; cached per track and target language.
 * Without an explicit `chosen` language the target is the app language, switching to English (Spanish for an
 * English app) when the server says the lyrics are already in it (no error shown).
 */
export function useLyricsTranslation(
  trackId: string | undefined,
  appLang: string,
  enabled: boolean,
  chosen: string | null = null
): TranslationState & { retry(): void } {
  const [state, setState] = useState<TranslationState>({ status: 'idle' })
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    if (!trackId || !enabled) {
      setState({ status: 'idle' })
      return
    }
    const target = pickTarget({ app: appLang, chosen, detected: detectedByTrack.get(trackId) })
    const hit = cache.get(translationKey(trackId, target))
    if (hit) {
      setState({ status: 'ready', data: hit })
      return
    }
    const ctrl = new AbortController()
    setState({ status: 'loading' })
    const fetchTo = async (to: string): Promise<LyricsTranslation> => {
      const data = await api.lyricsTranslation(trackId, to, ctrl.signal)
      cache.set(translationKey(trackId, to), data)
      return data
    }
    fetchTo(target)
      .catch((err: unknown) => {
        if (!chosen && isSameLanguageError(err)) {
          const det = err.detected ?? target
          detectedByTrack.set(trackId, det)
          const next = pickTarget({ app: appLang, detected: det })
          if (next !== target) return fetchTo(next)
        }
        throw err
      })
      .then(
        (data) => {
          if (!ctrl.signal.aborted) setState({ status: 'ready', data })
        },
        (err: unknown) => {
          if (ctrl.signal.aborted) return
          if (isSameLanguageError(err)) setState({ status: 'same', detected: err.detected })
          else setState({ status: 'error', message: describeError(err) })
        }
      )
    return () => ctrl.abort()
  }, [trackId, appLang, enabled, chosen, nonce])

  const retry = useCallback(() => setNonce((n) => n + 1), [])
  return { ...state, retry }
}
