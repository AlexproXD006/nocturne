/** Ground and letter of the people with no photo. */
const TONES = [
  ['#f0a6cc', '#3c0f2a'],
  ['#9fe0bd', '#0c3521'],
  ['#ffce85', '#402600'],
  ['#aab6ff', '#141c52'],
  ['#ffa08c', '#47130a'],
  ['#cde58a', '#273600'],
  ['#8fdbe8', '#06323b']
] as const

/** Always the same tone for the same person. */
export function toneOf(id: string): (typeof TONES)[number] {
  let h = 0
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return TONES[h % TONES.length]!
}
