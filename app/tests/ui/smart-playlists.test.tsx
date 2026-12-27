import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Playlist, PlaylistDetail, SmartPreview, SmartRules } from '@/api/types'
import { ApiError } from '@/api/errors'
import { useConnectivity, useSession } from '@/services'
import { resources } from '@/lib/resource'
import { setLanguagePref } from '@/i18n'
import { useUi } from '@/store/ui'
import { useNav } from '@/store/nav'
import { fetchEditablePlaylists } from '@/store/playlists'
import { templateRules, TEMPLATE_IDS } from '@/lib/smartRules'
import { SmartPlaylistDialog } from '@/components/SmartPlaylistEditor'
import { MediaCard } from '@/components/cards'
import { Sidebar } from '@/components/Shell'
import { PlaylistPage } from '@/pages/Playlist'
import { LibraryPage } from '@/pages/Library'
import { tracks } from '../helpers/fixtures'

const h = vi.hoisted(() => ({
  api: {
    libraryPlaylists: vi.fn(),
    libraryGenres: vi.fn(),
    librarySongs: vi.fn(async () => ({ items: [], offset: 0, limit: 50, total: 0 })),
    search: vi.fn(),
    playlist: vi.fn(),
    createPlaylist: vi.fn(),
    updatePlaylist: vi.fn(),
    deletePlaylist: vi.fn(),
    addToPlaylist: vi.fn(),
    previewSmartPlaylist: vi.fn(),
    setLiked: vi.fn()
  }
}))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({
    status: 'signedIn',
    session: { user: { id: 'u1', username: 'demo', displayName: 'Demo' } },
    server: null as unknown,
    logout: async () => undefined
  }))
  const usePlayer = create(() => ({
    queue: { items: [], index: -1, shuffle: false, repeat: 'off', context: null },
    status: 'idle',
    toggle: () => undefined,
    playTracks: async () => undefined,
    addNext: () => undefined,
    addToQueue: () => undefined
  }))
  const { connectMocks } = await import('../helpers/services-mock')
  return { api: h.api, platform: {}, getEngine: () => null, useSession, usePlayer, ...connectMocks(usePlayer) }
})

const RULES: SmartRules = { match: 'all', rules: [{ field: 'genre', op: 'is', value: ['Pop'] }], sort: 'random', order: 'desc', limit: 50 }
const smart = (over: Partial<PlaylistDetail> = {}): PlaylistDetail => ({
  id: 'sp1',
  name: 'Calm ones',
  description: 'For later',
  artwork: [],
  owner: { id: 'u1', name: 'Demo' },
  editable: false,
  smart: true,
  rules: RULES,
  trackCount: 2,
  tracks: tracks(2).map((t) => ({ ...t, entryId: `sp1:${t.id}` })),
  ...over
})
const preview = (matching = 312, total = 50, count = 10): SmartPreview => ({ matching, total, items: tracks(count) })
const page = <T,>(items: T[]) => ({ items, offset: 0, limit: 50, total: items.length })

function capable(on: boolean): void {
  useSession.setState({ server: { name: 'x', version: '1', apiVersion: 1, capabilities: { playlists: true, catalog: true, smartPlaylists: on } } } as never)
}

beforeEach(() => {
  Element.prototype.scrollTo = function scrollTo(): void {} as never
  Object.values(h.api).forEach((f) => f.mockReset())
  h.api.libraryGenres.mockResolvedValue({ items: [{ name: 'Rock', trackCount: 3 }, { name: 'Pop', trackCount: 9 }] })
  h.api.libraryPlaylists.mockResolvedValue(page<Playlist>([]))
  h.api.previewSmartPlaylist.mockResolvedValue(preview())
  h.api.createPlaylist.mockImplementation(async (input: { name: string; rules: SmartRules }) => smart({ id: 'new', name: input.name, rules: input.rules }))
  resources.clear()
  capable(true)
  useConnectivity.setState({ online: true })
  useUi.setState({ toasts: [] })
  useNav.getState().reset()
  globalThis.IntersectionObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
    takeRecords(): [] {
      return []
    }
  } as never
})

