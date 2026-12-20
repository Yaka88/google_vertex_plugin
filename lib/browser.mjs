import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { browserCandidates, connectCDP, openIsolatedTab, openBrowser as launchBrowser } from "./browser-runtime.mjs"
import { apart, take, wanted } from "./lock.mjs"

// The user's home as the environment states it. os.homedir() is the fallback,
// not the answer: a runner or a shell may set HOME for a process, and that is
// the home every path here is meant to be relative to.
export const home = () => process.env.HOME || process.env.USERPROFILE || homedir()

// The user's configuration root: what XDG_CONFIG_HOME names, else the platform's
// own place — %APPDATA% on Windows, ~/.config everywhere else. The variable is
// read first on every platform so a test or a sandbox can move the whole
// directory, and so a Windows user who sets it gets what they asked for.
export const configRoot = () => process.env.XDG_CONFIG_HOME
  || (process.platform === "win32" && process.env.APPDATA ? process.env.APPDATA : join(home(), ".config"))

// The user's cache root, by the same rule: XDG_CACHE_HOME, else %LOCALAPPDATA%
// on Windows (a cache is machine-local, not roaming), else ~/.cache.
export const cacheRoot = () => process.env.XDG_CACHE_HOME
  || (process.platform === "win32" && process.env.LOCALAPPDATA ? process.env.LOCALAPPDATA : join(home(), ".cache"))

export const defaultProfile = () => join(configRoot(), "gcp-auto-profile")

// One Chrome user-data directory can hold several Chrome profiles ("Default",
// "Profile 1", …), each signed in to its own Google accounts. Without
// --profile-directory Chrome opens whichever one was used last, so switching
// profiles by hand changes whose cookies a credit read uses (kidchen94,
// #667). A profile directory named here is pinned for every window the
// plugin opens. It is a name inside the user-data directory, never a path.
export function validateProfileDirectory(value) {
  if (value === undefined || value === null || value === "") return undefined
  if (typeof value !== "string" || value.length > 255 || value !== value.trim() || /[\\/\0]/.test(value) || value === "." || value === ".." || value.startsWith("-")) {
    throw new Error(`Invalid Chrome profile directory: ${JSON.stringify(value)}; use the folder's name inside the profile, such as "Default" or "Profile 1"`)
  }
  return value
}
const profileDirectoryArgs = (profileDirectory) => {
  const name = validateProfileDirectory(profileDirectory)
  return name ? [`--profile-directory=${name}`] : []
}
export const expandPath = (value) => resolve(value.startsWith("~/") ? join(home(), value.slice(2)) : value)

const isNavigationContextError = (error) =>
  /Cannot find context|context was destroyed|Inspected target navigated|frame was detached|no execution context/i.test(error.message)

function consolePage(page, browser) {
  const navigate = page.goto
  return Object.assign(page, {
    browser: () => browser,
    isClosed: () => page.exited,
    async waitForFunction(fn, arg, { timeout = 30000 } = {}) {
      if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("Page wait timeout must be a positive number of milliseconds")
      const deadline = Date.now() + timeout
      for (;;) {
        try {
          const value = await page.evaluate(fn, arg)
          if (value) return { jsonValue: async () => value, dispose: async () => {} }
        } catch (error) {
          if (page.exited) throw new Error("Google Cloud page closed while checking the session", { cause: error })
          // Passive sign-in redirects destroy the old execution context.
          if (!isNavigationContextError(error) && !/Execution context|Target closed|not available/i.test(error.message)) throw error
        }
        if (Date.now() >= deadline) throw Object.assign(new Error(`Timed out after ${timeout}ms waiting for the page`), { name: "TimeoutError" })
        await sleep(100)
      }
    },
    async goto(url, { timeout = 60000 } = {}) {
      await navigate(url)
      // Slow documents still get a separate deadline for the Console content itself.
      try {
        await page.waitForFunction(() => document.readyState !== "loading", undefined, { timeout: Math.min(timeout, 30000) })
      } catch (error) {
        if (!page.exited && error.name !== "TimeoutError") throw error
      }
    },
  })
}

export async function safeGoto(page, url, options = { waitUntil: "domcontentloaded", timeout: 60000 }) {
  try {
    await page.goto(url, options)
  } catch (error) {
    if (!/ERR_ABORTED|navigation was replaced by a redirect|frame was detached/i.test(error.message)) throw error
  }
}

