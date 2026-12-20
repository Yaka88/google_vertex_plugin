// Dist installs cannot resolve package dependencies; edit scripts/browser.mjs and run scripts/sync-browser.mjs.
import { execFileSync, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, posix, resolve, win32 } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { processExists } from './proc.mjs'

const fail = (code, message) => Object.assign(new Error(message), { code })
const timedOut = (message) => Object.assign(fail('cdp_timeout', message), { name: 'TimeoutError' })
const isFile = (file) => { try { return statSync(file).isFile() } catch { return false } }

// Edge on Windows may relaunch itself through its compatibility layer
// (msRelaunchNoCompatLayer). The restarted process does not inherit the CDP
// pipe descriptors 3/4 handed to the first one, so a --remote-debugging-pipe
// connection breaks even though a window appears. Chromium's own switch
// disables that relaunch; Playwright carries it for the same reason. Match
// both executable spellings used across platforms (msedge.exe, Microsoft
// Edge.app/Contents/MacOS/Microsoft Edge, /usr/bin/microsoft-edge). The
const executableName = (file) => String(file ?? '').split(/[\\/]+/).pop() ?? ''

// Match the executable name, not the whole path: a Chrome under
// C:\tools\msedge-cache\chrome.exe is not Edge. These names cover Windows
// msedge.exe, macOS "Microsoft Edge" and Linux microsoft-edge. Keep the flag
// applied on every platform, as in #1432: only Edge executables match, and
// Chromium ignores unknown switches harmlessly.
const EDGE_RE = /^(?:msedge|microsoft[- ]edge)(?:\.exe)?$/i
export const edgeCompatArgs = (executable) =>
  EDGE_RE.test(executableName(executable)) ? ['--edge-skip-compat-layer-relaunch'] : []

// Output in UTF-8, so a Chinese install path arrives whole.
const WINDOWS_DEFAULT_PROBE = String.raw`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$choice = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice' -ErrorAction SilentlyContinue
if ($choice.ProgId) {
  $command = Get-ItemProperty ('Registry::HKEY_CLASSES_ROOT\' + $choice.ProgId + '\shell\open\command') -ErrorAction SilentlyContinue
  if ($command -and $command.'(default)') { $command.'(default)' }
}
`

const defaultCommand = () => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_DEFAULT_PROBE], { encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })

export function windowsBrowserPath(command) {
  const match = /^(?:"([^"]+\.exe)"|(.+?\.exe))(?:\s|$)/i.exec(String(command ?? '').trim())
  const path = (match?.[1] ?? match?.[2] ?? '').trim()
  return win32.isAbsolute(path) && /^(chrome|msedge|chromium|brave)\.exe$/i.test(win32.basename(path)) ? path : undefined
}

export function browserCandidatePaths({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES || env.ProgramFiles, env['PROGRAMFILES(X86)'] || env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean)
    const paths = ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe', 'BraveSoftware/Brave-Browser/Application/brave.exe']
    return paths.flatMap(file => roots.map(root => win32.join(root, file)))
      .concat(env.LOCALAPPDATA ? [win32.join(env.LOCALAPPDATA, 'Chromium/Application/chrome.exe')] : [])
  }
  if (platform === 'darwin') {
    const roots = ['/Applications']
    if (env.HOME) roots.push(posix.join(env.HOME, 'Applications'))
    return ['Google Chrome', 'Microsoft Edge', 'Chromium', 'Brave Browser'].flatMap(name =>
      roots.map(root => posix.join(root, `${name}.app`, 'Contents', 'MacOS', name)))
  }
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge', '/snap/bin/chromium', '/opt/google/chrome/chrome', '/usr/bin/brave-browser', '/usr/bin/brave', '/opt/brave.com/brave/brave']
}

