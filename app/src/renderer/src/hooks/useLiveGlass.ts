import { useLayoutEffect, type RefObject } from 'react'
import { useSettings } from '../store/settings'
import { displacementMap, lensFilter } from '../lib/glass27/liveLens'

/** Only Chromium runs an SVG filter over what is behind an element (Safari and Firefox take it for no filter at all). */
export const canBend = (): boolean => typeof navigator !== 'undefined' && 'userAgentData' in navigator && typeof CSS !== 'undefined' && CSS.supports('backdrop-filter', 'url(#a)')

const SVG = 'http://www.w3.org/2000/svg'
let count = 0

/** When the picture of a filter is there. After a second it is taken as such: worst case, no bend. */
const loaded = (image: Element): Promise<void> =>
  new Promise((done) => {
    const late = setTimeout(done, 1000)
    image.addEventListener('load', () => {
      clearTimeout(late)
      done()
    }, { once: true })
  })

/** Glass27: a menu or a dialog bends the page behind it. Sets `--live-glass`, which glass27.css uses instead of the blur. */
export function useLiveGlass(ref: RefObject<HTMLElement | null>): void {
  const on = useSettings((s) => s.theme === 'glass27' && !s.clear.reduceTransparency)
  useLayoutEffect(() => {
    const el = ref.current
    // On a phone these are sheets from side to side, with their buttons over the rim: there it only frosts.
    if (!on || !el || !canBend() || !matchMedia('(min-width: 768px)').matches) return
    let turn = 0
    const holder = document.createElementNS(SVG, 'svg')
    holder.setAttribute('aria-hidden', 'true')
    holder.style.cssText = 'position:absolute;width:0;height:0'
    document.body.append(holder)
    const make = async (): Promise<void> => {
      const mine = ++turn
      // The size it is laid out at, whatever its opening animation is doing.
      const [w, h] = [el.offsetWidth, el.offsetHeight]
      if (w < 8 || h < 8) return
      const { width, height, data } = displacementMap(w, h, parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0)
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.putImageData(new ImageData(data, width, height), 0, 0)
      const map = canvas.toDataURL()
      // Chromium does not paint again when the picture inside a filter arrives, so the plain blur stays until the
      // filter has it, and only then is it named. A new name each time, for the same reason.
      const id = `live-glass-${++count}`
      const spare = document.createElementNS(SVG, 'g')
      spare.innerHTML = lensFilter(id, map, w, h)
      holder.append(spare)
      await loaded(spare.querySelector('feImage')!)
      if (turn !== mine) return spare.remove()
      el.style.setProperty('--live-glass', `url(#${id})`)
      for (const old of [...holder.children]) if (old !== spare) old.remove()
    }
    const sizes = new ResizeObserver(() => void make())
    sizes.observe(el)
    return () => {
      turn = -1
      sizes.disconnect()
      holder.remove()
      el.style.removeProperty('--live-glass')
    }
  }, [on, ref])
}
