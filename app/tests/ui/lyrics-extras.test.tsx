import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Lyrics } from '@/lyrics/service'
import { parseLrc } from '@/lyrics/lrc'
import { clearTranslationCache, useTranslatePref, useTranslateTarget } from '@/hooks/useLyricsTranslation'
import { LyricsView } from '@/components/LyricsView'
import { useSettings } from '@/store/settings'
import { useTapSync } from '@/store/tapSync'
import { useUi } from '@/store/ui'
import { setLanguagePref } from '@/i18n'
import { track } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  caps: {} as Record<string, boolean>,
  lyricsState: { status: 'idle' } as unknown,
  api: { setLyricsOffset: vi.fn(), lyricsTranslation: vi.fn(), lyricsTranslationLanguages: vi.fn(), reportLyrics: vi.fn() }
}))

vi.mock('@/hooks/useLyrics', () => ({ useLyrics: () => h.lyricsState, patchCachedOffset: () => undefined }))
vi.mock('@/hooks/useClock', () => ({ readPosition: () => 0, useFrame: vi.fn() }))
vi.mock('@/services', async () => {
  const state = { seek: vi.fn(), status: 'paused', duration: 200, position: 0 }
  const usePlayer = Object.assign((sel: (s: typeof state) => unknown) => sel(state), { getState: () => state })
  const { connectMocks } = await import('../helpers/services-mock')
  const useSession = (sel: (s: unknown) => unknown) => sel({ server: { capabilities: { lyrics: true, ...h.caps } } })
  return { usePlayer, useSession, getEngine: () => null, api: h.api, ...connectMocks(usePlayer) }
})

const T = track('t1', { title: 'Paper Lanterns' })
const lrc = (): Lyrics => ({ kind: 'synced', parsed: parseLrc('[00:01.00]first line\n[00:02.00]\n[00:05.00]second line'), source: 'lrclib', offsetMs: 300 })

beforeEach(() => {
  h.caps = {}
  h.lyricsState = { status: 'ready', lyrics: lrc() }
  Object.values(h.api).forEach((f) => f.mockReset())
  Element.prototype.scrollTo = vi.fn() as never
  useSettings.setState({ lyrics: true, motion: 'full' })
  useTranslatePref.setState({ on: false })
  useTranslateTarget.setState({ byUser: {} })
  useTapSync.setState({ req: null })
  useUi.setState({ toasts: [] })
  clearTranslationCache()
  setLanguagePref('en')
})