export async function chromeExecutable() {
  const [browser] = browserCandidates({ explicit: process.env.VERTEX_CHROME_PATH })
  if (!browser) throw new Error("Chrome not found; set VERTEX_CHROME_PATH to its executable")
  return browser
}

// One browser at a time per profile, across processes: magpie asks each
// account's row separately and each may be a process of its own, so the wait
// for the profile lives on disk. A second process waits its turn instead of
// failing with "profile in use".
//
// Within one process there is no wait at all: the reads share one Chrome and
// take turns opening a tab (withPage below), which is what two accounts are —
// one browser, two tabs, one after the other.
const PROFILE_GAP = 0

// The gap after a process closed its Chrome and the next one starts another.
// Back to back by default: the profile is a session, not a file, and closing
// Chrome properly is enough. A machine that wants breathing room between
// browsers sets this in seconds.
function profileGap() {
  const raw = process.env.VERTEX_CHROME_GAP
  if (raw === undefined || raw === "") return PROFILE_GAP
  const seconds = Number(raw)
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error("VERTEX_CHROME_GAP must be a nonnegative number of seconds")
  return seconds * 1000
}

// How long a Chrome kept for reuse stays open with nothing to do. The accounts
// magpie asks are asked in one go and read one after the other, so a short
// window is enough to cover the whole batch: when the reads stop, the browser
// closes instead of sitting there. A read that comes later simply starts one
// again, which is no worse than opening a browser per read.
function idleAfter() {
  const raw = process.env.VERTEX_CHROME_IDLE
  if (raw === undefined || raw === "") return 30_000
  const seconds = Number(raw)
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error("VERTEX_CHROME_IDLE must be a nonnegative number of seconds")
  return seconds * 1000
}

// The lock is kept beside the cache rather than inside the Chrome profile: the
// profile is Chrome's own directory and nothing of this plugin's belongs in it.
export function profileLock(profilePath) {
  return join(cacheRoot(), "magpie", "gcp-ai", "profiles", createHash("sha256").update(profilePath).digest("hex").slice(0, 16))
}

async function claimProfile(profilePath, { timeout = 180000, gap = profileGap() } = {}) {
  const lockfile = profileLock(profilePath)
  const release = await take(lockfile, { timeout, busy: `The Chrome profile ${profilePath} is still busy with another Vertex operation; retry shortly` })
  try { await apart(lockfile, gap) } catch { /* a gap is a courtesy, not a requirement */ }
  return release
}

export async function routeAll(page, handler) {
  await page.unroute?.()
  page.unroute = await page.route("*", handler)
  return page.unroute
}

// One read at a time per profile inside this process. Two accounts are read
// one after the other in the same browser; they must not drive it at once.
const chains = new Map()
// Browsers kept for the next read, by profile, with the timer that ends them.
const kept = new Map()

function serialize(key, task) {
  const previous = chains.get(key) ?? Promise.resolve()
  const run = previous.then(task, task)
  const tail = run.catch(() => {})
  chains.set(key, tail)
  tail.then(() => { if (chains.get(key) === tail) chains.delete(key) })
  return run
}

// Ending the browsers this process kept. Without this a Chrome would be left
// running when the process ends for a reason other than the idle timer.
let ending = false
// This module is loaded inside magpie's plugin host, which other plugins share
// and which ends the process itself. A SIGINT handler that exits here would cut
// short that shutdown for every one of them, and an exit handler cannot await.
// So the exit path only does what can be done at once — kill the Chromes this
// process started — and leaves the process's own ending to its owner.
function endKept() {
  ending = true
  for (const [key, entry] of kept) {
    clearTimeout(entry.timer)
    clearInterval(entry.watch)
    kept.delete(key)
    try { entry.browser.child?.kill("SIGTERM") } catch {}
  }
}
process.once("exit", endKept)

// For a caller that means to leave nothing running, as a test does.
export async function closeKeptBrowsers() {
  const closing = [...kept.entries()].map(([key, entry]) => giveBack(key, entry))
  ending = false
  await Promise.all(closing)
}

