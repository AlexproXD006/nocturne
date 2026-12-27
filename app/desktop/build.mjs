// Builds the Windows app and its installer: `npm run dist:win`, after the page has been built into out/renderer.
//   node desktop/build.mjs [--target <triple>]     (default: the one of this computer)
// On Windows it needs Rust and NSIS; on Linux also the mingw-w64 compiler, with --target x86_64-pc-windows-gnu.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const app = resolve(here, '..')
const { version } = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'))
const at = process.argv.indexOf('--target')
const target = at > 0 ? process.argv[at + 1] : null
const run = (command, args, options = {}) => execFileSync(command, args, { stdio: 'inherit', cwd: here, ...options })

run('cargo', ['build', '--release', '--locked', '-p', 'nocturne', ...(target ? ['--target', target] : [])])

const built = join(process.env.CARGO_TARGET_DIR ?? join(here, 'target'), ...(target ? [target] : []), 'release')
const files = join(built, 'installer')
rmSync(files, { recursive: true, force: true })
mkdirSync(files, { recursive: true })
copyFileSync(join(built, 'nocturne.exe'), join(files, 'Nocturne.exe'))
// The MSVC build has it inside.
if (target?.endsWith('-gnu')) copyFileSync(join(built, 'WebView2Loader.dll'), join(files, 'WebView2Loader.dll'))
copyFileSync(join(app, '..', 'LICENSE'), join(files, 'LICENSE.txt'))
copyFileSync(join(app, '..', 'THIRD-PARTY.md'), join(files, 'THIRD-PARTY.md'))

// Microsoft's own small installer of WebView2, for a computer that has none.
const webview2 = join(built, 'MicrosoftEdgeWebview2Setup.exe')
if (!existsSync(webview2)) {
  const res = await fetch('https://go.microsoft.com/fwlink/p/?LinkId=2124703')
  if (!res.ok || !new URL(res.url).hostname.endsWith('.microsoft.com')) throw new Error(`WebView2: HTTP ${res.status} from ${res.url}`)
  writeFileSync(webview2, Buffer.from(await res.arrayBuffer()))
}

const out = join(app, 'release')
mkdirSync(out, { recursive: true })
const installer = join(out, `Nocturne-Setup-${version}-x64.exe`)
const makensis = [process.env.MAKENSIS, 'C:\\Program Files (x86)\\NSIS\\makensis.exe'].find((p) => p && existsSync(p)) ?? 'makensis'
const define = { VERSION: version, NUMBERS: version.split('-')[0], FILES: files, OUT: installer, WEBVIEW2: webview2 }
// The program is a single file, so it is its own portable version.
if (!target?.endsWith('-gnu')) copyFileSync(join(files, 'Nocturne.exe'), join(out, `Nocturne-Portable-${version}-x64.exe`))
run(makensis, ['-V2', ...Object.entries(define).map(([k, v]) => `-D${k}=${v}`), 'nocturne.nsi'], { cwd: join(here, 'installer') })
console.log(`${installer}  ${(statSync(installer).size / 1024 / 1024).toFixed(1)} MB`)
