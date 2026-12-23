import type { MessageKey, TFn } from '../i18n'

/** The genre names the server sends (in English) that have their own translation. */
const LABELS: Record<string, MessageKey> = {
  Pop: 'genre.pop',
  'Rap/Hip Hop': 'genre.rap',
  Reggaeton: 'genre.reggaeton',
  Rock: 'genre.rock',
  Dance: 'genre.dance',
  'R&B': 'genre.rnb',
  Alternative: 'genre.alternative',
  Electro: 'genre.electro',
  Folk: 'genre.folk',
  Reggae: 'genre.reggae',
  Jazz: 'genre.jazz',
  Salsa: 'genre.salsa',
  Classical: 'genre.classical',
  'Films/Games': 'genre.films',
  Metal: 'genre.metal',
  'Soul & Funk': 'genre.soul',
  'African Music': 'genre.african',
  'Asian Music': 'genre.asian',
  Blues: 'genre.blues',
  'Brazilian Music': 'genre.brazilian',
  Cumbia: 'genre.cumbia',
  'Indian Music': 'genre.indian',
  Kids: 'genre.kids',
  'Latin Music': 'genre.latin'
}

export function genreLabel(name: string, tr: TFn): string {
  return Object.prototype.hasOwnProperty.call(LABELS, name) ? tr(LABELS[name]!) : name
}

const NAMES = Object.keys(LABELS)

/** The hue of a genre: known ones are spread by the golden angle, the rest come from their name. */
export function genreHue(name: string): number {
  const at = NAMES.indexOf(name)
  if (at >= 0) return (at * 137.5) % 360
  let hash = 0
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  return hash % 360
}

/** Dark enough for white text whatever the hue. */
export function genreBackground(name: string): string {
  return `hsl(${genreHue(name)}, 45%, 28%)`
}
