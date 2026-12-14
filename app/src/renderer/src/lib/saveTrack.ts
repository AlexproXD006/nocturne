import type { Track } from '../api/types'
import { api, platform, useSession } from '../services'
import { useUi } from '../store/ui'
import { t as tr } from '../i18n'
import { isStreamed } from './streamed'

/** True when the server offers "save the whole song to this device" (capability trackDownload). */
export function useTrackDownloadEnabled(): boolean {
  return useSession((s) => s.status === 'signedIn' && s.server?.capabilities?.trackDownload === true)
}

/**
 * Saves the whole song as an MP3 on this device. The server answers with a signed link served as an attachment
 * (an MP3 file is handed out as is; other formats are converted once to 320 kbps MP3 with tags and cover), and the
 * system browser stores it in the Downloads folder: the same path the stems ZIP uses on every platform.
 */
export async function saveTrackMp3(track: Track): Promise<void> {
  const toast = useUi.getState().toast
  if (isStreamed(track)) return
  try {
    const info = await api.trackDownload(track.id, 'mp3')
    if (info.converted) toast(tr('dl.saveMp3Preparing', { title: track.title }), 'info')
    await platform.openExternal(info.url)
  } catch {
    toast(tr('dl.saveMp3Failed'), 'error')
  }
}
