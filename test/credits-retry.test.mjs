import "./network.mjs"
import assert from "node:assert/strict"
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { runInNewContext } from "node:vm"
import plugin from "../index.mjs"
import { assertConsoleSession, safeGoto } from "../lib/browser.mjs"
import { Browser } from "../lib/cdp.mjs"
import { fetchCredits } from "../lib/credits.mjs"
import { fakeGcloud } from "./gcloud.mjs"

const timeout = () => Object.assign(new Error("Timed out after 100ms waiting for the page"), { name: "TimeoutError" })

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "vertex-credits-retry-"))
  const NativeDate = Date
  let now = Date.now()
  const env = {
    XDG_CACHE_HOME: root, VERTEX_CHROME_PATH: join(root, "missing-chrome"),
    VERTEX_GCLOUD_ACCOUNT: undefined, VERTEX_GCLOUD_AUTH_MODE: undefined,
    VERTEX_CHROME_PROFILE_DIRECTORY: undefined, VERTEX_CREDITS_CACHE_TTL: undefined,
    VERTEX_CREDITS_FAILURE_TTL: undefined, VERTEX_CREDITS_TRANSIENT_TTL: undefined,
  }
  const saved = Object.keys(env).map((key) => [key, process.env[key]])
  function setEnv(key, value) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  for (const [key, value] of Object.entries(env)) setEnv(key, value)
  globalThis.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return now }
  }
  t.after(async () => {
    globalThis.Date = NativeDate
    for (const [key, value] of saved) setEnv(key, value)
    await rm(root, { recursive: true, force: true })
  })

  const options = { profile: join(root, "profile"), project: "example-project", billingAccount: "AAAAAA-BBBBBB-CCCCCC" }
  let attempts = 0
  let mode = "ready"
  let currentUrl
  let waits
  let tableError
  let stateAfterTableWait
  const accountsPage = new URL("https://accounts.google.com/v3/signin/identifier")
  const accountsText = {
    login: "Sign in with your Google Account",
    "accounts-blank": "",
    "accounts-error": "503 Service Unavailable",
  }
  const cell = (innerText) => ({ innerText })
  const headers = ["Credit name", "Status", "Remaining value", "Original value", "Credit ID"].map(cell)
  const cells = ["Trial", "Available", "$12", "$20", "fixture-credit"].map(cell)
  const row = { querySelector: () => cells[0], innerText: "Trial Available $12 $20", querySelectorAll: () => cells }
  const table = { querySelectorAll: (selector) => selector.startsWith("thead") ? headers : [row] }
  const page = {
    async goto(target) {
      attempts++
      waits = 0
      if (mode instanceof Error) throw mode
      currentUrl = new URL(target)
    },
    isClosed: () => false,
    async evaluate(fn, arg) {
      const location = Object.hasOwn(accountsText, mode) ? accountsPage : currentUrl
      const document = {
        body: mode === "loading" ? null : { innerText: accountsText[mode] ?? "Cloud Console" },
        documentElement: { innerHTML: JSON.stringify({ oPEP7c: location.searchParams.get("authuser") }) },
        querySelector: () => null,
        querySelectorAll(selector) {
          if (selector.startsWith("th,")) return headers
          if (selector.startsWith("tbody")) return [row]
          if (selector.startsWith("table,")) return [table]
          return []
        },
      }
      return runInNewContext("(" + fn + ")(arg)", { document, location, arg })
    },
    async waitForFunction(fn, arg) {
      if (++waits === 3 && tableError) {
        mode = stateAfterTableWait ?? mode
        throw tableError
      }
      const value = await page.evaluate(fn, arg)
      if (!value) throw timeout()
      return { jsonValue: async () => value, dispose: async () => {} }
    },
  }
  return {
    options,
    attempts: () => attempts,
    setPage: (state) => { mode = state },
    setTableError: (error, nextState) => {
      tableError = error
      stateAfterTableWait = nextState
    },
    advance: (seconds) => { now += seconds * 1000 },
    read: (extra) => fetchCredits({ ...options, browser: { page }, ...extra }),
  }
}

