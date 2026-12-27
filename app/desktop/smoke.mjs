// Tries the installer and the app on a real Windows (CI only: it installs and removes Nocturne for the current user).
// Installs the last Electron version, leaves a session and a song as it would, updates to the new one the way the app
// itself does, looks at the page through the web view's debugging port, and removes it all.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32' || !process.env.CI) throw new Error('Only for CI on Windows')
const OLD = '1.5.0'
const app = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { version } = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'))
const shots = join(app, 'desktop', 'target', 'smoke')
const dir = join(process.env.LOCALAPPDATA, 'Programs', 'Nocturne')
const data = join(process.env.APPDATA, 'Nocturne')
const exe = join(dir, 'Nocturne.exe')
const errors = join(process.env.TEMP, 'nocturne-error.txt')
const wait = (ms) => new Promise((done) => setTimeout(done, ms))
const until = async (what, test, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(500)) {
    const got = await Promise.resolve().then(test).catch(() => null)
    if (got) return got
  }
  throw new Error(`Gave up waiting: ${what}`)
}
let failed = 0
const results = []
const check = (name, ok, got) => {
  if (!ok) failed++
  console.log(ok ? '✓' : '✗', name, ok ? '' : JSON.stringify(got))
  results.push(`${ok ? '✓' : '✗'} ${name}${ok ? '' : ` ${JSON.stringify(got)}`}`)
}
// As an annotation of the run too, which can be read without signing in to GitHub.
process.on('exit', (code) => {
  const text = [...results, code ? 'FAILED' : 'ALL GOOD'].join('\n')
  console.log(`::${code ? 'error' : 'notice'} title=Windows smoke test::${text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`)
})
process.on('uncaughtException', async (e) => {
  results.push(`✗ ${e.status === undefined ? '' : `exit code ${e.status} `}${e.stack}`)
  const look = async (what, get) => results.push(`  ${what}: ${await Promise.resolve().then(get).catch((x) => x.message)}`.slice(0, 1500))
  await look('its error file', () => (existsSync(errors) ? readFileSync(errors, 'utf8') : 'none'))
  await look('windows', () => powershell("Get-Process Nocturne | ForEach-Object { \"$($_.Id) [$($_.MainWindowTitle)] responding=$($_.Responding)\" }"))
  await look('web view', () => powershell("Get-CimInstance Win32_Process -Filter \"name='msedgewebview2.exe'\" | Select-Object -First 1 | ForEach-Object { $_.CommandLine }"))
  await look('its pages', async () => (await fetch('http://127.0.0.1:9333/json')).text())
  await look('its folders', () => [data, join(process.env.LOCALAPPDATA, 'Nocturne')].map((d) => (existsSync(d) ? readdirSync(d).join(' ') : 'no ' + d)).join(' | '))
  process.exit(1)
})
const powershell = (script) => execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim()
const running = () => powershell('(Get-Process Nocturne -ErrorAction SilentlyContinue | Measure-Object).Count') !== '0'
const stop = () => powershell('Get-Process Nocturne -ErrorAction SilentlyContinue | Stop-Process -Force')

rmSync(shots, { recursive: true, force: true })
mkdirSync(shots, { recursive: true })

// 1. The Electron version, opened once so that it leaves its files.
const old = join(process.env.TEMP, `Nocturne-Setup-${OLD}-x64.exe`)
const res = await fetch(`https://github.com/${process.env.GITHUB_REPOSITORY}/releases/download/v${OLD}/Nocturne-Setup-${OLD}-x64.exe`)
if (!res.ok) throw new Error(`The old installer: HTTP ${res.status}`)
writeFileSync(old, Buffer.from(await res.arrayBuffer()))
execFileSync(old, ['/S'])
await until('the old version installed', () => existsSync(join(dir, 'resources', 'app.asar')))
spawn(exe, { detached: true, stdio: 'ignore' }).unref()
await until('the old version to leave its data', () => existsSync(join(data, 'Local Storage', 'leveldb', 'CURRENT')))
await wait(5000)
stop()
await wait(1500)
const id = 'smoke-song'
const file = createHash('sha256').update(id).digest('hex').slice(0, 40)
mkdirSync(join(data, 'offline', 'audio'), { recursive: true })
const wav = Buffer.alloc(44 + 88200)
wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16)
wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(44100, 24); wav.writeUInt32LE(88200, 28)
wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(88200, 40)
writeFileSync(join(data, 'offline', 'audio', file), wav)
writeFileSync(join(data, 'offline', 'index.json'), JSON.stringify({ [id]: { bytes: wav.length, pinned: true, lastPlayed: 1, mime: 'audio/wav' } }))