export function browserCandidates({ explicit, preferred, edgeFirst = false, platform = process.platform, env = process.env, exists = isFile, defaultBrowser } = {}) {
  const path = platform === 'win32' ? win32 : posix
  if (explicit) {
    const file = explicit.trim().replace(/^"(.*)"$/, '$1')
    if (!file) return []
    const one = path.resolve(/^~[\\/]/.test(file) ? path.join(env.HOME || env.USERPROFILE || homedir(), file.slice(2)) : file)
    if (exists(one)) return [one]
    const names = platform === 'win32' ? ['chrome.exe', 'msedge.exe', 'chromium.exe', 'brave.exe'] : ['chrome', 'chromium', 'google-chrome', 'msedge', 'brave', 'chrome.exe', 'msedge.exe', 'chromium.exe']
    if (/\.app$/i.test(one)) names.unshift(path.join('Contents', 'MacOS', path.basename(one).slice(0, -4)))
    return names.map(name => path.join(one, name)).filter(exists)
  }
  const paths = browserCandidatePaths({ platform, env })
  // defaultBrowser is the test seam for Windows default-browser discovery;
  // absent that, keep #2462's real registry probe (only in the real process
  // environment, so unit tests never read the host registry).
  const registered = defaultBrowser === undefined
    ? (platform === 'win32' && process.platform === 'win32' && env === process.env
      ? (() => { try { return windowsBrowserPath(defaultCommand()) } catch {} })()
      : undefined)
    : (typeof defaultBrowser === 'string' ? windowsBrowserPath(defaultBrowser) : undefined)
  if (edgeFirst) {
    const x86 = env['PROGRAMFILES(X86)'] || env['ProgramFiles(x86)']
    const rank = file => (EDGE_RE.test(executableName(file)) ? 0 : 2) + (x86 && file.startsWith(x86) ? 0 : 1)
    paths.sort((a, b) => rank(a) - rank(b))
  }
  if (registered) paths.unshift(registered)
  if (preferred) paths.unshift(...browserCandidates({ explicit: preferred, platform, env, exists }))
  return [...new Set(paths)].filter(exists)
}

export function cleanBrowserEnv(env) {
  const clean = { ...env }
  for (const key of ['__COMPAT_LAYER', 'COMPAT_LAYER', 'CHROME_HEADLESS', 'ELECTRON_RUN_AS_NODE']) delete clean[key]
  return clean
}

export function isExecutableFile(path, platform = process.platform) {
  if (!isFile(path)) return false
  try { accessSync(path, platform === 'win32' ? constants.F_OK : constants.X_OK); return true } catch { return false }
}

export function browserName(path) {
  const parts = String(path ?? '').split(/[\\/]+/).filter(Boolean)
  const base = parts.pop() ?? ''
  const stem = base.replace(/\.exe$/i, '')
  const key = stem.toLowerCase().replace(/[\s_]+/g, '-')
  // Windows Chromium also ships as chrome.exe; only the installation directory distinguishes it.
  const dirs = parts.join('/').toLowerCase()
  if (/^(msedge|microsoft-edge)(-(stable|beta|dev|canary))?$/.test(key)) return 'Edge'
  if (/^chromium(-browser)?$/.test(key) || (base.toLowerCase() === 'chrome.exe' && /(^|\/)chromium(\/|$)/.test(dirs))) return 'Chromium'
  if (/^(brave|brave-browser)(-(stable|beta|dev|nightly))?$/.test(key)) return 'Brave'
  if (key === 'chrome' || /^google-chrome(-(stable|beta|dev|unstable|canary|for-testing))?$/.test(key)) return 'Chrome'
  return stem
}

export function browserInstallations(paths, { numberFirst = true } = {}) {
  const seen = new Set(), installs = new Set(), counts = new Map(), entries = []
  for (const path of paths) {
    let real = path
    try { real = realpathSync(path) } catch {}
    const name = browserName(path)
    // A wrapper and a binary in the same installation can have different real paths.
    const cut = Math.max(real.lastIndexOf('/'), real.lastIndexOf('\\'))
    const key = `${name}\0${cut < 0 ? real : real.slice(0, cut)}`
    if (seen.has(real) || installs.has(key)) continue
    seen.add(real)
    installs.add(key)
    const ordinal = (counts.get(name) ?? 0) + 1
    counts.set(name, ordinal)
    entries.push({ path, name, ordinal })
  }
  return entries.map(({ path, name, ordinal }) => ({ path, label: counts.get(name) > 1 && (numberFirst || ordinal > 1) ? `${name} ${ordinal}` : name }))
}

