import { useEffect, useState, type ReactNode } from 'react'
import { Send } from 'lucide-react'
import type { Track } from '../api/types'
import { useNowTrack } from '../hooks/useNowPlaying'
import { useResource } from '../hooks/useResource'
import { artistNames } from '../lib/format'
import { isStreamed } from '../lib/streamed'
import { api } from '../services'
import { useT } from '../i18n'
import { Artwork, ErrorState, Spinner } from './common'
import { Modal } from './Modal'

const LIMIT = 30
const PAUSE_MS = 200

/** Songs of the library that everybody here has: not those streamed, nor the ones only I can hear. */
const canSend = (track: Track): boolean => !isStreamed(track) && track.upload === undefined

function SongRow({ track, onPick }: { track: Track; onPick: (track: Track) => void }): ReactNode {
  const tr = useT()
  return (
    <li>
      <button
        type="button"
        onClick={() => onPick(track)}
        aria-label={tr('chat.songSend', { title: `${track.title}, ${artistNames(track.artists)}` })}
        className="-mx-2 flex min-h-15 w-[calc(100%+1rem)] items-center gap-3 rounded-[14px] p-2 text-left transition-colors hover:bg-white/[0.05]"
      >
        <Artwork images={track.artwork} size={44} className="h-11 w-11 shrink-0" rounded="rounded-[10px]" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-semibold">{track.title}</span>
          <span className="block truncate text-[13px] text-fg-muted">{artistNames(track.artists)}</span>
        </span>
        <Send className="mr-1 h-4 w-4 shrink-0 text-fg-muted" aria-hidden />
      </button>
    </li>
  )
}

/** Chooses the song to send in a chat: the one playing, or looked for by name. */
export function ChatSongDialog({ onPick, onClose }: { onPick: (track: Track) => void; onClose: () => void }): ReactNode {
  const tr = useT()
  const now = useNowTrack()
  const [text, setText] = useState('')
  const [query, setQuery] = useState('')
  useEffect(() => {
    const id = setTimeout(() => setQuery(text.trim()), PAUSE_MS)
    return () => clearTimeout(id)
  }, [text])
  const found = useResource(query ? `chat-song:${query}` : null, (signal) => api.search(query, { types: ['track'], limit: LIMIT, signal }))
  const songs = found.data?.tracks.filter(canSend)
  return (
    <Modal title={tr('chat.song')} onClose={onClose}>
      <input data-autofocus type="search" enterKeyHint="search" value={text} onChange={(e) => setText(e.target.value)} aria-label={tr('chat.songSearch')} placeholder={tr('chat.songSearch')} className="input" />
      {!query && now && canSend(now) && (
        <section className="mt-5">
          <h3 className="text-sm font-semibold text-fg-muted">{tr('chat.songNow')}</h3>
          <ul className="mt-1">
            <SongRow track={now} onPick={onPick} />
          </ul>
        </section>
      )}
      {query &&
        (songs ? (
          <>
            <p role="status" className={songs.length > 0 ? 'sr-only' : 'py-6 text-center text-[15px] text-fg-muted'}>
              {songs.length > 0 ? tr('common.song', { count: songs.length }) : tr('chat.songNone')}
            </p>
            <ul className="mt-3">
              {songs.map((track) => (
                <SongRow key={track.id} track={track} onPick={onPick} />
              ))}
            </ul>
          </>
        ) : found.error ? (
          <ErrorState message={found.error} onRetry={found.reload} />
        ) : (
          <div className="flex justify-center py-8">
            <Spinner />
          </div>
        ))}
    </Modal>
  )
}
