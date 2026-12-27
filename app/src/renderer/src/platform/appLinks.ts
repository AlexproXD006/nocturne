import type { NocturneBridge } from '../../../shared/ipc'

/** The desktop app: the link it was opened with, and those that arrive while it is open. */
export function listenForDesktopLinks(links: NonNullable<NocturneBridge['links']>, receive: (url: string) => void): void {
  const take = (): void => {
    links.take().then(
      (url) => {
        if (url) receive(url)
      },
      () => undefined
    )
  }
  links.onArrival(take)
  take()
}

/** Whether the web player runs in a browser tab, and not installed as an app from the browser. */
export function inBrowserTab(): boolean {
  const standalone = matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true
  return !standalone
}