export function browserArgs({ browser, profile, transport = 'port', headless = false, url = 'about:blank', args = [] }) {
  if (!profile || !browser || !['port', 'pipe', 'none'].includes(transport)) throw new TypeError('Expected a browser, profile and transport (port, pipe or none)')
  if (args.some(arg => /^--(?:user-data-dir|remote-debugging-)/.test(arg)) || url.startsWith('-')) throw new TypeError('Browser profile and transport must be set explicitly')
  // Chrome++ otherwise relaunches itself and loses the inherited debugging pipe (#1830).
  const portable = ['chrome++.ini', 'version.dll'].some(name => isFile(join(dirname(browser), name)))
  const debug = transport === 'port' ? ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'] : []
  if (transport === 'pipe') debug.push('--remote-debugging-pipe')
  return [
    ...(portable ? ['--portable'] : []), `--user-data-dir=${profile}`, ...debug,
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-default-apps', '--disable-background-mode',
    headless ? '--headless=new' : '--new-window', ...args, ...edgeCompatArgs(browser), url,
  ]
}

export async function lockProfile(profile, { timeout = 0, root = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'magpie', 'browser-runtime') } = {}) {
  const key = await realpath(profile).catch(() => resolve(profile))
  const dir = join(root, createHash('sha256').update(key).digest('hex').slice(0, 16))
  await mkdir(root, { recursive: true, mode: 0o700 })
  // Publish a nonempty directory atomically. A stale waiter can only unlink the owner it inspected.
  const candidate = await mkdtemp(dir + '-')
  const owner = String(process.pid)
  const deadline = Date.now() + timeout
  try {
    await writeFile(join(candidate, owner), '')
    for (;;) {
      try {
        await rename(candidate, dir)
        break
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error
      }
      const files = await readdir(dir).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (!files) continue
      if (files.length === 1) {
        const file = join(dir, files[0])
        // MClaw 0.5.8 stored the PID inside a file named pid, not in the filename.
        const pid = files[0] === 'pid' ? await readFile(file, 'utf8').then(text => text.trim(), () => '') : files[0]
        if (/^[1-9]\d*$/.test(pid) && Number.isSafeInteger(Number(pid)) && !processExists(Number(pid))) {
          await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
          continue
        }
      }
      if (files.length === 0) {
        await rmdir(dir).catch(error => { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error })
        continue
      }
      if (Date.now() >= deadline) throw fail('profile_busy', 'Browser profile is already in use')
      await sleep(Math.min(250, deadline - Date.now()))
    }
  } catch (error) {
    await rm(candidate, { recursive: true, force: true })
    throw error
  }
  let released = false
  return async () => {
    if (released) return
    released = true
    await unlink(join(dir, owner))
    await rmdir(dir).catch(error => { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error })
  }
}

function client(write, disconnect, timeout) {
  const pending = new Map()
  let nextId = 0, closed = false
  function close() {
    if (closed) return
    closed = true
    for (const finish of pending.values()) finish(fail('cdp_closed', 'DevTools connection closed'))
    for (const events of sessions.values()) events.emit('close')
    sessions.clear()
    disconnect()
  }
  function receive(raw) {
    let message
    try { message = JSON.parse(raw) } catch { return }
    const finish = pending.get(message.id)
    if (finish) {
      if (message.error) finish(fail('cdp_error', message.error.message))
      else finish(null, message.result ?? {})
    } else if (message.method === 'Target.detachedFromTarget') {
      const { sessionId } = message.params
      sessions.get(sessionId)?.emit('close')
      sessions.delete(sessionId)
    } else if (message.sessionId && message.method) {
      sessions.get(message.sessionId)?.emit(message.method, message.params)
    }
  }
  const sessions = new Map()
  function subscribe(sessionId, events) { sessions.set(sessionId, events) }
  function send(method, params = {}, sessionId, wait = timeout) {
    if (closed) return Promise.reject(fail('cdp_closed', 'DevTools connection closed'))
    const id = ++nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(timedOut(`${method} timed out`)), wait)
      function finish(error, value) {
        pending.delete(id)
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(value)
      }
      pending.set(id, finish)
      try { write(JSON.stringify({ id, method, params, sessionId })) } catch (error) { finish(error) }
    })
  }
  return { receive, close, send, subscribe, get exited() { return closed } }
}

function pipeClient(child, timeout) {
  const [, , , input, output] = child.stdio
  const cdp = client(text => input.write(text + '\0'), () => { input.destroy(); output.destroy() }, timeout)
  let buffer = ''
  output.setEncoding('utf8')
  output.on('data', chunk => {
    const messages = (buffer + chunk).split('\0')
    buffer = messages.pop()
    for (const message of messages) cdp.receive(message)
  })
  input.on('error', cdp.close)
  output.on('error', cdp.close)
  output.on('end', cdp.close)
  child.once('exit', cdp.close)
  return cdp
}

