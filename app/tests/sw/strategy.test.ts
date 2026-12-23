import { describe, expect, it } from 'vitest'
import { cachesToDelete, decide } from '../../src/sw/strategy'
import { OFFLINE_DB, OFFLINE_STORES } from '@/platform/offline/kv'

const SCOPE = 'https://music.test/app/'

function request(path: string, init: { method?: string; mode?: RequestMode; headers?: HeadersInit } = {}) {
  return {
    method: init.method ?? 'GET',
    url: new URL(path, SCOPE).href,
    mode: init.mode ?? 'cors',
    headers: new Headers(init.headers)
  }
}

describe('decide', () => {
  it.each([
    ['/app/', 'navigate', 'page'],
    ['/app/?sw=on', 'navigate', 'page'],
    ['/app/assets/index-abc.js', 'cors', 'asset'],
    ['/app/assets/inter-abc.woff2', 'cors', 'asset'],
    ['/app/manifest.json', 'cors', 'fresh'],
    ['/app/icon-192.png', 'no-cors', 'fresh'],
    ['/app/icon.svg', 'no-cors', 'fresh'],
    ['/app/sw.js', 'cors', 'pass'],
    ['/app/index.html', 'cors', 'pass'],
    ['/', 'navigate', 'pass'],
    ['/app', 'navigate', 'pass'],
    ['/v1/info', 'cors', 'pass'],
    ['/v1/stream/abc', 'no-cors', 'pass'],
    ['/app/../v1/x', 'cors', 'pass'],
    ['/app/%2e%2e/v1/x', 'navigate', 'pass'],
    ['/descargar/nocturne.apk', 'navigate', 'pass'],
    ['https://other.test/app/assets/x.js', 'cors', 'pass']
  ] as const)('%s (%s) -> %s', (path, mode, expected) => {
    expect(decide(request(path, { mode }), SCOPE)).toBe(expected)
  })

  it('stays out of range requests and of anything but GET', () => {
    expect(decide(request('/app/assets/x.js', { headers: { Range: 'bytes=0-1' } }), SCOPE)).toBe('pass')
    expect(decide(request('/app/assets/x.js', { method: 'POST' }), SCOPE)).toBe('pass')
    expect(decide(request('/app/', { method: 'HEAD', mode: 'navigate' }), SCOPE)).toBe('pass')
  })
})

describe('cachesToDelete', () => {
  it('keeps the current cache and the newest other one', () => {
    const keys = ['nocturne-app-a', 'nocturne-app-b', 'nocturne-app-c']
    expect(cachesToDelete(keys, 'nocturne-app-c')).toEqual(['nocturne-app-a'])
    // Rolled back to a version whose cache already existed.
    expect(cachesToDelete(keys, 'nocturne-app-b')).toEqual(['nocturne-app-a'])
    expect(cachesToDelete(['nocturne-app-a', 'nocturne-app-b'], 'nocturne-app-b')).toEqual([])
  })

  it('never touches downloads or other caches', () => {
    const others = [OFFLINE_DB, ...OFFLINE_STORES, 'nocturne-offline-audio', 'other']
    const keys = [...others, 'nocturne-app-a', 'nocturne-app-b', 'nocturne-app-c']
    expect(cachesToDelete(keys, 'nocturne-app-c')).toEqual(['nocturne-app-a'])
  })
})