const toasts = (): string[] => useUi.getState().toasts.map((t) => t.message)
const dialog = (): HTMLElement => screen.getByRole('dialog')
const createButton = (): HTMLElement => within(dialog()).getByRole('button', { name: 'Create playlist' })
const rule = (n: number): HTMLElement => within(dialog()).getByRole('group', { name: `Rule ${n}` })
const nameBox = (): HTMLElement => within(dialog()).getByRole('textbox', { name: 'Name' })
const pick = (el: HTMLElement, name: string, value: string): void => {
  fireEvent.change(within(el).getByRole('combobox', { name }), { target: { value } })
}
/** The rules the dialog sends when "Create" is pressed. */
async function created(): Promise<{ name: string; description?: string; rules: SmartRules }> {
  await userEvent.click(createButton())
  await waitFor(() => expect(h.api.createPlaylist).toHaveBeenCalled())
  return h.api.createPlaylist.mock.calls.at(-1)![0]
}

async function openLibrary(): Promise<void> {
  render(<LibraryPage tab="playlists" />)
  await userEvent.click((await screen.findAllByRole('button', { name: /Smart playlist/ }))[0]!)
}

async function openBlank(): Promise<void> {
  await openLibrary()
  await userEvent.click(within(dialog()).getByRole('button', { name: /Start from scratch/ }))
}

/** A blank editor with one rule on `field`. */
async function oneRule(field: string): Promise<HTMLElement> {
  await openBlank()
  await userEvent.click(within(dialog()).getByRole('button', { name: 'Add rule' }))
  pick(rule(1), 'Field', field)
  return rule(1)
}

const NAMES: Record<(typeof TEMPLATE_IDS)[number], string> = {
  never: 'Never played',
  stale: 'Not heard in a while',
  forgotten: 'Forgotten favorites',
  genre: 'A genre I have neglected',
  recent: 'Recently added',
  top: 'What I play most',
  y2000: 'From the 2000s',
  sing: 'Sing along',
  blank: 'Start from scratch'
}