async function socketClient(url, timeout) {
  const ws = new WebSocket(url.href)
  const cdp = client(text => ws.send(text), () => ws.close(), timeout)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(timedOut('DevTools connection timed out'))
      cdp.close()
    }, timeout)
    ws.onopen = () => { clearTimeout(timer); resolve() }
    ws.onmessage = event => cdp.receive(String(event.data))
    ws.onerror = ws.onclose = () => {
      clearTimeout(timer)
      reject(fail('cdp_unreachable', 'Cannot connect to DevTools'))
      cdp.close()
    }
  })
  return cdp
}

export async function connectCDP(endpoint, { timeout = 15000 } = {}) {
  const url = URL.canParse(endpoint) && new URL(endpoint)
  if (!url || url.username || url.password || !['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol))
    throw fail('cdp_unreachable', 'Expected an HTTP(S) or WS(S) browser endpoint without credentials')
  if (url.protocol.startsWith('ws')) return socketClient(url, timeout)
  const discovery = new URL('/json/version', url)
  discovery.search = url.search
  try {
    const response = await fetch(discovery, { signal: AbortSignal.timeout(timeout), redirect: 'error' })
    if (!response.ok) throw new Error()
    const { webSocketDebuggerUrl } = await response.json()
    // A forwarded endpoint may advertise its own loopback address; only trust the configured authority.
    const socket = new URL(webSocketDebuggerUrl)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.pathname = socket.pathname
    if (!url.search) url.search = socket.search
  } catch (error) {
    if (error.name === 'TimeoutError') throw timedOut('DevTools discovery timed out')
    throw fail('cdp_unreachable', 'Cannot read DevTools /json/version')
  }
  return socketClient(url, timeout)
}

async function evaluateIn(send, expression) {
  const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (exceptionDetails) throw fail('page_evaluate_failed', exceptionDetails.exception?.description?.split('\n')[0] ?? exceptionDetails.text ?? 'Page evaluation failed')
  return result?.value
}

const noCDP = () => fail('browser_capability', 'This browser window has no debugging connection')

async function until(read, timeout) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw timedOut('Timed out waiting for a browser page')
    await sleep(Math.min(50, deadline - Date.now()))
  }
}

function pageActions(send, exited) {
  // Target.getTargetInfo can advertise a pending navigation while the old document still runs.
  const url = async () => {
    if (exited()) return ''
    const { frameTree: { frame } } = await send('Page.getFrameTree')
    return frame.url + (frame.urlFragment ?? '')
  }
  return {
    send, url,
    evaluate(expression, arg) {
      return evaluateIn(send, typeof expression === 'function'
        ? `(${expression})(${arg === undefined ? 'undefined' : JSON.stringify(arg)})` : expression)
    },
    async goto(target) {
      const { errorText } = await send('Page.navigate', { url: target })
      if (errorText) throw fail('page_navigate_failed', `Cannot open ${target}: ${errorText}`)
    },
    waitForURL(match, { timeout = 30000 } = {}) {
      return until(async () => {
        const value = await url()
        if (exited()) throw fail('cdp_closed', 'Tab is closed')
        if (match(value)) return value
      }, timeout)
    },
  }
}

async function attach(cdp, targetId) {
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  if (!sessionId) throw fail('cdp_error', 'Chromium returned no page session')
  return sessionId
}

async function routeRequests(send, events, urlPattern, handler) {
  if (events.listenerCount('Fetch.requestPaused')) throw fail('browser_busy', 'A request route is already active')
  async function paused({ requestId, request }) {
    let answered = false
    const respond = (method, params) => {
      if (answered) return
      answered = true
      return send(method, { requestId, ...params })
    }
    const abort = () => respond('Fetch.failRequest', { errorReason: 'Aborted' })
    try {
      await handler({
        url: () => request.url, method: () => request.method, abort,
        continue: () => respond('Fetch.continueRequest', {}),
        fulfill: ({ body, contentType = 'text/html; charset=utf-8' }) => respond('Fetch.fulfillRequest', {
          responseCode: 200, responseHeaders: [{ name: 'content-type', value: contentType }],
          body: Buffer.from(body).toString('base64'),
        }),
      })
    } finally {
      // An unanswered interception must neither stall navigation nor reach the network.
      if (!answered) await abort()
    }
  }
  const listener = params => paused(params).catch(() => {})
  events.on('Fetch.requestPaused', listener)
  try { await send('Fetch.enable', { patterns: [{ urlPattern, requestStage: 'Request' }] }) }
  catch (error) { events.off('Fetch.requestPaused', listener); throw error }
  return async () => {
    if (!events.listeners('Fetch.requestPaused').includes(listener)) return
    events.off('Fetch.requestPaused', listener)
    await send('Fetch.disable')
  }
}

