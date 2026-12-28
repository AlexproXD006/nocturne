// Builds the same React renderer as a static web bundle.
//  - default mode:  dist-web/    (base './')  for Capacitor (Android)
//  - --mode hosted: dist-hosted/ (base '/app/') served by the Nocturne server itself under /app (the landing lives at /),
//                   with VITE_HOSTED=true (cookie session, no server field) and a service worker (sw.js)
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import { build as bundle, defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

/** Names and contents of `files` (relative to `dir`): any change gives a new stored version. */
export function appCacheId(dir: string, files: readonly string[]): string {
  const hash = createHash('sha256')
  for (const file of [...files].sort()) {
    hash.update(`${file}\0`).update(createHash('sha256').update(readFileSync(resolve(dir, file))).digest())
  }
  return hash.digest('hex').slice(0, 12)
}

/** Compiles src/sw/sw.ts into <outDir>/sw.js, with the list of this build's files inside. */
function serviceWorker(): Plugin {
  let outDir = ''
  return {
    name: 'nocturne-service-worker',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    // By now the public files (icons, manifest) have been copied too.
    async writeBundle() {
      const files = readdirSync(outDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => relative(outDir, resolve(entry.parentPath, entry.name)).split(sep).join('/'))
        .filter((file) => /^(index\.html|manifest\.json|[^/]+\.(png|svg|ico)|assets\/(?!.*\.map$).+)$/.test(file))
        .sort()
      const id = appCacheId(outDir, files)
      await bundle({
        configFile: false,
        envDir: false,
        publicDir: false,
        logLevel: 'warn',
        define: { __APP_FILES__: JSON.stringify(files), __APP_CACHE_ID__: JSON.stringify(id) },
        build: {
          outDir,
          emptyOutDir: false,
          minify: false,
          target: 'es2022',
          modulePreload: false,
          rolldownOptions: {
            input: resolve(__dirname, 'src/sw/sw.ts'),
            output: { format: 'iife', entryFileNames: 'sw.js' }
          }
        }
      })
    }
  }
}

export default defineConfig(({ mode }) => {
  const hosted = mode === 'hosted'
  return {
    root: resolve(__dirname, 'src/renderer'),
    base: hosted ? '/app/' : './',
    envDir: __dirname,
    resolve: {
      alias: { '@': resolve(__dirname, 'src/renderer/src') }
    },
    define: {
      __APP_VERSION__: JSON.stringify(process.env.npm_package_version ?? '1.0.0'),
      ...(hosted ? { 'import.meta.env.VITE_HOSTED': JSON.stringify('true') } : {})
    },
    plugins: [react(), tailwindcss(), ...(hosted ? [serviceWorker()] : [])],
    build: {
      outDir: resolve(__dirname, hosted ? 'dist-hosted' : 'dist-web'),
      emptyOutDir: true,
      target: 'es2022',
      // clip.html: what the server opens to draw the lyric videos itself.
      ...(hosted ? { rolldownOptions: { input: ['index.html', 'clip.html'].map((page) => resolve(__dirname, 'src/renderer', page)) } } : {})
    }
  }
})