describe('creating', () => {
  it.each(TEMPLATE_IDS)('template %s sends exactly its rules', async (id) => {
    await openLibrary()
    const button = within(dialog()).getByRole('button', { name: new RegExp(NAMES[id]) })
    await waitFor(() => expect(button).toBeEnabled())
    await userEvent.click(button)
    expect(nameBox()).toHaveValue(NAMES[id])
    expect(nameBox()).toHaveFocus()
    // The biggest genre of the library.
    expect(await created()).toEqual({ name: NAMES[id], rules: templateRules(id, 'Pop') })
  })

  it('opens the new playlist', async () => {
    await openBlank()
    await userEvent.type(within(dialog()).getByRole('textbox', { name: 'Description (optional)' }), ' Mine ')
    expect((await created()).description).toBe('Mine')
    await waitFor(() => expect(useNav.getState().route).toEqual({ name: 'playlist', id: 'new' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(toasts()).toContain('Created Start from scratch')
  })

  it('goes back to the templates and keeps a name typed by hand', async () => {
    await openBlank()
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Back' }))
    expect(within(dialog()).getByRole('button', { name: /Start from scratch/ })).toHaveFocus()
    await userEvent.click(within(dialog()).getByRole('button', { name: /Recently added/ }))
    expect(nameBox()).toHaveValue('Recently added')
    await userEvent.clear(nameBox())
    expect(createButton()).toBeDisabled()
    await userEvent.type(nameBox(), 'My list')
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Back' }))
    await userEvent.click(within(dialog()).getByRole('button', { name: /Never played/ }))
    expect(nameBox()).toHaveValue('My list')
  })

  it('shows what the server says when it refuses', async () => {
    h.api.createPlaylist.mockRejectedValue(new ApiError('bad_request', 'Too many smart playlists.', 409))
    await openBlank()
    await userEvent.click(createButton())
    expect(await within(dialog()).findByText('Too many smart playlists.')).toBeInTheDocument()
  })

  it('works with the keyboard alone', async () => {
    await openLibrary()
    within(dialog()).getByRole('button', { name: /Never played/ }).focus()
    await userEvent.keyboard('{Enter}')
    expect(nameBox()).toHaveFocus()
    // (jsdom has no layout, so the dialog's focus trap cannot be walked with Tab here.)
    createButton().focus()
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(h.api.createPlaylist).toHaveBeenCalled())
  })
})

describe('rule controls', () => {
  it('genre: pills, translated', async () => {
    const r = await oneRule('genre')
    const pop = within(r).getByRole('button', { name: 'Pop' })
    await userEvent.click(pop)
    await userEvent.click(within(r).getByRole('button', { name: 'Rock' }))
    expect(pop).toHaveAttribute('aria-pressed', 'true')
    pick(r, 'Operator', 'isNot')
    expect((await created()).rules.rules).toEqual([{ field: 'genre', op: 'isNot', value: ['Pop', 'Rock'] }])
  })

  // Genre 01 has the most songs, Genre 42 the fewest.
  const manyGenres = Array.from({ length: 42 }, (_, i) => ({ name: `Genre ${String(i + 1).padStart(2, '0')}`, trackCount: 100 - i }))
  const chips = (r: HTMLElement): string[] =>
    within(r)
      .getAllByRole('button', { name: /^Genre/ })
      .map((b) => b.textContent!)

  it('genre: shows the ten biggest and unfolds the rest, keeping the focus on the button', async () => {
    h.api.libraryGenres.mockResolvedValue({ items: manyGenres })
    const r = await oneRule('genre')
    await waitFor(() => expect(chips(r)).toEqual(manyGenres.slice(0, 10).map((g) => g.name)))
    const more = within(r).getByRole('button', { name: 'Show all 42' })
    await userEvent.click(more)
    expect(chips(r)).toHaveLength(42)
    expect(more).toHaveFocus()
    expect(more).toHaveAccessibleName('Show fewer')
    await userEvent.click(more)
    expect(chips(r)).toHaveLength(10)
  })

  it('genre: a picked one outside the ten is always shown', async () => {
    h.api.libraryGenres.mockResolvedValue({ items: manyGenres })
    const r = await oneRule('genre')
    await userEvent.click(await within(r).findByRole('button', { name: 'Show all 42' }))
    await userEvent.click(within(r).getByRole('button', { name: 'Genre 30' }))
    await userEvent.click(within(r).getByRole('button', { name: 'Show fewer' }))
    expect(chips(r)).toHaveLength(11)
    const picked = within(r).getByRole('button', { name: 'Genre 30' })
    expect(picked).toHaveAttribute('aria-pressed', 'true')
    // Unpicked, it leaves the short list and the focus stays in the rule.
    await userEvent.click(picked)
    expect(chips(r)).toHaveLength(10)
    expect(within(r).getByRole('button', { name: 'Show all 42' })).toHaveFocus()
  })

  it('genre: no button when there is nothing more to show', async () => {
    const r = await oneRule('genre')
    await within(r).findByRole('button', { name: 'Pop' })
    expect(within(r).queryByRole('button', { name: /Show/ })).toBeNull()
  })

  it('artist: searches artists only and keeps the chosen ones as pills', async () => {
    h.api.search.mockResolvedValue({ tracks: [], albums: [], playlists: [], artists: [{ id: 'a', name: 'Ana Vela', artwork: [] }] })
    const r = await oneRule('artist')
    const box = within(r).getByRole('searchbox', { name: 'Search artists' })
    await userEvent.type(box, 'ana')
    await within(r).findByRole('button', { name: 'Ana Vela' })
    expect(h.api.search).toHaveBeenLastCalledWith('ana', expect.objectContaining({ types: ['artist'] }))
    // Enter picks the first suggestion, it does not save.
    await userEvent.keyboard('{Enter}')
    expect(h.api.createPlaylist).not.toHaveBeenCalled()
    expect(within(r).getByRole('button', { name: 'Remove Ana Vela' })).toBeInTheDocument()
    expect((await created()).rules.rules).toEqual([{ field: 'artist', op: 'is', value: ['Ana Vela'] }])
  })

  it.each(['title', 'album'])('%s: text', async (field) => {
    const r = await oneRule(field)
    pick(r, 'Operator', 'notContains')
    await userEvent.type(within(r).getByRole('textbox', { name: 'Text' }), ' sea ')
    expect((await created()).rules.rules).toEqual([{ field, op: 'notContains', value: 'sea' }])
  })

  it.each([
    ['year', '1990', '', [1990, null]],
    ['plays', '', '4', [null, 4]],
    ['duration', '1.5', '4', [90, 240]]
  ])('%s: from and to', async (field, from, to, value) => {
    const r = await oneRule(field)
    if (from) await userEvent.type(within(r).getByRole('spinbutton', { name: 'From' }), from)
    if (to) await userEvent.type(within(r).getByRole('spinbutton', { name: 'To' }), to)
    expect((await created()).rules.rules).toEqual([{ field, op: 'between', value }])
  })

  it.each(['added', 'lastPlayed'])('%s: a number of days from the list or typed', async (field) => {
    const r = await oneRule(field)
    pick(r, 'Value', '180')
    pick(r, 'Value', '')
    const days = within(r).getByRole('spinbutton', { name: 'Days' })
    await userEvent.clear(days)
    await userEvent.type(days, '45')
    expect((await created()).rules.rules).toEqual([{ field, op: 'inLast', value: 45 }])
  })

  it.each(['liked', 'explicit'])('%s: yes or no', async (field) => {
    const r = await oneRule(field)
    pick(r, 'Value', 'no')
    expect((await created()).rules.rules).toEqual([{ field, op: 'is', value: false }])
  })

  it('lyrics: synced, any or none', async () => {
    const r = await oneRule('lyrics')
    pick(r, 'Value', 'none')
    expect((await created()).rules.rules).toEqual([{ field: 'lyrics', op: 'is', value: 'none' }])
  })

  it('starts again with a valid operator and value when the field changes', async () => {
    const r = await oneRule('title')
    pick(r, 'Operator', 'notContains')
    pick(r, 'Field', 'added')
    expect(within(r).getByRole('combobox', { name: 'Operator' })).toHaveValue('inLast')
    expect(within(r).getByRole('combobox', { name: 'Value' })).toHaveValue('7')
  })

  it('sends how the rules combine, the order and the limit', async () => {
    await openBlank()
    pick(dialog(), 'How the rules combine', 'any')
    pick(dialog(), 'Order by', 'title')
    expect(within(dialog()).getByRole('combobox', { name: 'Direction' })).toHaveValue('asc')
    pick(dialog(), 'Order by', 'year')
    pick(dialog(), 'Direction', 'asc')
    pick(dialog(), 'Maximum', '')
    expect((await created()).rules).toEqual({ match: 'any', rules: [], sort: 'year', order: 'asc', limit: null })
  })

  it('removes rules and allows twenty at most', async () => {
    await openBlank()
    const add = within(dialog()).getByRole('button', { name: 'Add rule' })
    for (let i = 0; i < 20; i++) fireEvent.click(add)
    expect(add).toBeDisabled()
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Remove rule 3' }))
    expect(add).toBeEnabled()
    expect(add).toHaveFocus()
    expect(within(dialog()).queryByRole('group', { name: 'Rule 20' })).toBeNull()
  })
})

describe('preview', () => {
  const region = (): HTMLElement => within(dialog()).getByRole('region', { name: 'Preview' })

  it('waits for the last change, then shows the counts and eight songs', async () => {
    await openBlank()
    expect(h.api.previewSmartPlaylist).not.toHaveBeenCalled()
    expect(await within(region()).findByText('312 match · 50 kept')).toBeInTheDocument()
    expect(within(region()).getAllByRole('listitem')).toHaveLength(8)
    expect(h.api.previewSmartPlaylist).toHaveBeenCalledTimes(1)
    expect(h.api.previewSmartPlaylist.mock.calls[0]![0]).toEqual({ rules: templateRules('blank', undefined) })
  })

  it('cancels the request in flight and dims the previous result meanwhile', async () => {
    vi.useFakeTimers()
    try {
      render(<SmartPlaylistDialog playlist={{ id: 'sp1', name: 'Calm ones', rules: RULES }} onSubmit={async () => undefined} onClose={() => undefined} />)
      let finish: (p: SmartPreview) => void = () => undefined
      h.api.previewSmartPlaylist.mockReset().mockImplementationOnce(async () => preview()).mockImplementation(() => new Promise<SmartPreview>((done) => (finish = done)))
      await act(async () => vi.advanceTimersByTimeAsync(399))
      expect(h.api.previewSmartPlaylist).not.toHaveBeenCalled()
      await act(async () => vi.advanceTimersByTimeAsync(1))
      expect(h.api.previewSmartPlaylist.mock.calls[0]![0]).toEqual({ rules: RULES, id: 'sp1' })
      const summary = within(region()).getByText('312 match · 50 kept')

      pick(dialog(), 'Maximum', '25')
      expect(summary.closest('[aria-busy="true"]')).not.toBeNull()
      await act(async () => vi.advanceTimersByTimeAsync(400))
      const signal = h.api.previewSmartPlaylist.mock.calls[1]![1] as AbortSignal
      pick(dialog(), 'Maximum', '100')
      expect(signal.aborted).toBe(true)
      await act(async () => vi.advanceTimersByTimeAsync(400))
      await act(async () => finish(preview(1, 1, 1)))
      expect(within(region()).getByText('1 matches · 1 kept')).toBeInTheDocument()
      expect(region().querySelector('[aria-busy="true"]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('asks nothing while a rule is unfinished, and says what is missing', async () => {
    await oneRule('genre')
    expect(within(region()).getByText('Rule 1: pick at least one genre.')).toBeInTheDocument()
    expect(createButton()).toBeDisabled()
    await new Promise((done) => setImmediate(done))
    await userEvent.click(within(rule(1)).getByRole('button', { name: 'Pop' }))
    await within(region()).findByText('312 match · 50 kept')
    // Only the finished rules were ever sent.
    expect(h.api.previewSmartPlaylist.mock.calls.every((c) => c[0].rules.rules.every((x: { value: unknown[] }) => x.value.length > 0))).toBe(true)
  })

  it('says when nothing matches', async () => {
    h.api.previewSmartPlaylist.mockResolvedValue(preview(0, 0, 0))
    await openBlank()
    expect(await within(region()).findByText('No song matches these rules.')).toBeInTheDocument()
  })

  it('shows the error and tries again', async () => {
    h.api.previewSmartPlaylist.mockRejectedValueOnce(new ApiError('server', 'Server broke.', 500))
    await openBlank()
    expect(await within(region()).findByText('Server broke.')).toBeInTheDocument()
    await userEvent.click(within(region()).getByRole('button', { name: 'Try again' }))
    expect(await within(region()).findByText('312 match · 50 kept')).toBeInTheDocument()
  })
})

describe('the page', () => {
  const open = async (over: Partial<PlaylistDetail> = {}): Promise<void> => {
    h.api.playlist.mockResolvedValue(smart(over))
    render(<PlaylistPage id="sp1" />)
    await screen.findByRole('heading', { name: 'Calm ones' })
  }
  const options = async (): Promise<HTMLElement> => {
    await userEvent.click(screen.getByRole('button', { name: 'Playlist options' }))
    return screen.getByRole('menu')
  }

  it('says what it is and offers only what can be done with it', async () => {
    await open()
    expect(screen.getByText('Smart playlist')).toBeInTheDocument()
    expect(screen.getByText('Pop · 50 at random, different every day')).toBeInTheDocument()
    for (const name of ['Play', 'Shuffle play', 'Add to playlist', 'Download', 'Edit rules']) {
      expect(screen.getAllByRole('button', { name })[0]).toBeInTheDocument()
    }
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Share/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull()
    const sort = screen.getByRole('combobox', { name: 'Sort playlist' })
    expect(within(sort).getAllByRole('option').map((o) => o.textContent)).toEqual(['Playlist order', 'Title', 'Album'])
    expect(within(await options()).getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Save a fixed copy', 'Delete'])
  })

  it('edits the rules and shows the new ones at once', async () => {
    const next: SmartRules = { ...RULES, limit: 25 }
    h.api.updatePlaylist.mockResolvedValue(smart({ rules: next, tracks: tracks(1) }))
    await open()
    await userEvent.click(screen.getByRole('button', { name: 'Edit rules' }))
    expect(nameBox()).toHaveValue('Calm ones')
    expect(within(dialog()).queryByRole('button', { name: 'Back' })).toBeNull()
    pick(dialog(), 'Maximum', '25')
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Pop · 25 at random, different every day')).toBeInTheDocument()
    expect(h.api.updatePlaylist).toHaveBeenCalledWith('sp1', { name: 'Calm ones', description: 'For later', rules: next })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('reloads when the server answers an edit with the summary only', async () => {
    await open()
    const { tracks: _tracks, ...summary } = smart({ name: 'Renamed' })
    h.api.updatePlaylist.mockResolvedValue(summary)
    h.api.playlist.mockResolvedValue(smart({ name: 'Renamed', tracks: tracks(3) }))
    await userEvent.click(screen.getByRole('button', { name: 'Edit rules' }))
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(h.api.playlist).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('heading', { name: 'Renamed' })).toBeInTheDocument()
  })

  it('keeps a limit that is not in the list', async () => {
    await open({ rules: { ...RULES, limit: 75 } })
    await userEvent.click(screen.getByRole('button', { name: 'Edit rules' }))
    expect(within(dialog()).getByRole('combobox', { name: 'Maximum' })).toHaveValue('75')
  })

  it('saves a fixed copy with the songs it has now', async () => {
    await open()
    h.api.createPlaylist.mockReset().mockResolvedValue(smart({ id: 'copy', smart: false, rules: undefined, editable: true }))
    await userEvent.click(within(await options()).getByRole('menuitem', { name: 'Save a fixed copy' }))
    await waitFor(() => expect(useNav.getState().route).toEqual({ name: 'playlist', id: 'copy' }))
    expect(h.api.createPlaylist).toHaveBeenCalledWith({ name: 'Calm ones', description: 'For later', trackIds: ['t0', 't1'] })
    expect(toasts()).toContain('Fixed copy saved: Calm ones')
  })

  it('deletes after asking', async () => {
    h.api.deletePlaylist.mockResolvedValue(undefined)
    await open()
    await userEvent.click(within(await options()).getByRole('menuitem', { name: 'Delete' }))
    expect(h.api.deletePlaylist).not.toHaveBeenCalled()
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Delete playlist?' })).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(h.api.deletePlaylist).toHaveBeenCalledWith('sp1'))
    expect(useNav.getState().route).toEqual({ name: 'library', tab: 'playlists' })
  })

  it('says when no song meets the rules', async () => {
    await open({ tracks: [], trackCount: 0 })
    expect(screen.getByText('No songs match the rules right now')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Edit rules' })).toHaveLength(2)
    expect(within(await options()).getByRole('menuitem', { name: 'Save a fixed copy' })).toBeDisabled()
  })

  it('cannot be changed offline', async () => {
    useConnectivity.setState({ online: false })
    await open()
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Edit rules' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Playlist options' })).toBeNull()
  })

  it('is just a read-only list without the capability', async () => {
    capable(false)
    await open()
    expect(screen.getByText('Playlist')).toBeInTheDocument()
    expect(screen.queryByText(/at random/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit rules' })).toBeNull()
  })

  it('has its words in Spanish', async () => {
    setLanguagePref('es')
    await open()
    expect(screen.getByText('Lista inteligente')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Editar reglas' })).toBeInTheDocument()
  })
})

describe('around it', () => {
  it('has no tile without the capability', async () => {
    capable(false)
    render(<LibraryPage tab="playlists" />)
    expect((await screen.findAllByRole('button', { name: /New playlist/ }))[0]).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Smart playlist/ })).toBeNull()
  })

  it('has the tile next to "New playlist" when there are lists', async () => {
    h.api.libraryPlaylists.mockResolvedValue(page([smart()]))
    render(<LibraryPage tab="playlists" />)
    expect(await screen.findByRole('button', { name: /Fills itself/ })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Calm ones.*Smart playlist/ })).toBeInTheDocument()
  })

  it('marks cards and the sidebar, only with the capability', async () => {
    h.api.libraryPlaylists.mockResolvedValue(page([smart()]))
    const card = render(<MediaCard card={{ kind: 'playlist', item: smart() }} />)
    expect(screen.getByRole('link', { name: /Smart playlist/ })).toBeInTheDocument()
    card.unmount()
    render(<Sidebar />)
    expect(await screen.findByRole('button', { name: /Calm ones.*Smart playlist/ })).toBeInTheDocument()
    act(() => capable(false))
    expect(screen.queryByRole('button', { name: /Smart playlist/ })).toBeNull()
  })

  it('is not offered when adding songs to a playlist', async () => {
    h.api.libraryPlaylists.mockResolvedValue(page([smart()]))
    expect(await fetchEditablePlaylists(h.api)).toEqual([])
  })
})