test("an expired Console session stays paused for its account until an explicit credit read", async (t) => {
  const f = await fixture(t)
  const account = { account: "first@example.com" }
  f.setPage("login")
  await assert.rejects(f.read(account), /Google session expired/)
  f.advance(24 * 3600)
  f.setPage("ready")
  await assert.rejects(f.read(account), /Google session expired/)
  assert.equal(f.attempts(), 1)
  assert.equal((await f.read({ account: "second@example.com" })).remaining, 12)
  assert.equal((await f.read({ ...account, force: true })).remaining, 12)
  assert.equal((await f.read(account)).cached, true)
  assert.equal(f.attempts(), 3)
})

test("a successful row sign-in lets the next usage read try Chrome again", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t)
  const gcloud = await fakeGcloud()
  try {
    const account = "user@example.com"
    const googleSubject = "google-user-1"
    t.mock.method(globalThis, "fetch", async () => ({
      ok: true, json: async () => ({ email: account, sub: googleSubject }),
    }))
    const { auth, config } = await plugin({ magpie: { cardActions: true } })
    const options = { ...f.options, account, authMode: "gcloud" }
    await config({ provider: { "gcp-ai": { options } } })
    let record = { ...options, accountId: account, googleSubject, creditsSession: "ready" }
    const getAuth = async () => record
    f.setPage("login")
    await assert.rejects(f.read({ account, googleSubject }), /Google session expired/)
    assert.match((await auth.usage(getAuth)).error, /Google session expired/)

    // The gcloud sign-in waits for the Chrome window to close successfully.
    const chrome = join(gcloud.directory, "chrome")
    await writeFile(chrome, "#!/bin/sh\nexit 0\n", { mode: 0o700 })
    process.env.VERTEX_CHROME_PATH = chrome
    f.advance(1)
    const authorization = await auth.methods[0].authorize()
    record = await authorization.callback()
    assert.equal(record.type, "success", record.error)
    assert.equal(record.creditsSession, "ready")

    // With the real hold still on disk, this signals that usage tried Chrome.
    await rmdir(f.options.profile)
    await writeFile(f.options.profile, "")
    assert.match((await auth.usage(getAuth)).error, /EEXIST.*profile/i)
  } finally {
    await gcloud.close()
  }
})

test("a new Console sign-in releases the old failure and a later expiration pauses again", async (t) => {
  const f = await fixture(t)
  f.setPage("login")
  await assert.rejects(f.read(), /Google session expired/)

  f.advance(1)
  const record = { creditsSignedInAt: Date.now() }
  f.setPage("ready")
  assert.equal((await f.read(record)).remaining, 12)
  assert.equal(f.attempts(), 2)

  f.advance(300)
  f.setPage("login")
  await assert.rejects(f.read(record), /Google session expired/)
  f.advance(1200)
  f.setPage("ready")
  await assert.rejects(f.read(record), /Google session expired/)
  assert.equal(f.attempts(), 3)
})

test("Chrome startup failures back off from fifteen minutes to four hours and reset after success", async (t) => {
  const f = await fixture(t)
  f.setPage(new Error("Chrome did not open a page"))
  const failure = /Chrome did not open a page/
  await assert.rejects(f.read(), failure)
  for (const delay of [900, 1800, 3600, 7200, 14400, 14400]) {
    const before = f.attempts()
    f.advance(delay - 1)
    await assert.rejects(f.read(), failure)
    assert.equal(f.attempts(), before)
    f.advance(1)
    await assert.rejects(f.read(), failure)
    assert.equal(f.attempts(), before + 1)
  }
  f.setPage("ready")
  f.advance(14400)
  assert.equal((await f.read()).remaining, 12)

  f.advance(300)
  f.setPage(timeout())
  await assert.rejects(f.read(), /Timed out/)
  const before = f.attempts()
  f.advance(899)
  await assert.rejects(f.read(), /Timed out/)
  assert.equal(f.attempts(), before)
  f.advance(1)
  await assert.rejects(f.read(), /Timed out/)
  assert.equal(f.attempts(), before + 1)
})