// With nothing to do, the browser is kept for the next read and ends when it
// has gone unused. While it is kept it still holds the profile's lock, so it
// also watches for another process that wants the profile — a `magpie quota`
// on its own process, or a sign-in window — and steps aside at once rather
// than making that process sit out its whole patience.
function keepIdle(key, entry) {
  if (kept.get(key) !== entry) return
  clearTimeout(entry.timer)
  clearInterval(entry.watch)
  entry.timer = setTimeout(() => { void giveBack(key, entry).catch(() => {}) }, idleAfter())
  entry.timer.unref?.()
  entry.watch = setInterval(() => { void stepAside(key, entry).catch(() => {}) }, 2000)
  entry.watch.unref?.()
}

async function giveBack(key, entry) {
  clearTimeout(entry.timer)
  clearInterval(entry.watch)
  entry.timer = null
  entry.watch = null
  if (kept.get(key) === entry) kept.delete(key)
  await entry.close().catch(() => {})
}

// Another process waiting on this profile outranks keeping the browser for
// the next read: it cannot make progress until this one lets go.
async function stepAside(key, entry) {
  if (ending || kept.get(key) !== entry) return
  if ((await wanted(entry.lockfile)) <= entry.takenAt) return
  await giveBack(key, entry)
}

// withPage is how a read uses the profile: a tab of the browser this process
// has open on it, or a browser opened for the occasion. The tab is closed when
// the read is done and the browser stays, so the next account's read is a tab
// rather than another Chrome — and it is closed once nothing has asked for a
// while. Reads on one profile take turns; reads on different profiles do not.
export async function withPage({ profile = defaultProfile(), profileDirectory, headless = true, javaScriptEnabled = true, launchArgs = [] } = {}, use) {
  const profilePath = expandPath(profile)
  profileDirectory = validateProfileDirectory(profileDirectory)
  // A browser kept for one Chrome profile is never handed to a read that
  // pinned another: it holds the other profile's cookies.
  const key = JSON.stringify([profilePath, headless, javaScriptEnabled, launchArgs, ...(profileDirectory ? [profileDirectory] : [])])
  return serialize(key, async () => {
    let entry = kept.get(key)
    if (entry) {
      clearTimeout(entry.timer)
      clearInterval(entry.watch)
      entry.timer = null
      entry.watch = null
      if (entry.browser.exited) {
        await giveBack(key, entry)
        entry = undefined
      }
    }
    if (!entry) {
      const { browser, close, ended } = await launchChrome({
        profile: profilePath, profileDirectory, transport: "pipe", headless, url: "about:blank", javaScriptEnabled, launchArgs,
      })
      entry = { browser, close, timer: null, watch: null, lockfile: profileLock(profilePath), takenAt: Date.now() }
      kept.set(key, entry)
      ended.then(() => { if (kept.get(key) === entry) return giveBack(key, entry) })
    }
    let page
    try {
      page = consolePage(await entry.browser.newPage(), entry.browser)
      return await use(page)
    } finally {
      await page?.close().catch(() => {})
      if (!ending) {
        await stepAside(key, entry).catch(() => {})
        if (kept.get(key) === entry) keepIdle(key, entry)
      }
    }
  })
}

export async function openBrowser({ profile = defaultProfile(), profileDirectory, headless = true, javaScriptEnabled = true, launchArgs = [] } = {}) {
  const { browser, close } = await launchChrome({
    profile: expandPath(profile), profileDirectory, transport: "pipe", headless, url: "about:blank", javaScriptEnabled, launchArgs,
  })
  try {
    const page = consolePage(await browser.page(), browser)
    return { context: browser, page, close }
  } catch (error) {
    await close()
    throw error
  }
}

// Both launches need the same cookie store without prompting for the system keychain.
const cookieArgs = process.platform === "darwin" ? ["--use-mock-keychain"] : process.platform === "linux" ? ["--password-store=basic"] : []

