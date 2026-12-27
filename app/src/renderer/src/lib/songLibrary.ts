import type { SongScope, SongSource } from '../api/types'
import { ApiError, describeError } from '../api/errors'
import { api } from '../services'
import { useLikes } from '../store/likes'
import { useSharedSongs } from '../store/songLibrary'
import { t, type MessageKey } from '../i18n'
import { resources } from './resource'

const SOURCES: Record<SongSource, MessageKey> = {
  youtube: 'source.youtube',
  spotify: 'source.spotify',
  upload: 'source.upload',
  scan: 'source.scan',
  download: 'source.download'
}

/** Where a song came from, in words. Empty when it is not known, or a newer server knows more. */
export function songSourceLabel(source: SongSource | null): string {
  const key = source ? SOURCES[source] : undefined
  return key ? t(key) : ''
}

/** Shares a song with everybody or stops; what is on screen changes at once and goes back if it fails. */
export async function shareSong(id: string, shared: boolean): Promise<SongScope> {
  useSharedSongs.setState({ [id]: shared })
  try {
    const scope = await api.setSongShared(id, shared)
    useSharedSongs.setState({ [id]: scope.scope === 'everyone' })
    return scope
  } catch (err) {
    useSharedSongs.setState({ [id]: !shared })
    throw err
  }
}

export async function addToMyLibrary(id: string): Promise<void> {
  await api.addSongToLibrary(id)
  libraryChanged()
}

/** The file stays on the server. The like goes too: what I like is in my library. */
export async function takeOutOfMyLibrary(id: string): Promise<void> {
  await api.removeSongFromLibrary(id)
  useLikes.setState((s) => ({ overrides: { ...s.overrides, [id]: false } }))
  libraryChanged()
}

/** Home, the library and the search show what is in my library: none of it holds any more. */
export function libraryChanged(): void {
  resources.invalidate('')
}

/** Why a song could not be shared, added or taken out. */
export function describeScopeError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.serverCode === 'forbidden') return t('scope.errForbidden')
    if (err.serverCode === 'not_yours') return t('scope.errBefore')
    if (err.serverCode === 'shared') return t('scope.errShared')
  }
  return describeError(err)
}