describe('lyrics view menu and capability gating', () => {
  it('shows no menu on servers without any of the new capabilities (and no editor)', () => {
    render(<LyricsView track={T} />)
    expect(screen.queryByRole('button', { name: 'More lyrics options' })).toBeNull()
  })

  it('offers Translate / Wrong lyrics / Sync only when the server supports them', async () => {
    h.caps = { lyricsTranslation: true, lyricsReports: true, lyricsEditor: true }
    render(<LyricsView track={T} />)
    await userEvent.click(screen.getByRole('button', { name: 'More lyrics options' }))
    const menu = screen.getByRole('menu')
    expect(within(menu).getByRole('menuitem', { name: 'Translate' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: 'Wrong lyrics…' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: 'Sync with the song…' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: 'Fine-tune timing…' })).toBeInTheDocument()
  })

  it('hides report and translation individually', async () => {
    h.caps = { lyricsReports: true }
    render(<LyricsView track={T} />)
    await userEvent.click(screen.getByRole('button', { name: 'More lyrics options' }))
    expect(screen.queryByRole('menuitem', { name: 'Translate' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Wrong lyrics…' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /Sync with/ })).toBeNull()
  })

  it('"Sync with the song" opens the sync screen with the text lines; fine-tune with the timed lines and the server offset', async () => {
    h.caps = { lyricsEditor: true }
    render(<LyricsView track={T} />)
    await userEvent.click(screen.getByRole('button', { name: 'More lyrics options' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Sync with the song…' }))
    expect(useTapSync.getState().req).toMatchObject({ mode: 'sync', texts: ['first line', 'second line'], offsetMs: 300 })
    await userEvent.click(screen.getByRole('button', { name: 'More lyrics options' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Fine-tune timing…' }))
    expect(useTapSync.getState().req).toMatchObject({
      mode: 'tune',
      offsetMs: 300,
      lines: [{ text: 'first line', time: 1000 }, { text: '', time: 2000 }, { text: 'second line', time: 5000 }]
    })
  })

  it('word-synced lyrics cannot be re-timed here', async () => {
    h.caps = { lyricsEditor: true, lyricsReports: true }
    h.lyricsState = {
      status: 'ready',
      lyrics: { kind: 'synced', source: 'ttml', parsed: { synced: true, wordSynced: true, lines: [{ time: 1000, text: 'hi there', words: [{ time: 1000, end: 1500, text: 'hi ' }, { time: 1500, end: 2000, text: 'there' }] }] } }
    }
    render(<LyricsView track={T} />)
    await userEvent.click(screen.getByRole('button', { name: 'More lyrics options' }))
    expect(screen.queryByRole('menuitem', { name: /Sync with/ })).toBeNull()
  })
})

describe('report dialog', () => {
  beforeEach(() => {
    h.caps = { lyricsReports: true }
  })
  async function openDialog(): Promise<void> {
    render(<LyricsView track={T} />)
    await userEvent.click(screen.getByRole('button', { name: 'More lyrics options' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Wrong lyrics…' }))
  }

  it('needs a reason, sends reason and comment and confirms with a toast', async () => {
    h.api.reportLyrics.mockResolvedValue({ ok: true })
    await openDialog()
    const send = screen.getByRole('button', { name: 'Send report' })
    expect(send).toBeDisabled()
    await userEvent.click(screen.getByRole('radio', { name: 'They are out of sync' }))
    await userEvent.type(screen.getByLabelText('Comment (optional)'), '  two seconds late ')
    await userEvent.click(send)
    await waitFor(() => expect(h.api.reportLyrics).toHaveBeenCalledWith('t1', { reason: 'out_of_sync', comment: 'two seconds late' }))
    expect(useUi.getState().toasts.map((t) => t.message)).toContain('Thanks, your report was sent')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('omits an empty comment and keeps the dialog open with the error when sending fails', async () => {
    h.api.reportLyrics.mockRejectedValueOnce(new Error('down'))
    await openDialog()
    await userEvent.click(screen.getByRole('radio', { name: 'Something else' }))
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/down/))
    expect(h.api.reportLyrics).toHaveBeenCalledWith('t1', { reason: 'other' })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})

describe('translation', () => {
  beforeEach(() => {
    h.caps = { lyricsTranslation: true }
  })
  const toggle = async (): Promise<void> => {
    await userEvent.click(screen.getByRole('button', { name: 'More lyrics options' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Translate' }))
  }

  it('shows each translated line under its original (aligned, empty lines skipped) with the source badge', async () => {
    h.api.lyricsTranslation.mockResolvedValue({ source: 'genius', lang: 'es', lines: [{ text: 'primera línea', start: 1 }, { text: 'x', start: 2 }, { text: 'segunda línea', start: 5 }] })
    setLanguagePref('es')
    const { container } = render(<LyricsView track={T} />)
    await userEvent.click(screen.getByRole('button', { name: 'Más opciones de la letra' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Traducir' }))
    await waitFor(() => expect(screen.getAllByTestId('lyric-translation')).toHaveLength(2))
    expect(h.api.lyricsTranslation).toHaveBeenCalledWith('t1', 'es', expect.anything())
    const lines = [...container.querySelectorAll('[data-line], [data-testid="lyric-translation"]')].map((e) => e.textContent)
    expect(lines).toEqual(['first line', 'primera línea', '♪', 'second line', 'segunda línea'])
    expect(screen.getByTestId('lyrics-translation-source')).toHaveTextContent('Traducido al español · Genius')
  })

  it('labels non-Genius translations as machine translation, caches per track and can be hidden', async () => {
    h.api.lyricsTranslation.mockResolvedValue({ source: 'machine', lang: 'en', lines: [{ text: 'one' }, { text: '' }, { text: 'two' }] })
    render(<LyricsView track={T} />)
    await toggle()
    await waitFor(() => expect(screen.getByTestId('lyrics-translation-source')).toHaveTextContent('Translated to English · Local AI'))
    await userEvent.click(screen.getByRole('button', { name: 'More lyrics options' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Hide translation' }))
    expect(screen.queryByTestId('lyric-translation')).toBeNull()
    await toggle()
    await waitFor(() => expect(screen.getAllByTestId('lyric-translation')).toHaveLength(2))
    expect(h.api.lyricsTranslation).toHaveBeenCalledTimes(1)
  })

  it('shows a loading state, then an error with retry', async () => {
    let reject!: (e: Error) => void
    h.api.lyricsTranslation.mockImplementationOnce(() => new Promise((_, r) => (reject = r)))
    render(<LyricsView track={T} />)
    await toggle()
    expect(screen.getByRole('status')).toHaveTextContent('Translating…')
    reject(new Error('bad gateway'))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("Couldn’t translate these lyrics."))
    h.api.lyricsTranslation.mockResolvedValueOnce({ source: 'genius', lang: 'en', lines: [{ text: 'a' }, { text: '' }, { text: 'b' }] })
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.getAllByTestId('lyric-translation')).toHaveLength(2))
  })

  it('falls back to English without an error when the lyrics are already in the app language', async () => {
    setLanguagePref('es')
    const err = Object.assign(new Error('same'), { serverCode: 'same_language', detected: 'es' })
    h.api.lyricsTranslation.mockImplementation((_id: string, to: string) =>
      to === 'es' ? Promise.reject(err) : Promise.resolve({ source: 'nllb', engine: 'nllb', lang: 'en', detected: 'es', lines: [{ text: 'one' }, { text: '' }, { text: 'two' }] })
    )
    render(<LyricsView track={T} />)
    await userEvent.click(screen.getByRole('button', { name: 'Más opciones de la letra' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Traducir' }))
    await waitFor(() => expect(screen.getAllByTestId('lyric-translation')).toHaveLength(2))
    expect(h.api.lyricsTranslation.mock.calls.map((c) => c[1])).toEqual(['es', 'en'])
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByTestId('lyrics-translation-source')).toHaveTextContent('Traducido del español al inglés · IA local')
  })

  it('"Translate to…" lists the server languages, requests the pick and remembers it', async () => {
    h.caps = { lyricsTranslation: true, lyricsTranslationTargets: true }
    h.api.lyricsTranslationLanguages.mockResolvedValue({ languages: [{ code: 'en', name: 'English' }, { code: 'fr', name: 'Français' }], gpu: true })
    h.api.lyricsTranslation.mockResolvedValue({ source: 'nllb', engine: 'nllb', lang: 'fr', detected: 'en', lines: [{ text: 'un' }, { text: '' }, { text: 'deux' }] })
    render(<LyricsView track={T} />)
    await userEvent.click(screen.getByRole('button', { name: 'More lyrics options' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Translate to…' }))
    await userEvent.click(await screen.findByTestId('ltr-lang-fr'))
    await waitFor(() => expect(screen.getAllByTestId('lyric-translation')).toHaveLength(2))
    expect(h.api.lyricsTranslation).toHaveBeenCalledWith('t1', 'fr', expect.anything())
    expect(screen.getByTestId('lyrics-translation-source')).toHaveTextContent('Translated from English to French · Local AI')
    expect(useTranslateTarget.getState().byUser).toEqual({ anon: 'fr' })
  })

  it('never requests a translation while the toggle is off or the server lacks the capability', () => {
    render(<LyricsView track={T} />)
    expect(h.api.lyricsTranslation).not.toHaveBeenCalled()
    h.caps = {}
    useTranslatePref.setState({ on: true })
    render(<LyricsView track={T} />)
    expect(h.api.lyricsTranslation).not.toHaveBeenCalled()
  })

  it('renders translated text as text, not HTML', async () => {
    h.api.lyricsTranslation.mockResolvedValue({ source: 'machine', lang: 'en', lines: [{ text: '<img src=x onerror=alert(1)>' }, { text: '' }, { text: 'ok' }] })
    const { container } = render(<LyricsView track={T} />)
    await toggle()
    await waitFor(() => expect(screen.getAllByTestId('lyric-translation')).toHaveLength(2))
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getAllByTestId('lyric-translation')[0]).toHaveTextContent('<img src=x onerror=alert(1)>')
  })
})
