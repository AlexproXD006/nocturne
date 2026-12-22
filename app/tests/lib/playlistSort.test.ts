import { beforeEach, describe, expect, it } from 'vitest'
import { savedSort, saveSort, sortedOrder } from '@/lib/playlistSort'
import type { PlaylistTrack } from '@/api/types'

const t = (title: string, album: string | null, addedAt?: string): PlaylistTrack =>
  ({ id: title, title, album: album ? { id: album, title: album } : null, artists: [], duration: 1, artwork: [], addedAt }) as unknown as PlaylistTrack
const LIST = [t('Órbita', 'Zeta', '2026-01-02T00:00:00Z'), t('andén 10', null, '2026-03-01T00:00:00Z'), t('Andén 2', 'alfa', '2026-02-01T00:00:00Z'), t('Zumo', 'Alfa', '2026-02-01T00:00:00Z')]
const names = (sort: Parameters<typeof sortedOrder>[1], list = LIST): string[] => sortedOrder(list, sort, 'es').map((i) => list[i]!.title)

describe('playlist order', () => {
  it('sorts by title without minding case or accents, numbers as numbers', () => {
    expect(names('title')).toEqual(['Andén 2', 'andén 10', 'Órbita', 'Zumo'])
  })
  it('sorts by album, keeping the playlist order inside each one; songs without album last', () => {
    expect(names('album')).toEqual(['Andén 2', 'Zumo', 'Órbita', 'andén 10'])
  })
  it('puts the latest additions first; without dates, the end of the list is the newest', () => {
    expect(names('added')).toEqual(['andén 10', 'Zumo', 'Andén 2', 'Órbita'])
    expect(names('added', LIST.map((x) => ({ ...x, addedAt: undefined })))).toEqual(['Zumo', 'Andén 2', 'andén 10', 'Órbita'])
    expect(names('added', [...LIST, t('Nueva', null)])[0]).toBe('Nueva')
  })
  it('custom keeps the order and nothing changes the list itself', () => {
    const before = [...LIST]
    names('title')
    expect(names('custom')).toEqual(LIST.map((x) => x.title))
    expect(LIST).toEqual(before)
  })
})

describe('remembered per playlist', () => {
  beforeEach(() => localStorage.clear())
  it('saves, restores and ignores junk', () => {
    saveSort('p1', 'album')
    expect([savedSort('p1'), savedSort('p2')]).toEqual(['album', 'custom'])
    saveSort('p1', 'custom')
    expect(savedSort('p1')).toBe('custom')
    localStorage.setItem('nocturne.playlist-sort.v1', '{"p1":"hack"}')
    expect(savedSort('p1')).toBe('custom')
  })
})