async function launchChrome({ profile, profileDirectory, transport, headless, url, javaScriptEnabled, launchArgs }) {
  const pinned = profileDirectoryArgs(profileDirectory)
  await mkdir(profile, { recursive: true, mode: 0o700 })
  // The GCP lock also tells an idle reader to yield and enforces VERTEX_CHROME_GAP.
  const release = await claimProfile(profile)
  let browser, downloadsPath, closing
  const close = () => closing ??= (async () => {
    await browser?.close()
    await release()
    if (downloadsPath) await rm(downloadsPath, { recursive: true, force: true })
  })()
  try {
    const executable = await chromeExecutable()
    downloadsPath = await mkdtemp(join(tmpdir(), "vertex-download-"))
    browser = await launchBrowser({
      browser: executable, profile, transport, headless, url,
      args: [
        ...pinned, ...cookieArgs, "--disable-background-networking",
        "--disable-component-update", "--disable-client-side-phishing-detection",
        "--disable-domain-reliability", "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider",
        "--metrics-recording-only", "--no-service-autorun", "--window-size=1440,1000",
        ...(headless ? ["--disable-gpu"] : []),
        ...(javaScriptEnabled ? [] : ["--blink-settings=scriptEnabled=false"]),
        `--crash-dumps-dir=${downloadsPath}`, ...launchArgs,
      ],
    })
    const { child } = browser
    // A person closing the window or a crash must release both locks even without an explicit close.
    const ended = new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) resolve(child.exitCode)
      else child.once("exit", resolve)
    }).then(async code => {
      await close()
      if (code) return new Error(browser.startupError || `Chrome exited with code ${code}`)
    }).catch(error => error)
    return { browser, close, ended, executable, pinned }
  } catch (error) {
    await close()
    if (error.code === "profile_busy" || /Singleton|profile.*in use|already in use/i.test(error.message)) {
      throw new Error(`Chrome profile is already open: ${profile}. Close Chrome using that profile and retry.`)
    }
    throw error
  }
}

// Local Google sign-in must run in an ordinary window without a debugging transport.
export async function openSignInWindow({ profile = defaultProfile(), profileDirectory, url, headless = false, cdpURL } = {}) {
  if (cdpURL) return openCdpLogin(cdpURL, url)
  profile = expandPath(profile)
  const { browser, close, ended, executable, pinned } = await launchChrome({
    profile, profileDirectory, transport: "none", headless, url, javaScriptEnabled: true, launchArgs: [],
  })
  return {
    child: browser.child, profile, ended, close,
    async openTab(tabUrl) {
      if (browser.exited || typeof tabUrl !== "string" || !/^(https?|file):\/\//i.test(tabUrl)) return false
      // Chrome hands the URL to the running profile without a DevTools connection or another lock.
      const helper = spawn(executable, [
        `--user-data-dir=${profile}`, ...pinned, "--no-first-run", "--no-default-browser-check", ...cookieArgs, tabUrl,
      ], { stdio: "ignore" })
      return new Promise(resolve => {
        helper.once("exit", code => resolve(code === 0))
        helper.once("error", () => resolve(false))
      })
    },
  }
}

export const CONSOLE_SIGN_IN_REQUIRED = "CONSOLE_SIGN_IN_REQUIRED"

function consoleSessionInPage(includeSignIn = false) {
  const accountsPage = location.origin === "https://accounts.google.com"
  if (!accountsPage && location.origin !== "https://console.cloud.google.com") return false
  if (!document.body || (accountsPage && !includeSignIn)) return false
  const text = document.body.innerText
  const login = /Sign in with your Google Account|Sign in to (?:your )?Google Account/i.test(text)
    || (document.querySelector('input[type="password"], input[name="identifier"]') && (accountsPage || /sign in/i.test(text)))
    || (accountsPage && /Choose an account/i.test(text))
  if (login) return includeSignIn ? { signIn: true } : false
  return !accountsPage && text.trim() ? { text } : false
}

function checkConsoleAccess(text) {
  if (/You do not have permission|Permission denied|You need additional access/i.test(text)) {
    throw new Error("Google Cloud Console permission denied for the signed-in Google account")
  }
}

export async function checkConsoleSession(page) {
  const state = await page.evaluate(consoleSessionInPage, true).catch((error) => {
    if (page.isClosed()) throw new Error("Google Cloud page closed while checking the session", { cause: error })
    if (!isNavigationContextError(error)) throw error
  })
  if (state?.signIn) {
    throw Object.assign(new Error("Google session expired. Sign in again in the Chrome profile used for Google Cloud credits."), {
      code: CONSOLE_SIGN_IN_REQUIRED,
    })
  }
  if (!state?.text) return false
  checkConsoleAccess(state.text)
  return true
}

export async function assertConsoleSession(page, { timeout = 20000 } = {}) {
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("Console session timeout must be a positive number of milliseconds")
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (page.isClosed()) throw new Error("Google Cloud page closed while checking the session")
    let ready
    try {
      // Give passive redirects the grace period to return to the Console.
      ready = await page.waitForFunction(consoleSessionInPage, undefined, { timeout: Math.max(1, deadline - Date.now()) })
      checkConsoleAccess((await ready.jsonValue()).text)
      return
    } catch (error) {
      if (page.isClosed()) throw new Error("Google Cloud page closed while checking the session", { cause: error })
      if (error.name === "TimeoutError") break
      if (!isNavigationContextError(error)) throw error
    } finally { await ready?.dispose().catch(() => {}) }
  }

  if (await checkConsoleSession(page)) return
  throw Object.assign(new Error("Timed out waiting for the Google Cloud Console"), { name: "TimeoutError" })
}

