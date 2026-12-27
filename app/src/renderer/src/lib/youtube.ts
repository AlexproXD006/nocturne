import { useEffect } from 'react'
import { create } from 'zustand'
import type { Track, YoutubeResult } from '../api/types'
import { api, useSession } from '../services'
import { useUi } from '../store/ui'
import { t } from '../i18n'
import { isStreamed, youtubeVideoId } from './streamed'
import { describeError } from '../api/errors'
import { resources } from './resource'

export { isStreamed, youtubeVideoId }

/** A streamed Track from a search result (the stream URL is resolved through /tracks/yt:<id>/stream when played). */
export function trackFromYoutube(r: YoutubeResult): Track {
  return {
    id: `yt:${r.id}`,
    source: 'youtube',
    title: r.title,
    artists: r.artist ? [{ id: `yt-artist:${r.artist}`, name: r.artist }] : [],
    album: null,
    duration: Math.round(r.durationMs / 1000),
    artwork: r.artwork?.length ? r.artwork : r.thumbnail ? [{ url: r.thumbnail }] : [],
    isOfficial: r.isOfficial,
    inLibrary: r.inLibrary
  }
}

interface AccessState {
  uid: string | null
  allowed: boolean | null
}
const useAccess = create<AccessState>(() => ({ uid: null, allowed: null }))

/** YouTube streaming is on for this server AND this user is allowed (admins always are). */
export function useYoutubeAllowed(): boolean {
  const cap = useSession((s) => s.server?.capabilities?.youtubeStreaming === true)
  const uid = useSession((s) => s.session?.user.id ?? null)
  const known = useAccess((s) => (s.uid === uid ? s.allowed : null))
  useEffect(() => {
    if (!cap || !uid || known !== null) return
    let live = true
    api
      .me()
      .then((me) => live && useAccess.setState({ uid, allowed: me.canStreamYoutube === true }))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [cap, uid, known])
  return cap && known === true
}

interface SaveState {
  /** Video ids being saved right now -> progress 0..1. */
  busy: Record<string, number>
  /** Video id -> library track id, learnt in this run. */
  saved: Record<string, string>
}
export const useYoutubeSaves = create<SaveState>(() => ({ busy: {}, saved: {} }))

const POLL_MS = 1500
const MAX_POLLS = 600

/**
 * "Añadir a la biblioteca": the server downloads the audio through its normal pipeline (cover, lyrics,
 * clean tags). Resolves with the library track id, or null when it failed (a toast says why).
 * With `playlistId` the server also adds the song to that playlist once it is in.
 */
export async function saveToLibrary(track: Track, opts: { playlistId?: string; playlistName?: string } = {}): Promise<string | null> {
  const vid = youtubeVideoId(track)
  const toast = useUi.getState().toast
  const patch = (fn: (s: SaveState) => Partial<SaveState>): void => useYoutubeSaves.setState(fn)
  if (useYoutubeSaves.getState().busy[vid] !== undefined && !opts.playlistId) return null
  patch((s) => ({ busy: { ...s.busy, [vid]: 0 } }))
  try {
    let res = await api.youtubeSave(vid, opts.playlistId)
    if (res.job.status !== 'done') toast(t('yt.saving', { title: track.title }))
    for (let i = 0; i < MAX_POLLS && res.job.status !== 'done' && res.job.status !== 'failed' && res.job.status !== 'cancelled'; i++) {
      await new Promise((r) => setTimeout(r, POLL_MS))
      res = await api.youtubeJob(res.job.id)
      const p = res.job.progress ?? 0
      patch((s) => ({ busy: { ...s.busy, [vid]: p } }))
    }
    const id = res.inLibrary ?? res.job.trackIds[0] ?? null
    if (res.job.status !== 'done' || !id) {
      toast(t('yt.saveFailed', { title: track.title, reason: res.job.error ?? '' }).trim(), 'error')
      return null
    }
    patch((s) => ({ saved: { ...s.saved, [vid]: id } }))
    // Home, the library and the search do not have it yet.
    resources.invalidate('')
    toast(opts.playlistName ? t('yt.savedTo', { title: track.title, name: opts.playlistName }) : t('yt.saved', { title: track.title }))
    return id
  } catch (err) {
    toast(describeError(err), 'error')
    return null
  } finally {
    patch((s) => {
      const busy = { ...s.busy }
      delete busy[vid]
      return { busy }
    })
  }
}

/** "Compartir" for a streamed item: copies its YouTube link. */
export function shareStreamed(track: Track): void {
  const url = `https://www.youtube.com/watch?v=${youtubeVideoId(track)}`
  const ui = useUi.getState()
  void navigator.clipboard?.writeText(url).then(() => ui.toast(t('share.linkCopied')), () => undefined)
}

/** Forgets the cached permission (sign-out, tests). */
export function resetYoutubeAccess(): void {
  useAccess.setState({ uid: null, allowed: null })
}
