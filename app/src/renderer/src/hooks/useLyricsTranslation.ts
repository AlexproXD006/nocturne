import { useCallback, useEffect, useState } from 'react'
import type { LyricsTranslation } from '../api/types'
import { describeError } from '../api/errors'
import { api } from '../services'
import { LruCache } from '../lib/lru'
import { readJson, writeJson } from '../lib/storage'
import { create } from 'zustand'

export type TranslationState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; data: LyricsTranslation }
  | { status: 'error'; message: string }

const cache = new LruCache<string, LyricsTranslation>(60)
export const translationKey = (trackId: string, lang: string): string => `${trackId}|${lang}`
export function clearTranslationCache(): void {
  cache.clear()
}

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

/** Loads the translated lines of a track in `lang` while `enabled`; results are cached per track and language. */
export function useLyricsTranslation(trackId: string | undefined, lang: string, enabled: boolean): TranslationState & { retry(): void } {
  const [state, setState] = useState<TranslationState>({ status: 'idle' })
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    if (!trackId || !enabled) {
      setState({ status: 'idle' })
      return
    }
    const hit = cache.get(translationKey(trackId, lang))
    if (hit) {
      setState({ status: 'ready', data: hit })
      return
    }
    const ctrl = new AbortController()
    setState({ status: 'loading' })
    api.lyricsTranslation(trackId, lang, ctrl.signal).then(
      (data) => {
        if (ctrl.signal.aborted) return
        cache.set(translationKey(trackId, lang), data)
        setState({ status: 'ready', data })
      },
      (err: unknown) => {
        if (!ctrl.signal.aborted) setState({ status: 'error', message: describeError(err) })
      }
    )
    return () => ctrl.abort()
  }, [trackId, lang, enabled, nonce])

  const retry = useCallback(() => setNonce((n) => n + 1), [])
  return { ...state, retry }
}