// Runs in the page so SPA redirects and asynchronously populated context are
// observed together. Never choose an arbitrary project from a billing list.
function projectInConsole(waitForConsole = false) {
  if (location.hostname === "accounts.google.com") return waitForConsole ? null : "sign-in-required"
  if (location.origin !== "https://console.cloud.google.com") return null
  const valid = (value) => typeof value === "string" && /^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(value)
  let stored
  try { stored = window.sessionStorage.getItem("last_project_id") } catch {}
  for (const value of [new URL(location.href).searchParams.get("project"), window.cloudConsoleContext?.project?.id, stored]) {
    if (valid(value)) return value
  }
  const ids = [...new Set([...document.querySelectorAll("[data-project-id]")].map((element) => element.getAttribute("data-project-id")).filter(valid))]
  if (ids.length === 1) return ids[0]
  const linked = [...new Set([...document.querySelectorAll("a[href]")].flatMap((link) => {
    try {
      const url = new URL(link.href, location.href)
      const value = url.searchParams.get("project")
      return url.origin === location.origin && valid(value) ? [value] : []
    } catch { return [] }
  }))]
  if (!ids.length && linked.length === 1) return linked[0]
  return null
}

// The Console page carries the signed-in account in the same payload that
// names the project, under an obfuscated key. Reading that key is what makes
// the answer "who is signed in" rather than "which address appears first":
// a page can mention other accounts in its scripts and chooser markup, so a
// page without the key has no answer at all and none is invented.
function accountInPage() {
  const text = document.documentElement?.innerHTML ?? ""
  const keyed = text.match(/"oPEP7c"\s*:\s*"([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})"/)?.[1]
  if (keyed && !/(\.gserviceaccount\.com|@system\.|noreply|no-reply)/i.test(keyed)) return keyed
  return null
}

export async function extractAccount(page, { timeout = 20000 } = {}) {
  const found = await page.waitForFunction(accountInPage, undefined, { timeout }).catch(() => undefined)
  try { return found ? await found.jsonValue() : undefined } finally { await found?.dispose().catch(() => {}) }
}

// Console's current-session JSON contains both its display email and Gaia ID.
// These are private page fields, not an OAuth API: accept only top-level
// identity records with corroborating IDs, never IDs in account-picker arrays
// or arbitrary text. Conflicting records fail closed if the page changes.
export async function extractConsoleIdentity(page, { timeout = 20000 } = {}) {
  const account = await extractAccount(page, { timeout })
  return page.evaluate((account) => {
    if (location.origin !== "https://console.cloud.google.com") return { conflict: true }
    const identities = []
    for (const script of document.querySelectorAll('script[type="application/json"]')) {
      let data
      try { data = JSON.parse(script.textContent) } catch { continue }
      if (!data || Array.isArray(data) || typeof data.oPEP7c !== "string") continue
      if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(data.oPEP7c)) continue
      const ids = [data.W3Yyqf, data.S06Grb, data.qDCSke]
      if (ids.every((id) => id === undefined)) continue
      if (!ids.every((id) => typeof id === "string" && /^[0-9]{10,255}$/.test(id))) return { account, conflict: true }
      if (new Set(ids).size !== 1) return { account, conflict: true }
      identities.push({ account: data.oPEP7c, subject: ids[0] })
    }
    if (!identities.length) return { account }
    const first = identities[0]
    if ((account && first.account.toLowerCase() !== account.toLowerCase())
      || identities.some((identity) => identity.subject !== first.subject
        || identity.account.toLowerCase() !== first.account.toLowerCase())) {
      return { account, conflict: true }
    }
    return first
  }, account)
}

