import { describe, expect, it } from 'vitest'
import { fold, osaDistance, searchTracks } from '@/lib/searchRank'
import type { Track } from '@/api/types'
import data from '../data/search_cases.json'
import { track } from '../helpers/fixtures'

interface Case {
  q: string
  first?: string
  top3?: string
  none?: boolean
}

const library: Track[] = data.tracks.map((t) =>
  track(t.id, { title: t.title, artists: t.artists.map((name) => ({ id: name, name })), album: { id: t.album, title: t.album } })
)

describe('shared search cases', () => {
  it.each(data.cases as Case[])('$q', (c) => {
    const found = searchTracks(library, c.q).map((t) => t.id)
    if (c.none) expect(found).toEqual([])
    else if (c.first) expect(found[0]).toBe(c.first)
    else expect(found.slice(0, 3)).toContain(c.top3)
  })
})

describe('searchRank', () => {
  it('folds accents, case, symbols and apostrophes', () => {
    expect(fold('DeBÍ TiRAR MáS FOToS')).toBe('debi tirar mas fotos')
    expect(fold('A$AP')).toBe('asap')
    expect(fold("Don't  «stop» — now_!")).toBe('dont stop now')
    expect(fold('@b €uro Straße ´s')).toBe('ab euro strasse s')
  })

  it('computes the OSA distance with a cutoff', () => {
    expect(osaDistance('abcd', 'abdc', 1)).toBe(1)
    expect(osaDistance('abcd', 'abcdefg', 1)).toBe(2)
    expect(osaDistance('abxd', 'abcdefg', 1, true)).toBe(1)
    expect(osaDistance('abcd', 'wxyz', 2)).toBe(3)
  })

  it('puts the most played first and honours the limit', () => {
    const list = [track('a', { title: 'Marejada' }), track('b', { title: 'Marejada Nocturna' })]
    expect(searchTracks(list, 'mare').map((t) => t.id)).toEqual(['a', 'b'])
    expect(searchTracks(list, 'mare', { plays: { b: 30 } }).map((t) => t.id)).toEqual(['b', 'a'])
    expect(searchTracks(list, 'mare', { limit: 1 })).toHaveLength(1)
  })

  it('copes with odd queries', () => {
    for (const q of ['!!!', '🎵', '%', '_', 'a'.repeat(300), 'a '.repeat(200)]) expect(() => searchTracks(library, q)).not.toThrow()
    expect(searchTracks(library, '%_"')).toEqual([])
  })

  it('searches 2500 songs in under 60 ms once indexed', () => {
    const many = Array.from({ length: 2500 }, (_, i) =>
      track(`p${i}`, {
        title: `Canción número ${i} de la noche ${(i * 7) % 997}`,
        artists: [{ id: 'x', name: `Artista ${i % 300}` }],
        album: { id: 'al', title: `Álbum ${i % 250}` }
      })
    )
    searchTracks(many, 'noche')
    let worst = 0
    for (const q of ['cancion noche', 'artista 12 numero', 'cancoin nmuero', 'cancionnumero', 'a']) {
      let best = Infinity
      for (let i = 0; i < 5; i++) {
        const started = performance.now()
        expect(searchTracks(many, q).length).toBeGreaterThan(0)
        best = Math.min(best, performance.now() - started)
      }
      worst = Math.max(worst, best)
    }
    console.log(`slowest offline query ${worst.toFixed(1)} ms (best of 5)`)
    expect(worst).toBeLessThan(60)
  })
})
