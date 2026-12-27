import { useMemo, type CSSProperties } from 'react'
import type { Image } from '../api/types'
import { rgbString, toField } from '../lib/color'
import { pickImage } from '../lib/url'
import { usePalette } from './useAccent'

/** Style of a `.field`: its background takes the colour of the cover (the theme's own until it is known). */
export function useField(images: Image[] | undefined): CSSProperties {
  const palette = usePalette(pickImage(images, 120))
  const colour = palette?.dominant ?? palette?.vibrant ?? palette?.muted
  const value = colour ? rgbString(toField(colour)) : null
  return useMemo(() => (value ? ({ '--field': value } as CSSProperties) : {}), [value])
}