test("a Console page that never became ready can recover without a new sign-in", async (t) => {
  const f = await fixture(t)
  f.setPage("loading")
  await assert.rejects(f.read(), /Timed out waiting for the Google Cloud Console/)
  f.setPage("ready")
  f.advance(900)
  assert.equal((await f.read()).remaining, 12)
})

test("the quota card can retry a paused credit read and keeps the Vertex sign-in", async (t) => {
  const f = await fixture(t)
  f.setPage("login")
  await assert.rejects(f.read(), /Google session expired/)
  const { auth } = await plugin({ magpie: { cardActions: true } })
  const getAuth = async () => f.options
  f.advance(86400)
  const usage = await auth.usage(getAuth)
  assert.equal(usage.signIn, "kept")
  assert.match(usage.error, /Google session expired/)
  assert.deepEqual(usage.actions, [{ id: "retry-credits", label: "Retry credits" }])
  // A file in place of the profile directory marks the attempted refresh
  // before Chrome can launch.
  await writeFile(f.options.profile, "")
  await assert.rejects(auth.action(getAuth, undefined, { id: "retry-credits" }), /EEXIST.*profile/i)
})

test("safeGoto accepts a CDP abort caused by a replacement navigation", async () => {
  const browser = new Browser({}, {
    async send(method) {
      if (method === "Page.navigate") return { errorText: "net::ERR_ABORTED" }
      return {}
    },
  })
  const page = await browser.attach("credits")
  await safeGoto(page, "https://console.cloud.google.com/billing/credits")
})

test("a closed Chrome connection while waiting for the table uses the transient retry delay", async (t) => {
  const f = await fixture(t)
  f.setTableError(new Error("Chrome closed the debugging connection"))
  await assert.rejects(f.read(), /Chrome closed the debugging connection/)
  f.setTableError(undefined)
  f.advance(900)
  assert.equal((await f.read()).remaining, 12)
})

test("blank and unavailable Google Accounts pages use the transient retry delay", async (t) => {
  const f = await fixture(t)
  for (const state of ["accounts-blank", "accounts-error"]) {
    f.setPage(state)
    await assert.rejects(f.read({ force: true }), { name: "TimeoutError" })
  }
  f.setPage("ready")
  f.advance(1799)
  await assert.rejects(f.read(), /Timed out waiting for the Google Cloud Console/)
  assert.equal(f.attempts(), 2)
  f.advance(1)
  assert.equal((await f.read()).remaining, 12)
})

test("an expired session is still retried on hosts without card actions", async (t) => {
  const f = await fixture(t)
  const options = { holdConsoleSignIn: false, failureTtl: 30 }
  f.setPage("login")
  await assert.rejects(f.read(options), /Google session expired/)
  f.setPage("ready")
  f.advance(29)
  await assert.rejects(f.read(options), /Google session expired/)
  assert.equal(f.attempts(), 1)
  f.advance(1)
  assert.equal((await f.read(options)).remaining, 12)
})

test("a navigation during the final Console check still reports a timeout", async () => {
  const page = {
    isClosed: () => false,
    async waitForFunction() { throw timeout() },
    async evaluate() { throw new Error("Inspected target navigated or closed") },
  }
  await assert.rejects(assertConsoleSession(page), { name: "TimeoutError" })
})

test("a sign-in redirect during the table wait pauses subsequent credit reads", async (t) => {
  const f = await fixture(t)
  f.setTableError(timeout(), "login")
  await assert.rejects(f.read(), /Google session expired/)
  f.setTableError(undefined)
  f.setPage("ready")
  f.advance(24 * 3600)
  await assert.rejects(f.read(), /Google session expired/)
  assert.equal(f.attempts(), 1)
})