// One page visit answers both questions, so this waits for either signal and
// reads both from the same DOM rather than loading the Console a second time.
export async function readConsole(page, { timeout = 30000 } = {}) {
  const found = await page.waitForFunction(projectInConsole, undefined, { timeout }).catch(() => undefined)
  let project
  try { project = found ? await found.jsonValue() : undefined } finally { await found?.dispose().catch(() => {}) }
  const account = await extractAccount(page, { timeout: 5000 })
  return { project: project === "sign-in-required" ? undefined : project ?? undefined, account }
}

export async function extractProjectId(page) {
  const requireProject = async (project) => {
    if (project === "sign-in-required") {
      await assertConsoleSession(page)
      const resolved = await page.waitForFunction(projectInConsole, true, { timeout: 20000 })
      try { project = await resolved.jsonValue() } finally { await resolved.dispose() }
    }
    return project ? validateProject(project) : undefined
  }
  // Prefer the active page before navigating away from a user-selected project.
  let current
  try { current = await page.evaluate(projectInConsole) } catch (error) {
    if (!/Execution context was destroyed|Cannot find context with specified id/i.test(error.message)) throw error
  }
  const project = await requireProject(current)
  if (project) return project
  // Billing pages need not carry a project. The console landing page resolves
  // the profile's default/active project without asking for a typed ID.
  await safeGoto(page, "https://console.cloud.google.com/?hl=en")
  let result
  try {
    result = await page.waitForFunction(projectInConsole, undefined, { timeout: 45000 })
    return await requireProject(await result.jsonValue())
  } catch (error) {
    if (error.name === "TimeoutError") throw new Error("Cannot automatically identify the active Google Cloud project. Select the intended project in Cloud Console and retry.")
    throw error
  } finally { await result?.dispose() }
}

export function validateProject(project) {
  if (typeof project !== "string" || !/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(project)) {
    throw new Error("Set GOOGLE_VERTEX_PROJECT to a Google Cloud project ID (not its display name)")
  }
  return project
}

export function validateBillingAccount(value) {
  if (typeof value !== "string" || !/^[A-Fa-f0-9]{6}-[A-Fa-f0-9]{6}-[A-Fa-f0-9]{6}$/.test(value)) {
    throw new Error("Invalid billing account ID; expected XXXXXX-XXXXXX-XXXXXX")
  }
  return value
}

const consoleOrigin = "https://console.cloud.google.com"
const sessionFile = id => join(configRoot(), "gcp-ai", "console", `${id}.json`)
const cdpOrigin = endpoint => createHash("sha256").update(new URL(endpoint).origin).digest("hex")

// Only Google sign-in cookies from this dedicated context can travel across restarts.
function sessionCookies(cookies) {
  return cookies.filter(c => c.domain === ".google.com" && c.path === "/" && !c.partitionKey
    && /^(?:SID|HSID|SSID|APISID|SAPISID|SIDCC|__Secure-[13]P(?:SID|SIDTS|SIDCC|APISID))$/.test(c.name)
    && c.value && (c.session || c.expires === undefined || c.expires > Date.now() / 1000))
    .map(({ name, value, domain, path, secure, httpOnly, sameSite, expires, session }) =>
      ({ name, value, domain, path, secure, httpOnly, sameSite, ...(session ? {} : { expires }) }))
}

