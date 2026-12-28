import type { ReactNode } from 'react'
import { ArrowDownToLine, Disc3, FileDown, Headphones, Layers, Library, ListEnd, ListMinus, ListMusic, ListPlus, Mic2, Send, Share2, UserRound } from 'lucide-react'
import type { Track } from '../api/types'
import { describeError } from '../api/errors'
import { playback, useConnectivity, useOffline, useTogether } from '../services'
import { useNav } from '../store/nav'
import { useUi } from '../store/ui'
import { useSongShare } from '../store/songShare'
import { useSongLibrary } from '../store/songLibrary'
import { useLyricsEditor, useLyricsEditorEnabled } from '../store/lyricsEditor'
import { usePlaylistUi } from '../store/playlists'
import { useSendSong } from '../store/sendSong'
import { useStems, useStemsEnabled } from '../stemsService'
import { useSocial } from '../hooks/useFriends'
import { useSongScopeEnabled } from '../hooks/useSongScopeEnabled'
import { isStreamed } from '../lib/streamed'
import { saveToLibrary, shareStreamed } from '../lib/youtube'
import { saveTrackMp3, useTrackDownloadEnabled } from '../lib/saveTrack'
import { useT } from '../i18n'
import { usePlaylistsEnabled } from './Playlists'
import { Menu, type MenuItem } from './Menu'

/** Everything that can be done with a song, the same wherever it is shown. Mounted only while it is open. */
export function TrackMenu({
  track,
  x,
  y,
  onClose,
  onRemove,
  onLeave,
  extra = []
}: {
  track: Track
  x: number
  y: number
  onClose: () => void
  /** Editable playlist: takes the song out of it. */
  onRemove?: () => void
  /** Before opening another page (the full-screen player closes). */
  onLeave?: () => void
  /** Entries of the place it is opened from, at the end. */
  extra?: MenuItem[]
}): ReactNode {
  const tr = useT()
  const nav = useNav((s) => s.go)
  const go: typeof nav = (route) => (onLeave?.(), nav(route))
  const toast = useUi((s) => s.toast)
  const playlists = usePlaylistsEnabled()
  const lyricsEditor = useLyricsEditorEnabled()
  const stemsOn = useStemsEnabled()
  const saveFileOn = useTrackDownloadEnabled()
  const social = useSocial()
  const online = useConnectivity((s) => s.online)
  const scope = useSongScopeEnabled() && online
  const pinned = useOffline((s) => s.available[track.id] === 'pinned')
  // In somebody else's group they choose what comes next.
  const leader = useTogether((s) => (s.room?.me === 'guest' ? s.room.host.name : null))
  const streamed = isStreamed(track)
  // Until it is public there is nobody to share it with.
  const closed = track.upload !== undefined
  const artist = track.artists[0]

  const suggest = async (name: string): Promise<void> => {
    try {
      await useTogether.getState().suggest(track)
      toast(tr('together.suggestedDone', { name }))
    } catch (err) {
      toast(describeError(err), 'error')
    }
  }

  const items: MenuItem[] = [
    leader !== null
      ? { label: tr('together.suggest'), icon: <Headphones />, onSelect: () => void suggest(leader) }
      : { label: tr('tl.playNext'), icon: <ListPlus />, onSelect: () => (playback.addNext([track]), toast(tr('tl.willPlayNext', { title: track.title }))) },
    { label: tr('tl.addToQueue'), icon: <ListEnd />, onSelect: () => (playback.addToQueue([track]), toast(tr('tl.addedToQueue'))) }
  ]
  const add = (when: boolean, item: MenuItem): void => void (when && items.push(item))
  add(streamed, { label: tr('yt.addToLibrary'), icon: <Library />, onSelect: () => void saveToLibrary(track) })
  // What it says is asked for by the dialog: the menu opens at once and does not change under the finger.
  add(scope && !streamed, { label: tr('scope.menu'), icon: <Library />, onSelect: () => useSongLibrary.getState().open(track) })
  add(playlists, { label: tr('tl.addToPlaylist'), icon: <ListMusic />, onSelect: () => usePlaylistUi.getState().openPicker([track]) })
  add(playlists && onRemove !== undefined, { label: tr('tl.removeFromPlaylist'), icon: <ListMinus />, onSelect: () => onRemove?.() })
  add(!streamed && pinned, { label: tr('dl.remove'), icon: <ArrowDownToLine />, onSelect: () => void useOffline.getState().removeTrack(track.id) })
  add(!streamed && !pinned, {
    label: tr('dl.download'),
    icon: <ArrowDownToLine />,
    onSelect: () => (void useOffline.getState().downloadTracks([track]), toast(tr('dl.queued', { count: 1 })))
  })
  add(saveFileOn && !streamed, { label: tr('dl.saveMp3'), icon: <FileDown />, onSelect: () => void saveTrackMp3(track) })
  add(social && !streamed && !closed, { label: tr('tl.sendToFriend'), icon: <Send />, onSelect: () => useSendSong.getState().open(track) })
  add(!closed, { label: tr('share.menu'), icon: <Share2 />, onSelect: () => (streamed ? shareStreamed(track) : useSongShare.getState().open(track)) })
  add(lyricsEditor && !streamed, { label: tr('lyr.edit'), icon: <Mic2 />, onSelect: () => useLyricsEditor.getState().open(track) })
  add(stemsOn && !streamed, { label: tr('stems.menu'), icon: <Layers />, onSelect: () => useStems.getState().openSheet(track) })
  add(Boolean(track.album), { label: tr('tl.goAlbum'), icon: <Disc3 />, onSelect: () => go({ name: 'album', id: track.album!.id }) })
  add(Boolean(artist) && !streamed, { label: tr('tl.goArtist'), icon: <UserRound />, onSelect: () => go({ name: 'artist', id: artist!.id }) })

  return <Menu x={x} y={y} items={[...items, ...extra]} onClose={onClose} />
}
