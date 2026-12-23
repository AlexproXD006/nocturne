import { describe, expect, it } from 'vitest'
import { genreBackground, genreHue, genreLabel } from '@/lib/genres'
import { contrastRatio, relativeLuminance } from '@/lib/color'
import { setLanguagePref, t } from '@/i18n'

const NAMES = [
  'Pop', 'Rap/Hip Hop', 'Reggaeton', 'Rock', 'Dance', 'R&B', 'Alternative', 'Electro', 'Folk', 'Reggae', 'Jazz', 'Salsa',
  'Classical', 'Films/Games', 'Metal', 'Soul & Funk', 'African Music', 'Asian Music', 'Blues', 'Brazilian Music', 'Cumbia',
  'Indian Music', 'Kids', 'Latin Music'
]

describe('genreLabel', () => {
  it('keeps the English names but for three', () => {
    const renamed: Record<string, string> = { 'Rap/Hip Hop': 'Hip hop', Electro: 'Electronic', 'Latin Music': 'Latin' }
    expect(NAMES.map((n) => genreLabel(n, t))).toEqual(NAMES.map((n) => renamed[n] ?? n))
  })

  it('translates them into Spanish', () => {
    setLanguagePref('es')
    expect(NAMES.map((n) => genreLabel(n, t))).toEqual([
      'Pop', 'Rap y hip hop', 'Reguetón', 'Rock', 'Dance', 'R&B', 'Alternativa', 'Electrónica', 'Folk', 'Reggae', 'Jazz', 'Salsa',
      'Clásica', 'Cine y videojuegos', 'Metal', 'Soul y funk', 'Africana', 'Asiática', 'Blues', 'Brasileña', 'Cumbia',
      'India', 'Infantil', 'Latina'
    ])
  })

  it('leaves unknown names alone', () => {
    setLanguagePref('es')
    expect(genreLabel('Bolero', t)).toBe('Bolero')
    expect(genreLabel('toString', t)).toBe('toString')
  })

})

/** sRGB (0..255) of a CSS hsl() colour. */
function hslToRgb(css: string): number[] {
  const [h, s, l] = css.match(/[\d.]+/g)!.map(Number) as [number, number, number]
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100)
  return [0, 8, 4].map((n) => {
    const k = (n + h / 30) % 12
    return 255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))
  })
}

describe('genre cards', () => {
  it('spreads the known genres by the golden angle and keeps a hue per name', () => {
    expect(NAMES.slice(0, 4).map(genreHue)).toEqual([0, 137.5, 275, 52.5])
    expect(new Set(NAMES.map(genreHue)).size).toBe(NAMES.length)
    expect(genreHue('Bolero')).toBe(genreHue('Bolero'))
    expect(genreBackground('Rap/Hip Hop')).toBe('hsl(137.5, 45%, 28%)')
  })

  it('keeps both texts readable on every hue', () => {
    const hues = [...NAMES.map(genreHue), ...Array.from({ length: 360 }, (_, h) => h)]
    const lum = ([r, g, b]: number[]): number => relativeLuminance({ r: r!, g: g!, b: b! })
    const card = genreBackground('Pop')
    for (const hue of hues) {
      const back = hslToRgb(card.replace(/\(0,/, `(${hue},`))
      // White for the name, 85 % white for the number of songs (see GenreGrid).
      for (const alpha of [1, 0.85]) {
        const text = back.map((c) => 255 * alpha + c * (1 - alpha))
        expect(contrastRatio(lum(text), lum(back))).toBeGreaterThanOrEqual(4.5)
      }
    }
  })
})