async function saveSession(id, session) {
  const file = sessionFile(id)
  await mkdir(join(configRoot(), "gcp-ai", "console"), { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomUUID()}`
  try {
    await writeFile(temp, JSON.stringify(session), { mode: 0o600, flag: "wx" })
    await rename(temp, file)
  } finally { await rm(temp, { force: true }) }
}

async function verifyConsole(page, { account, subject }) {
  await page.send("Network.setCacheDisabled", { cacheDisabled: true })
  await page.send("Network.setBypassServiceWorker", { bypass: true })
  await safeGoto(page, `${consoleOrigin}/?hl=en&authuser=${encodeURIComponent(account)}`)
  await assertConsoleSession(page)
  const identity = await extractConsoleIdentity(page)
  if (!subject || identity.conflict || identity.subject !== subject) throw new Error("Cloud Console did not confirm the signed-in Google subject")
  if (!await page.evaluate(() => performance.getEntriesByType("navigation")[0]?.responseStatus === 200)) {
    throw new Error("Cloud Console did not accept the browser session")
  }
}

export function cdpEndpoint() {
  const endpoint = process.env.GCP_AI_BROWSER_CDP?.trim()
  if (!endpoint) return ""
  const url = URL.canParse(endpoint) && new URL(endpoint)
  if (!url || !["http:", "https:", "ws:", "wss:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("GCP_AI_BROWSER_CDP requires an HTTP(S) or WS(S) browser endpoint without credentials")
  }
  return url.href
}

const signedIn = cookies => cookies.some(c => c.name === "__Secure-1PSID" && c.secure && c.httpOnly)

function requireSession(cookies) {
  const saved = sessionCookies(cookies)
  if (!signedIn(saved)) throw new Error("Google did not provide a Console session")
  return saved
}

// Different projects can refresh the same login concurrently under separate credits cache locks.
export async function withCdpPage({ cdpSession, endpoint, consoleAccount, googleSubject, checkAuth }, use) {
  if (typeof cdpSession !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(cdpSession)) throw new Error("Invalid external Console session; sign in again")
  const file = sessionFile(cdpSession)
  const release = await take(file)
  let connection, tab, keepContext = false
  try {
    const record = await readFile(file, "utf8").then(JSON.parse).catch(() => null)
    if (!record?.browserContextId || typeof record.browserContextId !== "string" || !Array.isArray(record.cookies)) throw new Error("Missing external Console session; sign in again")
    if (!googleSubject || record.subject !== googleSubject) throw new Error("Saved Console session belongs to a different Google subject")
    if (record.origin !== cdpOrigin(endpoint)) throw new Error("GCP_AI_BROWSER_CDP has changed; sign in again")
    connection = await connectCDP(endpoint)
    tab = await openIsolatedTab(connection, { url: "about:blank", browserContextId: record.browserContextId })
    const recovering = !tab
    if (recovering) {
      const cookies = requireSession(record.cookies)
      tab = await openIsolatedTab(connection, { url: "about:blank", createContext: true })
      await connection.send("Storage.setCookies", { browserContextId: tab.browserContextId, cookies })
    }
    const page = consolePage(tab, connection)
    if (recovering) await verifyConsole(page, { account: consoleAccount, subject: googleSubject })
    const credits = await use(page)
    if (credits.googleSubject !== googleSubject) throw new Error("Cloud Console credits did not confirm the Google subject")
    const cookies = requireSession(await tab.cookies())
    await checkAuth?.()
    await saveSession(cdpSession, { ...record, browserContextId: tab.browserContextId, cookies })
    keepContext = true
    return credits
  } catch (error) {
    if (error.code === CONSOLE_SIGN_IN_REQUIRED) throw Object.assign(new Error("External Console session expired. Sign in again with GCP_AI_BROWSER_CDP set."), { code: CONSOLE_SIGN_IN_REQUIRED })
    throw error
  } finally {
    await tab?.close({ keepContext }).catch(() => {})
    connection?.close()
    await release()
  }
}

async function openCdpLogin(endpoint, url) {
  const connection = await connectCDP(endpoint)
  let tab, savedId
  try { tab = await openIsolatedTab(connection, { url, createContext: true }) }
  catch (error) { connection.close(); throw error }
  return {
    // Only a new ADC has a gcloud callback. Other sign-ins return directly to Console.
    get ended() {
      return (async () => {
        while (!tab.exited) {
          const [current] = await tab.pages()
          if (current === undefined) break
          if (current.startsWith(`${consoleOrigin}/`) && signedIn(sessionCookies(await tab.cookies()))) return
          await sleep(500)
        }
        throw new Error("The external Google sign-in tab was closed")
      })()
    },
    async save(identity) {
      const { browserContextId } = tab
      const probe = await openIsolatedTab(connection, { url: "about:blank", browserContextId })
      if (!probe) throw new Error("The external Google sign-in context was closed")
      try { await verifyConsole(consolePage(probe, connection), identity) } finally { await probe.close() }
      if (!(await tab.pages()).length) throw new Error("The external Google sign-in tab was closed")
      const cookies = requireSession(await tab.cookies())
      const id = randomUUID()
      await saveSession(id, { origin: cdpOrigin(endpoint), subject: identity.subject, browserContextId, cookies })
      if (tab.exited) {
        await rm(sessionFile(id), { force: true })
        throw new Error("The external Google sign-in tab was closed")
      }
      savedId = id
      return id
    },
    async close({ discard = false } = {}) {
      try {
        await tab.close({ keepContext: Boolean(savedId) && !discard })
        if (savedId && discard) await rm(sessionFile(savedId), { force: true })
      } finally { connection.close() }
    },
  }
}