async function localPage(cdp, targetId) {
  const sessionId = await attach(cdp, targetId)
  let closed = false
  const events = new EventEmitter()
  events.once('close', () => { closed = true })
  cdp.subscribe(sessionId, events)
  const exited = () => closed || cdp.exited
  const send = async (method, params) => {
    if (exited()) throw fail('cdp_closed', 'Tab is closed')
    return cdp.send(method, params, sessionId)
  }
  return {
    ...pageActions(send, exited), targetId,
    get exited() { return exited() },
    route: (pattern, handler) => routeRequests(send, events, pattern, handler),
    on(method, fn) {
      events.on(method, fn)
      return () => events.off(method, fn)
    },
    async close() {
      if (exited()) return
      await cdp.send('Target.closeTarget', { targetId })
      closed = true
    },
  }
}

const PORT_NOT_YET = new Set(['ENOENT', 'EBUSY', 'EPERM', 'EACCES'])

async function portClient(file, child, timeout) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    // Windows answers a read while Chrome still writes the file with EBUSY
    // (or EPERM/EACCES): like ENOENT, it isn't there yet (plugins#2769)
    const text = await readFile(file, 'utf8').catch(error => { if (!PORT_NOT_YET.has(error.code)) throw error })
    const [port, path] = text?.trim().split(/\r?\n/) ?? []
    if (/^\d+$/.test(port) && /^\/devtools\/browser\/[\w-]+$/.test(path))
      return socketClient(new URL(`ws://127.0.0.1:${port}${path}`), timeout)
    await sleep(50)
  }
  throw timedOut('Chromium did not publish a debugging port')
}

async function stopTree(child, done, cdp, transport) {
  if (!child.pid) return false
  const wait = async ms => {
    let timer
    try {
      return await Promise.race([done.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), ms) })])
    } finally { clearTimeout(timer) }
  }
  if (child.exitCode !== null || child.signalCode !== null) return false
  // macOS Chrome can exit on SIGTERM before flushing cookies (#2518); Browser.close can hang on the login keychain in port mode (#2427).
  const interrupt = transport === 'none' ? process.platform !== 'win32' : transport === 'port' && process.platform === 'darwin'
  if (interrupt) {
    // Stopping the network process alongside Chrome can lose the sign-in cookies before they reach disk.
    child.kill('SIGINT')
    cdp?.close()
    if (await wait(5000)) return false
  } else if (cdp && !cdp.exited) {
    await cdp.send('Browser.close', {}, undefined, 1500).catch(() => {})
    cdp.close()
    if (await wait(3000)) return false
  }
  for (const force of [false, true]) {
    if (child.exitCode !== null || child.signalCode !== null) return false
    if (process.platform === 'win32') {
      try {
        execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', ...(force ? ['/F'] : [])], { windowsHide: true, timeout: 3000, stdio: 'ignore' })
      } catch { if (force) child.kill('SIGKILL') }
    } else {
      try { process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    if (await wait(2000)) return force
  }
  throw fail('browser_close_failed', 'Chromium did not exit')
}

export async function openBrowser({ browser, profile, transport = 'port', headless = false, url = 'about:blank', args = [], timeout = 30000, lockTimeout = 0, lockRoot, spawnProcess = spawn, env }) {
  if (!browser) throw fail('browser_missing', 'No Chromium executable configured')
  if (!isFile(browser)) throw fail('browser_launch_failed', 'Chromium executable not found')
  const command = browserArgs({ browser, profile, transport, headless, url, args })
  await mkdir(profile, { recursive: true, mode: 0o700 })
  const release = await lockProfile(profile, { timeout: lockTimeout, root: lockRoot })
  let child, done, cdp, closing, startupError
  const close = () => closing ??= (async () => {
    const forced = child ? await stopTree(child, done, cdp, transport) : false
    // A failed stop must not let another launch write to a still-open profile.
    await release()
    return { forced }
  })()
  try {
    const file = join(profile, 'DevToolsActivePort')
    // a Chrome that is still letting go of the profile holds it on Windows
    // (EBUSY); rm tries again on that (plugins#2769)
    if (transport === 'port') await rm(file, { force: true, maxRetries: 10, retryDelay: 100 })
    const stdio = ['ignore', 'ignore', 'pipe']
    if (transport === 'pipe') stdio.push('pipe', 'pipe')
    child = spawnProcess(browser, command, { stdio, detached: process.platform !== 'win32', env })
    child.stderr?.on('data', chunk => {
      if (/No usable sandbox|Failed to move to new namespace|Running as root without --no-sandbox/i.test(chunk)) startupError = 'Chromium 无法启用沙箱，请检查用户命名空间设置。'
      if (/Missing X server|cannot open display/i.test(chunk)) startupError = 'Chromium 无法连接显示服务，请检查 DISPLAY。'
    })
    done = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve) })
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
    if (transport === 'pipe') cdp = pipeClient(child, timeout)
    if (transport === 'port') cdp = await portClient(file, child, timeout)
    if (cdp) await cdp.send('Browser.getVersion')
    const targets = async () => {
      if (!cdp) throw noCDP()
      const { targetInfos } = await cdp.send('Target.getTargets')
      return targetInfos.filter(t => t.type === 'page' && typeof t.url === 'string')
    }
    const page = async ({ match, timeout: wait = timeout } = {}) => {
      const target = await until(async () => (await targets()).find(t => !match || match(t.url)), wait)
      return localPage(cdp, target.targetId)
    }
    return {
      child, page, send: cdp?.send, close,
      async newPage() {
        if (!cdp) throw noCDP()
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
        return localPage(cdp, targetId)
      },
      async pages() { return (await targets()).map(t => t.url) },
      async cookies() {
        if (!cdp) throw noCDP()
        const { cookies } = await cdp.send('Storage.getCookies')
        return cookies
      },
      get exited() { return child.exitCode !== null || child.signalCode !== null || !!cdp?.exited },
      get startupError() { return startupError },
    }
  } catch (error) {
    const alive = child?.exitCode === null && child?.signalCode === null
    await close()
    if (!startupError && error.code === 'cdp_timeout' && alive) throw error
    throw fail('browser_launch_failed', startupError || `Chromium 启动失败：${error.message}`)
  }
}