// 2. The new one over it, with what the old one passes, and open again at the end.
// By policy: the environment variable is not heeded in a program with administrator rights, as everything is here.
execFileSync('reg', ['add', 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments', '/v', 'Nocturne.exe', '/d', '--remote-debugging-port=9333', '/f'])
execFileSync(join(app, 'release', `Nocturne-Setup-${version}-x64.exe`), ['/S', '--updated', '--force-run'])
check('nothing of the old version is left', !existsSync(join(dir, 'resources')) && existsSync(exe), existsSync(dir) && readdirSync(dir))
await until('the new version to open by itself', running)

// 3. The page.
const page = await until('the page', async () => (await (await fetch('http://127.0.0.1:9333/json')).json()).find((t) => t.type === 'page' && t.url.includes('tauri.localhost')))
const socket = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail })
let last = 0
const send = (method, params = {}) => new Promise((done, fail) => {
  const mine = ++last
  const listen = ({ data }) => {
    const m = JSON.parse(data)
    if (m.id !== mine) return
    socket.removeEventListener('message', listen)
    if (m.error) fail(new Error(m.error.message))
    else done(m.result)
  }
  socket.addEventListener('message', listen)
  socket.send(JSON.stringify({ id: mine, method, params }))
})
const js = async (code) => {
  const { result, exceptionDetails } = await send('Runtime.evaluate', { expression: `(async()=>{${code}})()`, awaitPromise: true, returnByValue: true })
  return exceptionDetails ? { ERROR: exceptionDetails.exception?.description ?? exceptionDetails.text } : result.value
}
const shot = async (name) => writeFileSync(join(shots, `${name}.png`), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'))
await wait(4000)
const info = await js('return nocturne.app.info()')
check('it is this version, with Windows keeping its secrets', info?.version === version && info.platform === 'win32' && info.secureStorage === true, info)
check('the page is drawn', (await js('return document.body.innerText.trim().length')) > 20)
check('a secret comes back', (await js('await nocturne.secure.set("smoke.key","tóken");return nocturne.secure.get("smoke.key")')) === 'tóken')
check('and is not readable on the disk', !readFileSync(join(data, 'session.json'), 'latin1').includes(Buffer.from('tóken').toString('base64')))
check('it can update itself', (await js('return nocturne.update.supported()')) === true)
const list = await js('return nocturne.offline.list()')
check('the songs downloaded before are there', list?.[0]?.id === id && list[0].pinned, list)
const played = await js(`const a=new Audio(nocturne.offline.urls.stored+'${id}');a.crossOrigin='anonymous';a.muted=true;await a.play();await new Promise(r=>setTimeout(r,600));return {t:a.currentTime,d:a.duration}`)
check('and they play', played?.t > 0.1 && Math.abs(played.d - 1) < 0.1, played)
check('its glass', ['acrylic', 'mica'].includes((await js('return nocturne.window.setBackdrop({enabled:true,scheme:"dark"})'))?.material) || Number(powershell('[Environment]::OSVersion.Version.Build')) < 22621)
await shot('page')
powershell(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $s=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $b=New-Object Drawing.Bitmap $s.Width,$s.Height; [Drawing.Graphics]::FromImage($b).CopyFromScreen(0,0,0,0,$b.Size); $b.Save('${join(shots, 'screen.png')}')`)
const links = 'HKCU:\\Software\\Classes\\nocturne'
const command = () => powershell(`(Get-Item '${links}\\shell\\open\\command' -ErrorAction SilentlyContinue).GetValue('')`)
check('its links open it', command() === `"${exe}" "%1"`, command())
await js('window.told=0;nocturne.links.onArrival(()=>window.told++)')
powershell("Start-Process 'nocturne://open?lista=smoke-token&server=https%3A%2F%2Fmusic.example.com'")
await until('a link to arrive', () => js('return window.told>0'), 15_000).catch(() => check('a link reaches the open app', false))
const id0 = powershell(`$f=(New-Object -ComObject Shell.Application).Namespace([Environment]::GetFolderPath('Programs')); $f.ParseName('Nocturne.lnk').ExtendedProperty('System.AppUserModel.ID')`)
check('the shortcut has the app id', id0 === 'es.alexcloudweb.nocturne', id0)

// 4. Closing it and removing it.
await js('nocturne.window.close()').catch(() => {})
await until('it to close', () => !running(), 15_000).catch(() => check('it closes', false))
check('it remembers its window', existsSync(join(data, 'window-state.json')))
execFileSync(join(dir, 'Uninstall Nocturne.exe'), ['/S'])
await until('it to be removed', () => !existsSync(exe), 20_000).catch(() => check('it is removed', false))
check('its links are gone', powershell(`Test-Path '${links}'`) === 'False')
check('the user keeps their things', existsSync(join(data, 'offline', 'audio', file)))
check('nothing went wrong on the way', !existsSync(errors), existsSync(errors) && readFileSync(errors, 'utf8'))
console.log(failed ? `${failed} FAILED` : 'ALL GOOD')
process.exit(failed ? 1 : 0)
