/** Safari and the other browsers of an iPhone or iPad, also from the home screen; not the sideloaded app. */
export function inIosBrowser(): boolean {
  if (typeof navigator === 'undefined') return false
  if ((globalThis as { Capacitor?: { isNativePlatform?(): boolean } }).Capacitor?.isNativePlatform?.()) return false
  // An iPad says it is a Mac, but Macs have no touch screen.
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
}