export async function openIsolatedTab(connection, { url, createContext = false, browserContextId }) {
  if (createContext) {
    const created = await connection.send('Target.createBrowserContext', { disposeOnDetach: false })
    browserContextId = created.browserContextId
    if (!browserContextId) throw fail('cdp_error', 'Chromium returned no browser context')
  } else {
    // A restarted browser loses its off-the-record contexts. Never fall back to the default profile.
    if (!browserContextId) return null
    const { browserContextIds } = await connection.send('Target.getBrowserContexts')
    if (!browserContextIds.includes(browserContextId)) return null
  }

  const dispose = () => connection.send('Target.disposeBrowserContext', { browserContextId })
  let targetId, attached, closing, closed = false
  try {
    const created = await connection.send('Target.createTarget', { url, browserContextId })
    targetId = created.targetId
    if (!targetId) throw fail('cdp_error', 'Chromium returned no tab')
  } catch (error) {
    if (createContext) await dispose().catch(() => {})
    throw error
  }
  const exited = () => closed || connection.exited
  const pages = async () => {
    if (closed) return []
    const { targetInfos } = await connection.send('Target.getTargets')
    const tab = targetInfos.find(t => t.targetId === targetId && t.browserContextId === browserContextId)
    if (!tab) closed = true
    return tab ? [tab.url] : []
  }
  const send = async (method, params) => {
    if (exited()) throw fail('cdp_closed', 'Tab is closed')
    // Cookie-only sign-ins need no debugger attached to the page.
    attached ??= attach(connection, targetId)
    return connection.send(method, params, await attached)
  }
  return {
    ...pageActions(send, exited),
    targetId, browserContextId, pages,
    get exited() { return exited() },
    async cookies() {
      if (closed) return []
      const { cookies } = await connection.send('Storage.getCookies', { browserContextId })
      return cookies
    },
    close({ keepContext = false } = {}) {
      return closing ??= (async () => {
        const wasOpen = !closed
        closed = true
        if (wasOpen) await connection.send('Target.closeTarget', { targetId }).catch(() => {})
        if (createContext && !keepContext) await dispose().catch(() => {})
      })()
    },
  }
}
