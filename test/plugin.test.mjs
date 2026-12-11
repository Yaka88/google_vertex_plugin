import "./network.mjs"
import assert from "node:assert/strict"
import test from "node:test"
import plugin from "../index.mjs"
import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { EventEmitter } from "node:events"
import { promisify } from "node:util"
import { accountOf, adcDirectoryFor, adcDirectoryOwnedBy, adcDirectoryToCreate, adcFile, adcSlug, beginAdcLogin, command, effectiveAuthMode, gcloudProgram, hasAdc, resolveAccount, resolveIdentity, resolveProject, runGcloud, startLogin, tokenProvider, windowsCommand } from "../lib/credentials.mjs"
import { fakeGcloud } from "./gcloud.mjs"
import { billingCurrenciesOf, consoleAccountFor, parseCreditTables, usageOf } from "../lib/credits.mjs"
import { availableModels, toProviderModels } from "../lib/models.mjs"
import { assertConsoleSession } from "../lib/browser.mjs"
import { main } from "../lib/fetch_credits.mjs"

// Promise.withResolvers is Node 22. The suite still runs on Node 20.
function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const headers = ["Credit name", "Status", "Percent remaining", "Remaining value", "Original value", "Type", "Credit ID", "Usage scope", "Start date", "End date"]
const row = (id, remaining, original = "$10.00", status = "Available", start = "July 15, 2026", end = "July 1, 2027") => ["Example benefit", status, "100%", remaining, original, "One-time", id, "All Google Cloud services", start, end]
const now = Date.parse("2026-10-18T12:00:00Z")

test("Console aliases are explicit, case-insensitive and scoped to the credential account", () => {
  const aliases = { "OLD@example.com": "New@example.com" }
  assert.equal(consoleAccountFor("old@example.com", aliases), "new@example.com")
  assert.equal(consoleAccountFor("other@example.com", aliases), "other@example.com")
  assert.equal(consoleAccountFor("old@example.com"), "old@example.com")
  assert.equal(consoleAccountFor(undefined, {}), undefined)
  assert.equal(consoleAccountFor("old@example.com", { ...aliases, "new@example.com": "third@example.com" }), "new@example.com")
  for (const invalid of [null, [], "new@example.com", { "old@example.com": 42 }, { bad: "new@example.com" }]) {
    assert.throws(() => consoleAccountFor("old@example.com", invalid))
  }
  assert.throws(() => consoleAccountFor(undefined, aliases), /requires a saved account/)
  assert.throws(() => consoleAccountFor("old@example.com", { ...aliases, "old@example.com": "other@example.com" }), /Duplicate/)
})

test("the usage hook forwards Console aliases from provider options without rewriting authentication", async () => {
  const hooks = await plugin()
  const auth = { accountId: "old@example.com", authMode: "adc", cloudsdkConfig: "/original-adc" }
  const before = { ...auth }
  const usage = await hooks.auth.usage(async () => auth, {
    options: { billingAccount: "AAAAAA-BBBBBB-CCCCCC", consoleAccountAliases: "invalid" },
  })
  assert.match(usage.error, /consoleAccountAliases must be an object/)
  assert.equal(usage.signIn, "kept")
  assert.deepEqual(auth, before)
})

test("credits sum active rows, deduplicate IDs, reject future/expired rows, and count exhausted grants", () => {
  const tables = [{ headers, rows: [row("a", "$10.00"), row("b", "$2.07"), row("b", "$2.07"), row("expired", "$262.09", "$300.00", "Expired"), row("future", "$10.00", "$10.00", "Available", "January 1, 2027"), row("used", "$0.00", "$10.00", "Exhausted")] }]
  const result = parseCreditTables(tables, { now })
  assert.equal(result.remaining, 12.07)
  assert.equal(result.original, 30)
  assert.equal(result.used, 17.93)
  assert.equal(result.runsOutAt, "2027-07-01T00:00:00.000Z")
  const usage = usageOf(result)
  assert.equal(usage.windows[0].amount, 17.93)
  assert.equal(usage.windows[0].limit, 30)
  assert.match(usage.windows[0].display, /\$12\.07 remaining/)
})

test("a trial account counts its welcome credit but not a monthly benefit; a paid account counts both", () => {
  const named = (id, name, remaining, original = "$10.00", status = "Available") => {
    const cells = row(id, remaining, original, status)
    cells[0] = name
    return cells
  }
  const welcome = (status = "Available") => named("FreeTrial:Credit-AAAAAA-BBBBBB-CCCCCC", "Welcome credit", status === "Available" ? "$300.00" : "$0.00", "$300.00", status)
  const monthly = named("abc-CREDIT_TYPE_MONTHLY-def", "Google Developer Program premium benefit - CREDIT_TYPE_MONTHLY", "$10.00")
  const trial = parseCreditTables([{ headers, rows: [welcome(), monthly] }], { now })
  assert.equal(trial.billingStatus, "trial")
  assert.equal(trial.remaining, 300)
  assert.equal(trial.original, 300)
  assert.equal(trial.welcomeCredit, 300)
  assert.equal(trial.monthlyCredit, 0)
  assert.equal(trial.credits.find((credit) => /^FreeTrial:/.test(credit.id)).kind, "welcome")
  assert.equal(trial.credits.find((credit) => /CREDIT_TYPE_MONTHLY/.test(credit.id)).kind, "monthly")
  // An upgraded account has its welcome credit converted (FreeTrialUpgrade:)
  // and counts the monthly benefit alongside whatever else it has.
  const paid = parseCreditTables([{ headers, rows: [welcome("Expired"), row("FreeTrialUpgrade:CreditId-FreeTrial:Credit-AAAAAA-BBBBBB-CCCCCC", "$0.00", "$300.00", "Expired"), monthly] }], { now })
  assert.equal(paid.billingStatus, "paid")
  assert.equal(paid.remaining, 10)
  assert.equal(paid.welcomeCredit, 0)
  assert.equal(paid.monthlyCredit, 10)
})

test("Used credits count as fully spent and never increase eligible balance", () => {
  for (const status of ["Used", "used", "Exhausted", "Used up"]) {
    const result = parseCreditTables([{ headers, rows: [row("active", "$2.07"), row("spent", "$1.00", "$10.00", status)] }], { now })
    assert.equal(result.remaining, 2.07)
    assert.equal(result.original, 20)
    assert.equal(result.used, 17.93)
    assert.equal(result.credits.find((credit) => credit.id === "spent").remaining, 0)
  }
  const result = parseCreditTables([{ headers, rows: [row("used", "$0.00", "$10.00", "Used")] }], { now })
  assert.equal(result.remaining, 0)
  assert.equal(result.usedPercent, 100)
})

test("credits fail closed on missing layout, unknown statuses, unsupported currencies and invalid amounts", () => {
  assert.throws(() => parseCreditTables([]), /not found/)
  assert.throws(() => parseCreditTables([{ headers, rows: [row("a", "$1.00", "$10.00", "Mystery")] }]), /Unknown/)
  assert.throws(() => parseCreditTables([{ headers, rows: [row("a", "€1.00")] }]), /currency/)
  assert.throws(() => parseCreditTables([{ headers, rows: [row("a", "$11.00")] }]), /Invalid/)
  assert.equal(parseCreditTables([{ headers, rows: [row("a", "$10.00", "$10.00", "Expired")] }], { now }).remaining, 0)
})

// kidchen94's JPY billing account (#667): yen amounts have no minor unit, and
// a bare ¥ is never taken for yen unless the billing account is said to bill
// in JPY, since the Console writes yuan with the same sign.
test("a billing account named as JPY reads yen, and a ¥ is never guessed", () => {
  const yen = (id, remaining, original = "¥10,000", status = "Available") => row(id, remaining, original, status)
  const result = parseCreditTables([{ headers, rows: [yen("a", "¥8,500"), yen("b", "￥1,000"), yen("c", "JP¥0", "¥5,000", "Exhausted")] }], { now, currency: "JPY", billingAccount: "AAAAAA-BBBBBB-CCCCCC" })
  assert.equal(result.currency, "JPY")
  assert.equal(result.remaining, 9500)
  assert.equal(result.original, 25000)
  const usage = usageOf(result)
  assert.equal(usage.balance, "¥9500 JPY")
  assert.equal(usage.windows[0].display, "¥9500 remaining / ¥25000 JPY")
  assert.equal(usage.windows[0].unit, "JPY")
  // The same page read as the default USD names the currency and the switch.
  assert.throws(() => parseCreditTables([{ headers, rows: [yen("a", "¥8,500")] }], { now, billingAccount: "AAAAAA-BBBBBB-CCCCCC" }),
    /in ¥ \(yen or yuan\), not USD\. If it bills in Japanese yen, set billingCurrencies to \{ "AAAAAA-BBBBBB-CCCCCC": "JPY" \}/)
  // A USD page read as JPY is not taken as yen either.
  assert.throws(() => parseCreditTables([{ headers, rows: [row("a", "$10.00")] }], { now, currency: "JPY", billingAccount: "AAAAAA-BBBBBB-CCCCCC" }), /are in USD, not JPY/)
  // Yen has no fraction, and a misplaced group separator is not a number.
  assert.throws(() => parseCreditTables([{ headers, rows: [yen("a", "¥8,500.50")] }], { now, currency: "JPY" }), /Unsupported credit amount/)
  assert.throws(() => parseCreditTables([{ headers, rows: [row("a", "$1,00.00")] }], { now }), /Unsupported credit amount/)
  assert.throws(() => parseCreditTables([{ headers, rows: [row("a", "$1.00")] }], { now, currency: "CNY" }), /Unsupported billing currency CNY/)
  // USD reads as it did.
  assert.equal(parseCreditTables([{ headers, rows: [row("a", "$1,234.56", "$2,000.00"), row("b", "USD 1.00"), row("c", "2.00 USD")] }], { now }).remaining, 1237.56)
})

test("a billing account named as TRY reads Turkish lira and names the setting when read as USD", () => {
  const lira = (id, remaining, original = "₺14,950.15", status = "Available") => row(id, remaining, original, status)
  const result = parseCreditTables([
    { headers, rows: [lira("a", "₺14,910.55", "₺14,950.15"), lira("b", "TRY 506.78", "₺506.78"), lira("c", "0.00 TRY", "₺100.00", "Exhausted")] },
  ], { now, currency: "TRY", billingAccount: "AAAAAA-BBBBBB-CCCCCC" })
  assert.equal(result.currency, "TRY")
  assert.equal(result.remaining, 15417.33)
  assert.equal(result.original, 15556.93)
  const usage = usageOf(result)
  assert.equal(usage.balance, "₺15417.33 TRY")
  assert.equal(usage.windows[0].display, "₺15417.33 remaining / ₺15556.93 TRY")
  assert.equal(usage.windows[0].unit, "TRY")
  // Reading a Turkish lira table as default USD names TRY and the exact setting.
  assert.throws(() => parseCreditTables([{ headers, rows: [lira("a", "₺14,910.55")] }], { now, billingAccount: "AAAAAA-BBBBBB-CCCCCC" }),
    /are in TRY, not USD; set billingCurrencies to \{ "AAAAAA-BBBBBB-CCCCCC": "TRY" \}/)
  // A USD page read as TRY is not taken as lira either.
  assert.throws(() => parseCreditTables([{ headers, rows: [row("a", "$10.00")] }], { now, currency: "TRY", billingAccount: "AAAAAA-BBBBBB-CCCCCC" }), /are in USD, not TRY/)
})

test("billingCurrencies names a supported currency for a valid billing account", () => {
  assert.deepEqual([...billingCurrenciesOf({ "aaaaaa-bbbbbb-cccccc": "jpy" })], [["AAAAAA-BBBBBB-CCCCCC", "JPY"]])
  assert.deepEqual([...billingCurrenciesOf({ "aaaaaa-bbbbbb-cccccc": "try" })], [["AAAAAA-BBBBBB-CCCCCC", "TRY"]])
  assert.throws(() => billingCurrenciesOf({ "AAAAAA-BBBBBB-CCCCCC": "CNY" }), /not a currency this plugin reads/)
  assert.throws(() => billingCurrenciesOf({ "not-an-account": "JPY" }), /billingCurrencies/)
  assert.throws(() => billingCurrenciesOf("JPY"), /billingCurrencies must be an object/)
})

// What Chrome's translation left of the Console's table (#667): the column
// names and the amounts rewritten. That is a page in another language, said as
// such, not an expired session or an empty table.
test("a credits table whose columns were translated says so", () => {
  const translatedHeaders = ["クレジット名", "ステータス", "残りの割合", "残額", "元の値", "タイプ", "クレジット ID", "使用範囲", "開始日", "終了日"]
  const translatedRow = ["特典の例", "利用可能", "100%", "10.00 米ドル", "10.00 米ドル", "1回限り", "a", "すべての Google Cloud サービス", "2026年7月15日", "2027年7月1日"]
  assert.throws(() => parseCreditTables([{ headers: [], rows: [] }, { headers: translatedHeaders, rows: [translatedRow] }], { now }),
    /columns are not the English ones this plugin reads \(it found: クレジット名, ステータス, 残りの割合, 残額, 元の値, タイプ\); the page may have been translated/)
  // A page with no table at all is still the old answer.
  assert.throws(() => parseCreditTables([]), /Credits table was not found/)
})

test("a credit near its end date reads as expiring, and is still spendable", () => {
  const result = parseCreditTables([{ headers, rows: [row("expiring", "$229.42", "$300.00", "Expiring in 24 days", "August 20, 2026", "November 20, 2026")] }], { now })
  assert.equal(result.remaining, 229.42)
  assert.equal(result.original, 300)
  assert.equal(result.runsOutAt, "2026-11-20T00:00:00.000Z")
  assert.equal(result.credits[0].eligible, true)
  assert.equal(result.credits[0].status, "Expiring in 24 days")
})

test("a credit whose end date has passed is not spendable whatever its status says", () => {
  const result = parseCreditTables([{ headers, rows: [row("gone", "$10.00", "$10.00", "Expiring in 1 day", "August 20, 2025", "November 20, 2025")] }], { now })
  assert.equal(result.credits[0].eligible, false)
  assert.equal(result.remaining, 0)
})

test("the Windows command line quotes the program and every argument", () => {
  const program = "C:\\Program Files\\Google\\Cloud SDK\\google-cloud-sdk\\bin\\gcloud.cmd"
  assert.deepEqual(windowsCommand(program, ["auth", "application-default", "login"]), ["/d", "/s", "/c", `""${program}" "auth" "application-default" "login""`])
})

test("gcloud is found on PATH and named by its own path", async () => {
  const root = await mkdtemp(join(tmpdir(), "magpie-gcloud-path-"))
  const bin = join(root, "Cloud SDK")
  const sdk = join(root, "sdk")
  try {
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, "gcloud.cmd"), "@echo off\r\n")
    await mkdir(join(sdk, "bin"), { recursive: true })
    await writeFile(join(sdk, "bin", "gcloud.cmd"), "@echo off\r\n")
    // A PATH entry may be quoted, and the quotes are not part of the directory.
    assert.equal(gcloudProgram({ PATH: `"${bin}"` }), join(bin, "gcloud.cmd"))
    assert.equal(gcloudProgram({ PATH: [bin, root].join(delimiter) }), join(bin, "gcloud.cmd"))
    // The SDK's own root variable names the same installation the SDK reports.
    assert.equal(gcloudProgram({ CLOUDSDK_ROOT_DIR: sdk }), join(sdk, "bin", "gcloud.cmd"))
    // Nothing to find: the name is left to the shell.
    assert.equal(gcloudProgram({ PATH: root }), "gcloud")
    assert.equal(gcloudProgram({}), "gcloud")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("a Windows sign-in names gcloud by its own path, so the batch file finds its Cloud SDK root", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "magpie-gcloud-cwd-"))
  const bin = join(root, "Cloud SDK")
  const elsewhere = join(root, "somewhere else")
  await mkdir(bin, { recursive: true })
  await mkdir(elsewhere, { recursive: true })
  // A batch file prints the directory it was started in, and gcloud takes its
  // Cloud SDK root from there.
  await writeFile(join(bin, "gcloud.cmd"), "@echo off\r\necho dp0=%~dp0\r\n")
  const path = process.env.PATH
  const sdkRoot = process.env.CLOUDSDK_ROOT_DIR
  process.env.PATH = bin
  delete process.env.CLOUDSDK_ROOT_DIR
  try {
    // The batch file sees its own directory. Started by name it would see the
    // caller's, which is where gcloud looks for its library and finds nothing.
    const stdout = await runGcloud(["version"])
    assert.ok(stdout.includes(bin), `expected the script's own directory, got ${stdout}`)
    assert.ok(!stdout.includes(elsewhere), `expected not the caller's directory, got ${stdout}`)
    // And the command line that got there names the file, not the name it has
    // on PATH.
    const started = command("gcloud", ["version"])
    assert.ok(started.args[3].includes(bin), `the command line names ${started.args[3]}`)
  } finally {
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
    if (sdkRoot !== undefined) process.env.CLOUDSDK_ROOT_DIR = sdkRoot
    await rm(root, { recursive: true, force: true })
  }
})

test("a failing Windows gcloud reports its exit code without echoing stderr", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "magpie gcloud failure "))
  const bin = join(root, "bin")
  const previous = process.env.CLOUDSDK_ROOT_DIR
  try {
    await mkdir(bin)
    await writeFile(join(bin, "gcloud.cmd"), "@echo off\r\n>&2 echo SECRET-ERROR-OUTPUT\r\nexit /b 23\r\n")
    process.env.CLOUDSDK_ROOT_DIR = root
    const options = { cloudsdkConfig: join(root, "empty-config") }
    const login = await beginAdcLogin(options)
    const check = (error) => {
      assert.match(error.message, /exit code 23/)
      assert.doesNotMatch(error.message, /SECRET/)
      return true
    }
    await Promise.all([
      assert.rejects(login.done, check),
      assert.rejects(runGcloud(["config", "get-value", "project"], options), check),
    ])
  } finally {
    if (previous === undefined) delete process.env.CLOUDSDK_ROOT_DIR
    else process.env.CLOUDSDK_ROOT_DIR = previous
    await rm(root, { recursive: true, force: true })
  }
})

test("a Windows command line built this way starts the program it names", { skip: process.platform !== "win32" }, async () => {
  const script = join(tmpdir(), `magpie-windows-command-${process.pid}.cmd`)
  await writeFile(script, "@echo off\r\necho started\r\n")
  try {
    const { stdout } = await promisify(execFile)(process.env.ComSpec || "cmd.exe", windowsCommand(script, []), { windowsVerbatimArguments: true })
    assert.match(stdout, /started/)
  } finally {
    await rm(script, { force: true })
  }
})

test("session checking recovers from navigation context loss within the same deadline", async () => {
  let attempts = 0
  let disposed = false
  const timeouts = []
  await assertConsoleSession({
    isClosed: () => false,
    waitForFunction: async (_, argument, options) => {
      timeouts.push(options.timeout)
      if (++attempts === 1) throw new Error("Execution context was destroyed, most likely because of a navigation")
      return { jsonValue: async () => ({ text: "Google Cloud Console" }), dispose: async () => { disposed = true } }
    },
  }, { timeout: 1000 })
  assert.equal(attempts, 2)
  assert.equal(disposed, true)
  assert.ok(timeouts[1] <= timeouts[0])
  await assert.rejects(assertConsoleSession({ isClosed: () => false, waitForFunction: async () => { throw new Error("Unexpected protocol failure") } }), /Unexpected protocol failure/)
})

test("gcloud resolves explicit and configured identities and rejects missing or malformed configuration", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  try {
    assert.deepEqual(await resolveIdentity(), { project: "example-project", account: "user@example.com", source: "gcloud", authMode: "gcloud" })
    assert.equal(await resolveProject({ project: "custom-project" }, () => assert.fail("Explicit project should not query gcloud")), "custom-project")
    process.env.GOOGLE_VERTEX_PROJECT = "environment-project"
    assert.equal(await resolveProject(), "environment-project")
    delete process.env.GOOGLE_VERTEX_PROJECT
    process.env.GOOGLE_CLOUD_PROJECT = "cloud-project"
    assert.equal(await resolveProject(), "cloud-project")
    delete process.env.GOOGLE_CLOUD_PROJECT
    await fixture.set({ project: "(unset)", account: "(unset)" })
    await assert.rejects(resolveProject(), /No Google Cloud project/)
    // The project the signed-in Chrome is on beats anything gcloud remembers,
    // and an explicit project still beats both.
    assert.equal(await resolveProject({ chromeProject: "chrome-project" }), "chrome-project")
    assert.equal(await resolveProject({ project: "explicit-project", chromeProject: "chrome-project" }), "explicit-project")
    await assert.rejects(resolveAccount(), /No Google Cloud account/)
    await assert.rejects(resolveProject({ project: "bad/project" }), /project ID/)
    await assert.rejects(resolveAccount({ account: "--bad@example.com" }), /account email/)
    await fixture.set({ fail: true, stderr: "ERROR: (gcloud.auth.print-access-token) You do not currently have an active account selected.\nSECRET-ERROR-OUTPUT" })
    await assert.rejects(runGcloud(["auth", "print-access-token"]), (error) => {
      assert.match(error.message, /exit code 1/)
      assert.match(error.message, /no active Google Cloud account/i)
      assert.match(error.message, /gcloud auth login/)
      assert.doesNotMatch(error.message, /SECRET/)
      return true
    })
  } finally { await fixture.close() }
})

test("gcloud tokens merge concurrent requests and delegate expiry checks and renewal to gcloud", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  try {
    const getToken = tokenProvider({ account: "pinned@example.com" })
    assert.deepEqual(await Promise.all([getToken(), getToken(), getToken()]), ["fixture-token", "fixture-token", "fixture-token"])
    let calls = (await fixture.calls()).filter((args) => args[1] === "print-access-token")
    assert.equal(calls.length, 1)
    assert.ok(calls[0].includes("--account=pinned@example.com"))
    await fixture.set({ token: "renewed-token" })
    assert.equal(await getToken(), "renewed-token")
    await fixture.set({ fail: true })
    await assert.rejects(getToken(), /gcloud could not/)
    await fixture.set({ token: "recovered-token" })
    assert.equal(await getToken(), "recovered-token")
    for (const token of ["", "bad token"]) {
      await fixture.set({ token })
      await assert.rejects(getToken(), /empty or invalid/)
    }
  } finally { await fixture.close() }
})

test("ADC refresh caches, expires early, merges requests and falls back safely", async () => {
  const fixture = await fakeGcloud()
  const originalNow = Date.now
  try {
    await fixture.setAdc()
    let now = 1000000, calls = 0, fallback = 0
    Date.now = () => now
    const request = async (url, init) => {
      calls++
      assert.equal(url, "https://oauth2.googleapis.com/token")
      assert.equal(init.body.get("client_id"), "id")
      assert.equal(init.body.get("client_secret"), "secret")
      assert.equal(init.body.get("refresh_token"), "refresh")
      assert.equal(init.body.get("grant_type"), "refresh_token")
      return { ok: true, json: async () => ({ access_token: `token-${calls}`, expires_in: 120 }) }
    }
    const run = async () => { fallback++; return "fallback" }
    const getToken = tokenProvider({ authMode: "adc" }, run, request)
    assert.deepEqual(await Promise.all([getToken(), getToken(), getToken()]), ["token-1", "token-1", "token-1"])
    now += 59000
    assert.equal(await getToken(), "token-1")
    now += 1000
    assert.equal(await getToken(), "token-2")
    assert.equal(fallback, 0)
    const failing = tokenProvider({ authMode: "adc" }, run, async () => { throw new Error("secret") })
    assert.equal(await failing(), "fallback")
    assert.equal(fallback, 1)
  } finally { Date.now = originalNow; await fixture.close() }
})

test("ADC tokens are cached only with a usable expiry beyond the renewal margin", async () => {
  const fixture = await fakeGcloud()
  try {
    await fixture.setAdc()
    for (const lifetime of [undefined, null, "3600", 0, -1, NaN, Infinity, 30, 60, 120]) {
      let calls = 0
      const request = async () => {
        const token = `token-${++calls}`
        return { ok: true, json: async () => ({ access_token: token, ...(lifetime === undefined ? {} : { expires_in: lifetime }) }) }
      }
      const getToken = tokenProvider({ authMode: "adc" }, () => assert.fail("A valid OAuth token should not fall back to gcloud"), request)
      assert.equal(await getToken(), "token-1")
      const cached = lifetime === 120
      assert.equal(await getToken(), cached ? "token-1" : "token-2")
      assert.equal(calls, cached ? 1 : 2, `expires_in=${lifetime}`)
    }
  } finally { await fixture.close() }
})

test("token invalidation clears shared cached and pending tokens without restoring an old refresh", async () => {
  const fixture = await fakeGcloud()
  const entered = deferred(), release = deferred()
  let pending
  try {
    await fixture.setAdc()
    let calls = 0
    const request = async () => {
      const call = ++calls
      if (call === 1) { entered.resolve(); await release.promise }
      return { ok: true, json: async () => ({ access_token: `token-${call}`, expires_in: 3600 }) }
    }
    const run = () => assert.fail("OAuth should supply the token")
    const first = tokenProvider({ authMode: "adc" }, run, request)
    const second = tokenProvider({ authMode: "adc" }, run, request)
    pending = first()
    await entered.promise
    second.invalidate()
    assert.equal(await second(), "token-2")
    release.resolve()
    assert.equal(await pending, "token-1")
    assert.equal(await first(), "token-2")
    first.invalidate()
    assert.equal(await second(), "token-3")
    assert.equal(calls, 3)
  } finally { release.resolve(); await pending; await fixture.close() }
})

for (const authMode of ["gcloud", "adc"]) {
  test(`${authMode} accounts sharing a project keep concurrent and subsequent tokens separate`, async () => {
    const fixture = await fakeGcloud()
    try {
      await fixture.setAdc()
      let calls = 0
      const run = async (args, options) => {
        assert.equal(authMode, "gcloud")
        assert.ok(args.includes(`--account=${options.account}`))
        calls++
        await new Promise((resolve) => setImmediate(resolve))
        return `token-${options.account}`
      }
      const request = async () => {
        assert.equal(authMode, "adc")
        const token = `token-${++calls}`
        return { ok: true, json: async () => ({ access_token: token, expires_in: 3600 }) }
      }
      // only the account differs, so another key field cannot hide a collision.
      const options = { project: "shared-project", cloudsdkConfig: fixture.sdk, authMode }
      const first = tokenProvider({ ...options, account: "first@example.com" }, run, request)
      const second = tokenProvider({ ...options, account: "second@example.com" }, run, request)
      const tokens = await Promise.all([first(), second()])
      assert.equal(new Set(tokens).size, 2)
      assert.equal(calls, 2)
      if (authMode === "gcloud") assert.deepEqual(tokens, ["token-first@example.com", "token-second@example.com"])
      assert.equal(await first(), tokens[0])
      assert.equal(await second(), tokens[1])
      assert.equal(calls, authMode === "adc" ? 2 : 4)
    } finally { await fixture.close() }
  })
}

test("CLI verifies gcloud without exposing tokens and rejects all removed key flags", { timeout: 30000 }, async () => {
  for (const flag of ["--source-key", "--key-path", "--service-account"]) {
    await assert.rejects(main(["credentials", flag, "/unused.json"]), /Unknown option/)
  }
  const fixture = await fakeGcloud()
  const originalLog = console.log
  let output
  try {
    console.log = (value) => { output = JSON.parse(value) }
    await main(["credentials", "--account", "selected@example.com"])
    assert.deepEqual(output, { project: "example-project", account: "selected@example.com", source: "gcloud", authMode: "gcloud", inferenceAuth: "token-verified" })
    assert.ok(!JSON.stringify(output).includes("fixture-token"))
  } finally { console.log = originalLog; await fixture.close() }
})

test("ADC names its sign-in from the token, so the row shows the account and not \"Signed in\"", async () => {
  const asked = []
  const request = async (url, init) => {
    asked.push([url, init.headers.authorization])
    return { ok: true, json: async () => ({ email: "adc@example.com", email_verified: true }) }
  }
  assert.equal(await accountOf("fixture-token", request), "adc@example.com")
  assert.deepEqual(asked, [["https://openidconnect.googleapis.com/v1/userinfo", "Bearer fixture-token"]])
  // A refused or broken lookup leaves the sign-in working and unnamed.
  assert.equal(await accountOf("t", async () => ({ ok: false })), undefined)
  assert.equal(await accountOf("t", async () => { throw new Error("offline") }), undefined)
  assert.equal(await accountOf("t", async () => ({ ok: true, json: async () => ({ email: "--not-an-email" }) })), undefined)
})

test("ADC setup reads gcloud's complete consent URL and distinguishes saved ADC from failed consent", { timeout: 30000 }, async () => {
  // gcloud writes its URL across several stderr chunks, as the real one does.
  const sibling = (pieces, code) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    setTimeout(() => { for (const piece of pieces) child.stderr.emit("data", piece); setTimeout(() => child.emit("close", code), 10) }, 5)
    return child
  }
  const missing = () => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    setTimeout(() => child.emit("error", Object.assign(new Error("no gcloud"), { code: "ENOENT" })), 5)
    return child
  }
  const calls = []
  const run = (command, args, options) => {
    calls.push({ command, args, env: options.env })
    return sibling([
      "Your browser has been opened to visit:\n\n    https://accounts.google.com/o/oauth2/auth?response_type=code&cli",
      "ent_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A8085%2F&state=y\n\n",
    ], 0)
  }
  const fixture = await fakeGcloud()
  try {
    await fixture.clearAdc()
    const login = await beginAdcLogin({ project: "example-project" }, run)
    const url = await login.url
    await login.done
    // One URL opened, from gcloud's own flow; BROWSER is neutralised so the
    // plugin's Chrome, and not a second window gcloud starts, shows it.
    assert.match(url, /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?response_type=code&client_id=x/)
    assert.equal(calls[0].command, "gcloud")
    assert.deepEqual(calls[0].args, ["auth", "application-default", "login", "--project=example-project", "--billing-project=example-project"])
    assert.equal(calls[0].env.BROWSER, "true")
    // A chunk boundary is not the end of the URL: nothing is opened until the
    // whole address has arrived.
    const split = (pieces, code) => {
      const child = new EventEmitter()
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {}
      setTimeout(() => { for (const piece of pieces) child.stderr.emit("data", piece) }, 5)
      setTimeout(() => child.emit("exit", code), 40)
      return child
    }
    const closed = (pieces, code) => {
      const child = split(pieces, code)
      child.once("exit", () => child.emit("close", code))
      return child
    }
    const slow = (pieces) => closed([...pieces, "\n"], 0)
    const splitLogin = await beginAdcLogin({}, () => slow(["https://accounts.google.com/o/oauth2/auth?response_type=code", "&client_id=x&state=y"]))
    const splitUrl = await splitLogin.url
    await splitLogin.done
    // The newline gcloud ends the URL with is not part of the address.
    assert.match(splitUrl, /client_id=x&state=y$/)
    // ADC written before gcloud's own quota-project probe failed: the sign-in
    // worked, so the exit code is not the answer.
    await fixture.clearAdc()
    // Real gcloud has saved the file before it exits, so the fake exits only
    // once its write has landed: two independent timers raced on a busy
    // machine, and the exit could be read before the file was there (#835).
    const writesThenFails = () => {
      const child = new EventEmitter()
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {}
      setTimeout(async () => {
        child.stderr.emit("data", "https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=x&state=y\n")
        await fixture.setAdc({ quota_project_id: "adc-project" })
        child.emit("close", 1)
      }, 5)
      return child
    }
    await (await beginAdcLogin({}, writesThenFails)).done
    // Nothing written: that is a real failure.
    await fixture.clearAdc()
    const failure = split(["https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=x&state=y\n"], 23)
    failure.once("exit", (code) => {
      failure.stderr.emit("data", "ERROR: (gcloud.auth.application-default.login) Failed to start a local webserver listening on any port between 8085 and 8185.\nSECRET-ERROR-OUTPUT\n")
      failure.emit("close", code)
    })
    await assert.rejects((await beginAdcLogin({}, () => failure)).done, (error) => {
      assert.match(error.message, /exit code 23/)
      assert.match(error.message, /local OAuth callback server/)
      assert.match(error.message, /gcloud auth application-default login/)
      assert.doesNotMatch(error.message, /state=y|SECRET/)
      return true
    })
    await assert.rejects((await beginAdcLogin({}, missing)).done, /gcloud CLI was not found/)
  } finally { await fixture.close() }
})

test("ADC uses only its own token command, never assumes the active gcloud account, and adds ADC only when there is none", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  let login
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    assert.equal(url, "https://openidconnect.googleapis.com/v1/userinfo")
    return { ok: true, json: async () => ({ email: "user@example.com", sub: "google-user-1" }) }
  }
  try {
    await fixture.setAdc({})
    const identity = await resolveIdentity({ authMode: "adc" })
    assert.deepEqual(identity, { project: "example-project", source: "gcloud", authMode: "adc" })
    assert.equal(await tokenProvider(identity)(), "fixture-token")
    const calls = await fixture.calls()
    assert.ok(calls.some((args) => args.slice(0, 3).join(" ") === "auth application-default print-access-token"))
    // Merely reading an ADC identity never tries to create one.
    assert.ok(!calls.some((args) => args.includes("login")))
    await fixture.set({ fail: true })
    await assert.rejects(tokenProvider(identity)(), /gcloud auth application-default login/)
    // An explicit gcloud mode is the user's own sign-in to make: ADC is used
    // as it stands and never created by the plugin.
    await fixture.setAdc({ quota_project_id: "adc-project" })
    await fixture.set({ token: "fixture-token" })
    login = await startLogin({ project: "example-project", account: "user@example.com", authMode: "gcloud" }, signInWindowOf([]))
    const result = await login.result
    // An explicit gcloud sign-in is the user's own: the window opened and was
    // read for the gcloud identity, and no ADC login was run for them.
    assert.equal(result.project, "example-project")
    assert.equal(result.creditsSession, "ready")
    assert.equal(result.subject, "google-user-1")
    assert.ok(!(await fixture.calls()).some((args) => args.includes("login")))
    await assert.rejects(tokenProvider({ authMode: "unknown" })(), /must be auto, gcloud or adc/)
  } finally { await login?.close(); globalThis.fetch = originalFetch; await fixture.close() }
})

test("auto mode prefers ADC like official Vertex clients, takes its quota project, and falls back to gcloud", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  const original = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false })
  try {
    // No ADC file: the gcloud user login remains the identity.
    assert.equal(await effectiveAuthMode(), "gcloud")
    assert.deepEqual(await resolveIdentity(), { project: "example-project", account: "user@example.com", source: "gcloud", authMode: "gcloud" })
    // ADC exists: it wins, and its project resolves from gcloud config (ADC's quota project is for billing quota, not Vertex project selection).
    await fixture.setAdc({ quota_project_id: "adc-project" })
    assert.equal(await effectiveAuthMode(), "adc")
    assert.deepEqual(await resolveIdentity(), { project: "example-project", source: "gcloud", authMode: "adc" })
    assert.equal(await tokenProvider({})() , "fixture-token")
    assert.ok((await fixture.calls()).some((args) => args.slice(0, 3).join(" ") === "auth application-default print-access-token"))
    // An explicit mode still overrides detection in both directions.
    assert.equal(await effectiveAuthMode({ authMode: "gcloud" }), "gcloud")
    await fixture.clearAdc()
    assert.equal(await effectiveAuthMode({ authMode: "adc" }), "adc")
    // GOOGLE_APPLICATION_CREDENTIALS points ADC at an explicit file.
    const explicit = join(fixture.directory, "service-account.json")
    await writeFile(explicit, JSON.stringify({ type: "service_account", project_id: "file-project" }))
    process.env.GOOGLE_APPLICATION_CREDENTIALS = explicit
    assert.equal(await effectiveAuthMode(), "adc")
    assert.equal(await adcFile(), explicit)
  } finally { globalThis.fetch = original; await fixture.close() }
})

test("a sign-in resolves the Google subject before rejecting an existing ADC account", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  let login
  const original = globalThis.fetch
  globalThis.fetch = mockFetch()
  const root = join(fixture.directory, "plugin")
  try {
    await fixture.set({ token: "user@example.com", pendingToken: "user@example.com" })
    // The plugin's own ADC for this account is the overwrite. gcloud's
    // machine-wide one is not: it belongs to gcloud, is only ever read, and a
    // sign-in writes this plugin's credential beside it.
    const own = adcDirectoryFor("user@example.com", root)
    await mkdir(own, { recursive: true })
    await writeFile(join(own, "application_default_credentials.json"), JSON.stringify({ type: "authorized_user", client_id: "id", client_secret: "secret", refresh_token: "refresh" }))
    const visited = []
    const openWindow = async ({ url }) => {
      visited.push(new URL(url))
      return {
        ended: new Promise((resolve) => setTimeout(resolve, 5)),
        openTab: async () => true,
        close: async () => {},
      }
    }
    login = await startLogin({ adcRoot: root, account: "user@example.com" }, openWindow)
    const result = await login.result
    assert.equal(result.creditsSession, "unavailable")
    assert.match(result.warning, /already signed in|ADC already existed/i)
    // Consent identifies the subject in a staging directory. The original ADC
    // is never overwritten, even though another consent window was opened.
    assert.equal(visited.length, 1)
    assert.equal(await readFile(join(own, "application_default_credentials.json"), "utf8").then((text) => JSON.parse(text).refresh_token), "refresh")
  } finally { await login?.close(); globalThis.fetch = original; await fixture.close() }
})

test("ADC reads and new directories stay under the plugin root, independent of machine credentials", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  const root = join(fixture.directory, "plugin")
  const original = globalThis.fetch
  globalThis.fetch = mockFetch()
  try {
    for (const account of ["first@example.com", "second@example.com"]) {
      const own = adcDirectoryFor(account, root)
      assert.equal(await adcDirectoryOwnedBy(account, root), own)
      assert.equal(await adcDirectoryToCreate(account, root), own)
    }
    const own = adcDirectoryFor("first@example.com", root)
    await mkdir(own, { recursive: true })
    await writeFile(join(own, "application_default_credentials.json"), "{}")
    await fixture.set({ token: "first@example.com" })
    assert.equal(await adcDirectoryOwnedBy("first@example.com", root), own)
    assert.equal(await adcDirectoryToCreate("first@example.com", root), own)
    assert.equal(await adcDirectoryOwnedBy("second@example.com", root), adcDirectoryFor("second@example.com", root))
    // A machine ADC is readable as an import, never the destination of a new
    // account, even when CLOUDSDK_CONFIG points somewhere else.
    await fixture.setAdc()
    process.env.CLOUDSDK_CONFIG = join(fixture.directory, "someone-elses-sdk")
    assert.equal(await adcFile(), join(fixture.sdk, "application_default_credentials.json"))
    assert.equal(await adcDirectoryToCreate("third@example.com", root), adcDirectoryFor("third@example.com", root))
    const named = join(fixture.directory, "own-sdk")
    process.env.GOOGLE_APPLICATION_CREDENTIALS = join(fixture.directory, "elsewhere.json")
    assert.equal(await adcFile({ cloudsdkConfig: named }), join(named, "application_default_credentials.json"))
    assert.equal(await hasAdc({ cloudsdkConfig: named }), false)
  } finally {
    globalThis.fetch = original
    await fixture.close()
  }
})

// The one window a sign-in opens. Nothing is attached to it, so what it offers
// is the address it was opened on, the tabs handed to it afterwards (gcloud's
// consent page), and the moment it ends — which, for a person who has just
// signed in, is immediately.
function signInWindowOf(visited, tabs = []) {
  const opened = new Promise((resolve) => setTimeout(resolve, 5))
  return async ({ url }) => {
    visited.push(new URL(url))
    return {
      ended: opened,
      openTab: async (tabUrl) => { tabs.push(tabUrl); return true },
      close: async () => {},
    }
  }
}


// A page for a Chrome profile that holds several Google accounts. Google's
// add-account page brings the browser back to the Console as the account that
// was just signed in there, which is what `added` stands in for.
function profileOf(accounts, project = "adc-project", added = accounts.at(-1)) {
  const visited = []
  const consolePage = () => new URL("https://console.cloud.google.com/?hl=en")
  const page = {
    goto: async (url) => { visited.push(new URL(url)) },
    url: () => String(visited.at(-1) ?? ""),
    isClosed: () => false,
    waitForFunction: async (fn) => {
      const source = String(fn)
      if ((visited.at(-1)?.host ?? "") === "accounts.google.com") {
        // Signing in on that page returns to the Console as the added account.
        if (source.includes("last_project_id")) {
          visited.push(consolePage())
          return { jsonValue: async () => project, dispose: async () => {} }
        }
        return { jsonValue: async () => ({ text: "Sign in with your Google Account" }), dispose: async () => {} }
      }
      if (source.includes("gserviceaccount")) {
        const at = visited.at(-1)
        const byEmail = accounts.find((account) => at?.searchParams.get("authuser") === account)
        return { jsonValue: async () => byEmail ?? added ?? accounts[0], dispose: async () => {} }
      }
      if (source.includes("last_project_id")) return { jsonValue: async () => project, dispose: async () => {} }
      return { jsonValue: async () => ({ text: "Google Cloud Console" }), dispose: async () => {} }
    },
  }
  return { page, visited, close: async () => {} }
}

// Routes fetch requests by URL host for testing sign-in and project listing.
const mockFetch = (projects = [{ projectId: "example-project", name: "Example Project", lifecycleState: "ACTIVE" }], subject) => async (url, init) => {
  const parsed = new URL(url)
  if (parsed.host === "openidconnect.googleapis.com") {
    return {
      ok: true,
      json: async () => ({
        email: String(init.headers.authorization).replace(/^Bearer /, ""),
        sub: subject ?? `subject-${createHash("sha256").update(init.headers.authorization).digest("hex")}`,
      }),
    }
  }
  if (parsed.host === "cloudresourcemanager.googleapis.com") {
    return {
      ok: true,
      json: async () => ({ projects }),
    }
  }
  if (parsed.host === "serviceusage.googleapis.com") {
    const match = parsed.pathname.match(/\/v1\/projects\/([^/]+)\/services\/aiplatform\.googleapis\.com/)
    const projectId = match ? decodeURIComponent(match[1]) : undefined
    const candidate = projects.find((p) => p.projectId === projectId)
    const enabled = candidate ? candidate.vertexEnabled !== false : false
    return {
      ok: true,
      json: async () => ({ state: enabled ? "ENABLED" : "DISABLED" }),
    }
  }
  return { ok: false, status: 404 }
}

test("a named sign-in saves its own ADC and refuses a later duplicate", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  let login
  let duplicate
  const original = globalThis.fetch
  globalThis.fetch = mockFetch(undefined, "google-user-1")
  try {
    const account = "me@example.com"
    const root = join(fixture.directory, "plugin")
    const own = adcDirectoryFor(account, root)
    await fixture.set({ approved: account })
    const visited = []
    login = await startLogin({ adcRoot: root, account }, signInWindowOf(visited))
    assert.deepEqual(await login.result, {
      project: "example-project", account, accountId: account, subject: "google-user-1", source: "gcloud", authMode: "adc", cloudsdkConfig: own, creditsSession: "ready",
    })
    assert.equal(visited.length, 1)
    const file = join(own, "application_default_credentials.json")
    const saved = await readFile(file, "utf8")
    assert.equal(JSON.parse(saved).approved, account)
    assert.equal(await adcDirectoryOwnedBy(account, root), own)
    duplicate = await startLogin({ adcRoot: root, account }, signInWindowOf(visited))
    assert.match((await duplicate.result).warning, /already signed in/)
    assert.equal(visited.length, 2)
    assert.equal(await readFile(file, "utf8"), saved)
    assert.deepEqual(await readdir(root), ["adc-me-example-com"])
  } finally { await login?.close(); await duplicate?.close(); globalThis.fetch = original; await fixture.close() }
})

for (const named of [true, false]) {
  test(`accounts with the same slug keep separate ADCs after ${named ? "named" : "unnamed"} sign-ins`, { timeout: 30000 }, async () => {
    const fixture = await fakeGcloud()
    const original = globalThis.fetch
    globalThis.fetch = mockFetch()
    try {
      const root = join(fixture.directory, "plugin")
      const first = "a.b@x.com"
      const second = "a-b@x.com"
      const plain = adcDirectoryFor(first, root)
      const hashed = `${plain}-${createHash("sha256").update(second).digest("hex").slice(0, 6)}`
      assert.equal(adcSlug(first), adcSlug(second))
      const visited = []
      const signIn = async (account) => {
        await fixture.set({ approved: account })
        const login = await startLogin({ adcRoot: root, ...(named ? { account } : {}) }, signInWindowOf(visited))
        try { return await login.result } finally { await login.close() }
      }
      const one = await signIn(first)
      assert.equal(one.account, first)
      assert.equal(one.cloudsdkConfig, plain)
      assert.equal(one.creditsSession, "ready")
      const saved = await readFile(join(plain, "application_default_credentials.json"), "utf8")
      // A definite mismatch chooses the second account's directory even before
      // it exists; reading must never borrow the first account's ADC.
      assert.equal(await adcDirectoryOwnedBy(second, root), hashed)
      assert.equal(await adcDirectoryToCreate(second, root), hashed)
      const two = await signIn(second)
      assert.equal(two.account, second)
      assert.equal(two.cloudsdkConfig, hashed)
      assert.equal(two.project, "example-project")
      assert.equal(two.creditsSession, "ready")
      assert.equal(visited.length, 2)
      for (const [account, directory] of [[first, plain], [second, hashed]]) {
        assert.equal(await adcDirectoryOwnedBy(account, root), directory)
        assert.equal(await adcDirectoryToCreate(account, root), directory)
        assert.equal(await tokenProvider({ authMode: "adc", cloudsdkConfig: directory })(), account)
        const duplicate = await signIn(account)
        assert.equal(duplicate.project, undefined)
        assert.match(duplicate.warning, /already signed in/)
      }
      assert.equal(await readFile(join(plain, "application_default_credentials.json"), "utf8"), saved)
      assert.equal(JSON.parse(await readFile(join(hashed, "application_default_credentials.json"), "utf8")).approved, second)
      assert.deepEqual((await readdir(root)).sort(), [plain, hashed].map((directory) => directory.slice(root.length + 1)).sort())
    } finally { globalThis.fetch = original; await fixture.close() }
  })
}

test("a sign-in without gcloud finishes promptly, opens no window, and removes its directory", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  const original = globalThis.fetch
  globalThis.fetch = async () => assert.fail("A missing gcloud must not make a Google request")
  try {
    const root = join(fixture.directory, "plugin")
    const empty = join(fixture.directory, "empty-path")
    await mkdir(empty)
    process.env.PATH = empty
    for (const account of [undefined, "me@example.com"]) {
      const visited = []
      const login = await startLogin({ adcRoot: root, account, loginTimeout: 20000 }, signInWindowOf(visited))
      let timer
      try {
        const result = await Promise.race([
          login.result,
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Missing gcloud left sign-in pending")), 2000) }),
        ])
        assert.equal(result.project, undefined)
        assert.equal(result.creditsSession, "unavailable")
        assert.match(result.warning, /gcloud CLI was not found/)
        assert.deepEqual(visited, [])
        assert.deepEqual(await readdir(root), [])
      } finally { clearTimeout(timer); await login.close() }
    }
  } finally { globalThis.fetch = original; await fixture.close() }
})

test("a second sign-in opens Google's add-account page directly and takes the account it returns", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  let login
  try {
    const first = "first@example.com"
    const second = "second@example.com"
    const root = join(fixture.directory, "plugin")
    const own = adcDirectoryFor(second, root)
    // The consent page is approved as the second account: that is the token the
    // staging directory prints, and the only place the account is learned from.
    await fixture.set({ token: first, pendingToken: second })
    const original = globalThis.fetch
    globalThis.fetch = mockFetch()
    try {
      // An account this plugin already filed is what makes a sign-in an
      // addition; the machine's own ADC is not this plugin's account list, so
      // it would not put the add-account page in front of the sign-in.
      const known = adcDirectoryFor(first, root)
      await mkdir(known, { recursive: true })
      await writeFile(join(known, "application_default_credentials.json"), JSON.stringify({ type: "authorized_user", client_id: "id", client_secret: "secret", refresh_token: "refresh" }))
      const visited = []
      const tabs = []
      login = await startLogin({ adcRoot: root, profile: join(fixture.directory, "profile") }, signInWindowOf(visited, tabs, second))
      const result = await login.result
      assert.equal(result.account, second)
      // The very first page is Google's add-account page; there is no address
      // to type and no account to pick from a list beforehand.
      assert.equal(visited[0].host, "accounts.google.com")
      assert.equal(visited[0].pathname, "/AddSession")
      // One window: the account is learned from the token the consent page
      // produced, so nothing else is opened to ask who it is.
      assert.equal(visited.length, 1)
      // (The consent tab itself is covered where gcloud's URL is read: the
      // fixture's gcloud writes ADC without printing one.)
      assert.deepEqual(tabs, [])
      // The second account's ADC went to its own directory, and no staging
      // directory was left behind.
      assert.equal(await adcFile({ cloudsdkConfig: own }), join(own, "application_default_credentials.json"))
      assert.deepEqual((await readdir(root)).filter((name) => name.includes("pending")), [])
    } finally { await login?.close(); globalThis.fetch = original }
  } finally { await fixture.close() }
})

test("a sign-in whose ADC names an account not signed in here is a new account", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  let login
  try {
    const email = "unwritten@example.com"
    const root = join(fixture.directory, "plugin")
    await fixture.clearAdc()
    await fixture.set({ token: email, pendingToken: email })
    const original = globalThis.fetch
    globalThis.fetch = mockFetch()
    try {
      login = await startLogin({ adcRoot: root, profile: join(fixture.directory, "profile") }, signInWindowOf([], []))
      const result = await login.result
      assert.equal(result.account, email)
      assert.equal(result.creditsSession, "ready")
    } finally { await login?.close(); globalThis.fetch = original }
  } finally { await fixture.close() }
})

test("adding an account whose ADC lives in machine config succeeds", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  let login
  try {
    const first = "first@example.com"
    const root = join(fixture.directory, "plugin")
    await fixture.set({ token: first, pendingToken: first })
    const original = globalThis.fetch
    globalThis.fetch = mockFetch()
    try {
      await fixture.setAdc()
      // Machine ADC does not make an account already signed in, so it can be added.
      login = await startLogin({ adcRoot: root, profile: join(fixture.directory, "profile") }, signInWindowOf([]))
      const result = await login.result
      assert.equal(result.account, first)
      assert.equal(result.creditsSession, "ready")
    } finally { await login?.close(); globalThis.fetch = original }
  } finally { await fixture.close() }
})

test("an account whose project list has no Vertex-enabled project fails the sign-in, registers nothing, and leaves no ADC directory behind", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  let login
  try {
    const email = "noproject@example.com"
    const root = join(fixture.directory, "plugin")
    await fixture.clearAdc()
    await fixture.set({ token: email, pendingToken: email })
    const original = globalThis.fetch
    globalThis.fetch = mockFetch([])
    try {
      login = await startLogin({ adcRoot: root, profile: join(fixture.directory, "profile") }, signInWindowOf([], []))
      const result = await login.result
      assert.equal(result.creditsSession, "unavailable")
      assert.match(result.warning, /has Vertex AI enabled|Create a Google Cloud project and enable the Vertex AI API/i)
      assert.deepEqual(await readdir(root).catch(() => []), [])
    } finally { await login?.close(); globalThis.fetch = original }
  } finally { await fixture.close() }
})

test("a consent page approved as another account saves nothing and keeps no ADC for the wanted one", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  let login
  try {
    const wanted = "wanted@example.com"
    const other = "other@example.com"
    const root = join(fixture.directory, "plugin")
    const own = adcDirectoryFor(wanted, root)
    // This machine's own gcloud sign-in is the account the row named; the
    // consent page is approved as someone else, and the token written for that
    // row says so.
    await fixture.set({ token: wanted, pendingToken: other })
    const original = globalThis.fetch
    globalThis.fetch = mockFetch()
    try {
      login = await startLogin({ adcRoot: root, account: wanted, profile: join(fixture.directory, "profile") }, signInWindowOf([]))
      const result = await login.result
      assert.equal(result.creditsSession, "unavailable")
      assert.match(result.warning, /consent page approved other@example\.com, not wanted@example\.com/)
      // Nothing was filed under the wanted account, and no directory is left
      // that a later sign-in would read as one already signed in.
      await assert.rejects(readFile(join(own, "application_default_credentials.json")))
      for (const name of await readdir(root).catch(() => [])) {
        await assert.rejects(readFile(join(root, name, "application_default_credentials.json")), `${name} still holds an ADC`)
      }
    } finally { await login?.close(); globalThis.fetch = original }
  } finally { await fixture.close() }
})

// A gcloud config directory holds far more than ADC: the named configurations
// and the credential database behind every `gcloud auth login` on the machine.
// A sign-in that has to undo what it wrote must undo exactly one file.
test("a sign-in that saves nothing leaves the user's gcloud config directory untouched", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  let login
  const sdk = join(fixture.directory, "users-gcloud")
  try {
    await mkdir(join(sdk, "configurations"), { recursive: true })
    await writeFile(join(sdk, "configurations", "config_default"), "[core]\nproject = kept-project\n")
    await writeFile(join(sdk, "credentials.db"), "kept-credential-database")
    // The consent page approves someone other than the account the row named.
    await fixture.set({ token: "other@example.com", pendingToken: "other@example.com" })
    const original = globalThis.fetch
    globalThis.fetch = mockFetch()
    try {
      login = await startLogin({ adcRoot: join(fixture.directory, "plugin"), cloudsdkConfig: sdk, account: "me@example.com", profile: join(fixture.directory, "profile") }, signInWindowOf([]))
      const result = await login.result
      assert.equal(result.creditsSession, "unavailable")
      assert.match(result.warning, /consent page approved other@example\.com, not me@example\.com/)
      // Nothing of the user's was removed.
      assert.equal(await readFile(join(sdk, "credentials.db"), "utf8"), "kept-credential-database")
      assert.equal(await readFile(join(sdk, "configurations", "config_default"), "utf8"), "[core]\nproject = kept-project\n")
      // And the ADC file this run wrote is gone, with the directory it made.
      await assert.rejects(readFile(join(fixture.directory, "plugin", "adc-me-example-com", "application_default_credentials.json")))
    } finally { await login?.close(); globalThis.fetch = original }
  } finally { await fixture.close() }
})

test("a sign-in refuses to file one account's ADC and cookies under another", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  let login
  try {
    // No ADC yet, so this run would write one; the consent page approves
    // someone else, and the token is the only thing that can say so. That
    // account is not one this machine already signed in with, so the refusal
    // is about the mismatch and not about adding a duplicate.
    await fixture.clearAdc()
    await fixture.set({ token: "someone-else@example.com", pendingToken: "someone-else@example.com", approved: "someone-else@example.com" })
    const original = globalThis.fetch
    globalThis.fetch = mockFetch()
    try {
      let closed = 0
      const openWindow = async () => ({
        ended: new Promise((resolve) => setTimeout(resolve, 5)),
        openTab: async () => true,
        close: async () => { closed++ },
      })
      const root = join(fixture.directory, "plugin")
      login = await startLogin({ account: "intended@example.com", adcRoot: root, profile: join(fixture.directory, "profile") }, openWindow)
      const result = await login.result
      // The consent page approved another account: the sign-in fails instead of
      // recording intended@example.com over the wrong cookies and ADC.
      assert.equal(result.creditsSession, "unavailable")
      assert.match(result.warning, /consent page approved someone-else@example\.com, not intended@example\.com/)
      // Nothing was filed under the account that was wanted.
      assert.deepEqual(await readdir(root).catch(() => []), [])
      await login.close()
      assert.equal(closed, 1)
    } finally { await login?.close(); globalThis.fetch = original }
  } finally { await fixture.close() }
})

// Exercise the model fallback with a real fixture token and an offline response;
// "invalid" is syntactically a valid project ID, so it does not stop discovery.
test("plugin is its own gcp-ai row, not Magpie's built-in Vertex provider", { timeout: 30000 }, async () => {
  const hooks = await plugin()
  // The built-in google-vertex row keeps its own project, location and ADC
  // path; nothing here renames itself onto it.
  assert.equal(hooks.provider.id, "gcp-ai")
  assert.equal(hooks.auth.provider, "gcp-ai")
  assert.equal(typeof hooks.auth.usage, "function")
  assert.equal(typeof hooks.auth.loader, "function")
  assert.equal(hooks.auth.methods[0].type, "oauth")
  assert.match(hooks.auth.icon, /^data:image\/png;base64,/)
  // No switches: there is nothing for a user to turn on before the row works.
  assert.equal(hooks.auth.options, undefined)
  const config = {}
  await hooks.config(config)
  assert.equal(config.provider["gcp-ai"].name, "GCP AI")
  assert.equal(config.provider["gcp-ai"].npm, "@ai-sdk/google")
  // A row Magpie configured with no models stays empty until someone presses
  // Fetch models, so the config hook hands over Google's current catalog. The
  // provider hook replaces it with what the signed-in project can call.
  const seeded = config.provider["gcp-ai"].models
  assert.equal(seeded["gemini-4-neon"].name, "Gemini 4 Neon")
  assert.deepEqual(seeded["gemini-4-neon"].variants, { low: { reasoning_effort: "low" }, medium: { reasoning_effort: "medium" }, high: { reasoning_effort: "high" }, xhigh: { reasoning_effort: "xhigh" } })
  assert.equal(seeded["gemini-4-argon"].name, "Gemini 4 Argon")
  assert.deepEqual(seeded["gemini-4-argon"].variants, { low: { reasoning_effort: "low" }, medium: { reasoning_effort: "medium" }, high: { reasoning_effort: "high" } })
  assert.equal(seeded["gemini-2.5-pro"].reasoning, false)
  // Retired models are in no list: the catalog still names them and calling one
  // answers 404, so a seed carrying them would offer models that cannot load.
  for (const gone of ["gemini-1.5-pro-002", "gemini-2.5-flash-preview-04-17", "gemini-2.5-pro-exp-03-25"]) assert.equal(seeded[gone], undefined)
  // Thirteen chat models, and no speech, image, transcription or embedding model.
  assert.equal(Object.keys(seeded).length, 13)
  assert.equal(Object.keys(seeded).filter((id) => /tts|embedding|transcribe|image|live|translate|nano-banana|omni/.test(id)).length, 0)
  // The provider hook is handed the whole provider info, not its models. A
  // failure must give back provider.models: handing back the object made
  // magpie read its keys as model ids and offer "id", "name" and "source" as
  // models on the row.
  const previousCache = process.env.XDG_CACHE_HOME
  const directory = await mkdtemp(join(tmpdir(), "vertex-fallback-"))
  process.env.XDG_CACHE_HOME = join(directory, "cache")
  const fixture = await fakeGcloud()
  const original = globalThis.fetch
  let requests = 0
  globalThis.fetch = async () => { requests++; return { ok: false, status: 403 } }
  try {
    await fixture.setAdc()
    const info = { id: "gcp-ai", name: "GCP AI", source: "config", models: { "gemini-2.5-flash": { id: "gemini-2.5-flash" } } }
    const fallback = await hooks.provider.models(info, { auth: { authMode: "adc", project: "invalid" } })
    assert.deepEqual(fallback, info.models)
    assert.equal(fallback.id, undefined)
    assert.equal(fallback.source, undefined)
    assert.equal(requests, 2)
  } finally {
    globalThis.fetch = original
    await fixture.close()
    await rm(directory, { recursive: true, force: true })
    if (previousCache === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = previousCache
  }
  const usageFixture = await fakeGcloud()
  try {
    // No switch stands between the row and its balance: asking for usage reads
    // the Console, which here reaches the billing-account check.
    const usage = await hooks.auth.usage(async () => ({ type: "oauth" }), { options: { billingAccount: "invalid" } })
    assert.equal(usage.signIn, "kept")
    assert.match(usage.error, /billing account ID/)
    // Nothing magpie hands the plugin turns the read off: a plugin options JSON
    // and a row option both leave it reading.
    const fromOptions = await plugin({}, { credits: false })
    const still = await fromOptions.auth.usage(async () => ({ type: "oauth" }), { options: { billingAccount: "invalid" } })
    assert.match(still.error, /billing account ID/)
    const fromRow = await plugin({ magpie: { option: () => false } })
    const reads = await fromRow.auth.usage(async () => ({ type: "oauth" }), { options: { billingAccount: "invalid" } })
    assert.match(reads.error, /billing account ID/)
  } finally { await usageFixture.close() }
})

test("models are Google's catalog per project and location, newest first, dressed with the catalog's numbers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vertex-models-test-"))
  const previousCache = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = directory
  try {
    // A cached discovery is returned as it was read, without asking Google.
    // The location is part of the cache's identity, because the same project
    // serves a different list in each one.
    const key = (location) => "models-" + createHash("sha256").update(JSON.stringify(["", "", "", location])).digest("hex").slice(0, 16) + ".json"
    const file = join(directory, "magpie", "gcp-ai", key("global"))
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify({ project: "example-project", ids: ["gemini-4-argon", "gemini-3.8-flash"], fetchedAt: new Date().toISOString() }))
    assert.deepEqual((await availableModels({ location: "global" })).ids, ["gemini-4-argon", "gemini-3.8-flash"])
    // A region's list is not the global one: it is asked for separately.
    await writeFile(join(directory, "magpie", "gcp-ai", key("us-central1")), JSON.stringify({ project: "example-project", ids: ["gemini-regional"], fetchedAt: new Date().toISOString() }))
    assert.deepEqual((await availableModels({ location: "us-central1" })).ids, ["gemini-regional"])
    await assert.rejects(availableModels({ location: "not a region" }), /GOOGLE_VERTEX_LOCATION/)
    // Speech, transcription, translation, embeddings, live and image models
    // are not chat models, however Google lists them.
    const models = toProviderModels(["gemini-4-argon", "gemini-3.8-flash"], { "gemini-4-argon": { name: "Gemini 4 Argon", limit: { context: 1048576, output: 65536 }, cost: { input: 2, output: 10, cache_read: 0.1 }, reasoning_options: [{ type: "effort", values: ["low", "high"] }] } }, "gcp-ai")
    assert.deepEqual(Object.keys(models).sort(), ["gemini-3.8-flash", "gemini-4-argon"])
    // Newest first, by the catalog's release date; a model it doesn't describe
    // goes after the ones it does.
    const dated = { "gemini-2.5-pro": { release_date: "2025-06-17" }, "gemini-4-argon": { release_date: "2026-10-13" } }
    assert.deepEqual(Object.keys(toProviderModels(["gemini-2.5-pro", "undated", "gemini-4-argon"], dated, "gcp-ai")), ["gemini-4-argon", "gemini-2.5-pro", "undated"])
    assert.equal(models["gemini-4-argon"].api.id, "gemini-4-argon")
    assert.equal(models["gemini-4-argon"].api.npm, "@ai-sdk/google")
    assert.equal(models["gemini-4-argon"].limit.context, 1048576)
    assert.deepEqual(Object.keys(models["gemini-4-argon"].variants), ["low", "high"])
    // A model the catalog doesn't know is still listed, from Google's id alone.
    assert.equal(models["gemini-3.8-flash"].name, "gemini-3.8-flash")
    assert.equal(models["gemini-3.8-flash"].api.id, "gemini-3.8-flash")
  } finally {
    if (previousCache === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = previousCache
    await rm(directory, { recursive: true, force: true })
  }
})

test("a retired model Google still lists is left out, and only a 404 counts as gone", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "vertex-probe-test-"))
  const previousCache = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = directory
  const original = globalThis.fetch
  const fixture = await fakeGcloud()
  try {
    await fixture.setAdc()
    // The catalog names four models. probed answers for each: a live model
    // takes the token count, a retired one is NOT_FOUND, one this account may
    // not call is FORBIDDEN, and one drops the connection.
    const catalog = ["gemini-4-argon", "gemini-1.5-pro-002", "gemini-3.5-flash", "gemini-2.5-pro"]
    const answer = { "gemini-4-argon": 200, "gemini-1.5-pro-002": 404, "gemini-3.5-flash": 403, "gemini-2.5-pro": -1 }
    const asked = []
    globalThis.fetch = async (url) => {
      const parsed = new URL(url)
      if (parsed.host !== "aiplatform.googleapis.com") return { ok: false, status: 404, json: async () => ({}) }
      if (parsed.pathname.endsWith("/publishers/google/models")) {
        return { ok: true, json: async () => ({ publisherModels: catalog.map((id) => ({ name: `publishers/google/models/${id}` })) }) }
      }
      const id = parsed.pathname.match(/models\/([^:]+):countTokens$/)?.[1]
      asked.push(id)
      const status = answer[id]
      if (status === -1) throw Object.assign(new Error("fetch failed"), { name: "TimeoutError" })
      return { ok: status === 200, status, json: async () => ({ totalTokens: 1 }) }
    }
    const listed = await availableModels({ project: "example-project", location: "global", authMode: "adc", force: true })
    // A model answering NOT_FOUND is not deployed and is dropped. FORBIDDEN, a
    // dropped connection and a timeout are not answers about the model, so
    // those stay: losing a working model to a bad minute is worse than listing
    // one that may refuse.
    assert.deepEqual(listed.ids, ["gemini-4-argon", "gemini-3.5-flash", "gemini-2.5-pro"])
    assert.deepEqual(asked.sort(), [...catalog].sort())
    // Nothing was generated: the probe reads the request, it does not bill one.
    assert.equal(asked.length, catalog.length)
  } finally {
    globalThis.fetch = original
    if (previousCache === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = previousCache
    await fixture.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("every model answering 404 is a broken read, not an empty provider", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "vertex-probe-all-test-"))
  const previousCache = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = directory
  const original = globalThis.fetch
  const fixture = await fakeGcloud()
  try {
    await fixture.setAdc()
    // A wrong project or location answers NOT_FOUND for the whole catalog. That
    // is the read being wrong, not the project having no models, so Google's
    // names are kept rather than the row being emptied.
    globalThis.fetch = async (url) => {
      const parsed = new URL(url)
      if (parsed.host !== "aiplatform.googleapis.com") return { ok: false, status: 404, json: async () => ({}) }
      if (parsed.pathname.endsWith("/publishers/google/models")) {
        return { ok: true, json: async () => ({ publisherModels: [{ name: "publishers/google/models/gemini-4-argon" }, { name: "publishers/google/models/gemini-2.5-pro" }] }) }
      }
      return { ok: false, status: 404, json: async () => ({}) }
    }
    const listed = await availableModels({ project: "example-project", location: "global", authMode: "adc", force: true })
    assert.deepEqual(listed.ids, ["gemini-4-argon", "gemini-2.5-pro"])
  } finally {
    globalThis.fetch = original
    if (previousCache === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = previousCache
    await fixture.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("closing a login waits for its pending identity work before fetch is restored", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  const original = globalThis.fetch
  const entered = deferred()
  const release = deferred()
  let login
  globalThis.fetch = async (...args) => {
    entered.resolve()
    await release.promise
    return mockFetch()(...args)
  }
  try {
    await fixture.set({ approved: "closing@example.com" })
    login = await startLogin({ adcRoot: join(fixture.directory, "plugin"), account: "closing@example.com" }, signInWindowOf([]))
    await entered.promise
    let closed = false
    const closing = login.close().then(() => { closed = true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(closed, false, "close returned while identity lookup was still running")
    release.resolve()
    await closing
    assert.equal(closed, true)
    assert.equal((await login.result).project, undefined)
  } finally {
    release.resolve()
    await login?.close()
    globalThis.fetch = original
    await fixture.close()
  }
})

for (const retryStatus of [200, 401]) {
  test(`a model 401 refreshes the cached token and retries once even when the retry returns ${retryStatus}`, async () => {
    const fixture = await fakeGcloud()
    const original = globalThis.fetch
    const probed = deferred()
    let tokens = 0, models = 0
    const body = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] })
    globalThis.fetch = async (input) => {
      const url = String(input.url ?? input)
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: `token-${++tokens}`, expires_in: 3600 })
      }
      if (url.includes("/v1/projects/")) {
        probed.resolve()
        return Response.json({}, { status: 403 })
      }
      models++
      assert.equal(input.headers.get("authorization"), `Bearer token-${models}`)
      assert.equal(input.headers.get("x-goog-user-project"), "retry-project")
      assert.equal(input.headers.get("x-goog-api-key"), null)
      assert.equal(input.headers.get("x-api-key"), null)
      assert.equal(input.headers.get("content-type"), "application/json")
      assert.equal(input.redirect, "error")
      assert.equal(input.method, "POST")
      assert.equal(await input.text(), body)
      return Response.json({ attempt: models }, { status: models === 1 ? 401 : retryStatus })
    }
    try {
      await fixture.setAdc()
      const hooks = await plugin()
      const auth = { project: "retry-project", accountId: "retry@example.com", authMode: "adc", cloudsdkConfig: fixture.sdk }
      const loaded = await hooks.auth.loader(async () => auth)
      await probed.promise
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(tokens, 1)
      const response = await loaded.fetch(`${loaded.baseURL}/models/gemini-2.5-flash:generateContent`, {
        method: "POST", body,
        headers: { "content-type": "application/json", "x-goog-api-key": "removed", "x-api-key": "removed", authorization: "Bearer replaced" },
      })
      assert.equal(response.status, retryStatus)
      assert.deepEqual(await response.json(), { attempt: 2 })
      assert.equal(tokens, 2)
      assert.equal(models, 2)
    } finally { globalThis.fetch = original; await fixture.close() }
  })
}

test("a 401 replays an in-memory body without cloning it, and does not retry a stream", async () => {
  const fixture = await fakeGcloud()
  const originalFetch = globalThis.fetch
  const originalClone = Request.prototype.clone
  let clones = 0
  Request.prototype.clone = function () {
    clones++
    return originalClone.call(this)
  }
  const probed = deferred()
  let tokens = 0, models = 0, pulls = 0
  let mode = "bytes"
  const bytes = new TextEncoder().encode(JSON.stringify({ contents: [{ role: "user", parts: [{ text: "bytes" }] }] }))
  const hardened = JSON.stringify({
    contents: [
      { role: "user", parts: [{ text: "fix the bug" }] },
      { role: "model", parts: [{ text: "done" }] },
    ],
  })
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: `token-${++tokens}`, expires_in: 3600 })
    if (url.includes("/v1/projects/")) { probed.resolve(); return Response.json({}, { status: 403 }) }
    models++
    const token = input.headers.get("authorization")
    const text = await input.text()
    if (mode === "bytes") {
      assert.equal(text, new TextDecoder().decode(bytes))
      if (models === 1) return Response.json({}, { status: 401 })
      assert.equal(token, "Bearer token-2")
      return Response.json({ tokens: 1 })
    }
    if (mode === "stream") return Response.json({}, { status: 401 })
    if (mode === "again") {
      assert.equal(token, "Bearer token-3")
      assert.equal(text, new TextDecoder().decode(bytes))
      return Response.json({ tokens: 1 })
    }
    const sent = JSON.parse(text)
    assert.equal(sent.contents.at(-1).role, "user", "the retry sends the hardened conversation")
    assert.notEqual(text, hardened)
    if (models === 1) return Response.json({}, { status: 401 })
    assert.equal(token, "Bearer token-4")
    return Response.json({ ok: true })
  }
  try {
    await fixture.setAdc()
    const hooks = await plugin()
    const auth = { project: "body-project", accountId: "body@example.com", authMode: "adc", cloudsdkConfig: fixture.sdk }
    const loaded = await hooks.auth.loader(async () => auth)
    await probed.promise
    await new Promise((resolve) => setImmediate(resolve))
    const countURL = `${loaded.baseURL}/models/gemini-2.5-flash:countTokens`
    const counted = await loaded.fetch(countURL, { method: "POST", body: bytes, headers: { "content-type": "application/json" } })
    assert.equal(counted.status, 200)
    assert.equal(models, 2)
    assert.equal(tokens, 2)
    assert.equal(clones, 0, "an in-memory body is replayed without cloning the request")

    mode = "stream"
    models = 0
    const stream = new ReadableStream({
      pull(controller) {
        pulls++
        controller.enqueue(bytes)
        controller.close()
      },
    })
    const refused = await loaded.fetch(countURL, { method: "POST", body: stream, duplex: "half", headers: { "content-type": "application/json" } })
    assert.equal(refused.status, 401)
    assert.equal(models, 1, "a stream that cannot be replayed is not retried")
    assert.equal(clones, 0, "a stream is not cloned to prepare a retry")
    assert.equal(pulls, 1, "the stream is read once, not copied for a retry")
    assert.deepEqual(await refused.json(), {})
    assert.equal(tokens, 2, "skipping the retry does not fetch a token up front")

    // The rejected token was dropped, so the next call mints a new one.
    mode = "again"
    models = 0
    const again = await loaded.fetch(countURL, { method: "POST", body: bytes, headers: { "content-type": "application/json" } })
    assert.equal(again.status, 200)
    assert.equal(tokens, 3)
    assert.equal(models, 1)

    mode = "harden"
    models = 0
    const before = clones
    const rewritten = await loaded.fetch(`${loaded.baseURL}/models/gemini-2.5-flash:generateContent`, {
      method: "POST", body: hardened, headers: { "content-type": "application/json" },
    })
    assert.equal(rewritten.status, 200)
    assert.equal(models, 2)
    assert.equal(tokens, 4)
    assert.equal(clones, before + 1, "reading the conversation to harden it is the only clone")
  } finally {
    Request.prototype.clone = originalClone
    globalThis.fetch = originalFetch
    await fixture.close()
  }
})

test("concurrent 401s share one in-flight token refresh", async () => {
  const fixture = await fakeGcloud()
  const entered = deferred(), release = deferred()
  let calls = 0
  try {
    await fixture.setAdc()
    const request = async () => {
      const call = ++calls
      if (call === 2) { entered.resolve(); await release.promise }
      return { ok: true, json: async () => ({ access_token: `token-${call}`, expires_in: 3600 }) }
    }
    const run = () => assert.fail("OAuth should supply the token")
    const options = { authMode: "adc", cloudsdkConfig: fixture.sdk, account: "refresh@example.com", project: "refresh-project" }
    const first = tokenProvider(options, run, request)
    const second = tokenProvider(options, run, request)
    assert.equal(await first(), "token-1")
    const one = first.refresh()
    await entered.promise
    const two = second.refresh()
    assert.equal(one, two)
    assert.equal(calls, 2)
    release.resolve()
    assert.equal(await one, "token-2")
    assert.equal(await two, "token-2")
    assert.equal(calls, 2)
    assert.equal(await second(), "token-2")
  } finally { release.resolve(); await fixture.close() }
})

test("concurrent model 401s refresh the cached token once", { timeout: 10000 }, async () => {
  const fixture = await fakeGcloud()
  const original = globalThis.fetch
  const probed = deferred(), release = deferred(), refreshEntered = deferred()
  let tokens = 0, models = 0
  const body = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] })
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url === "https://oauth2.googleapis.com/token") {
      const call = ++tokens
      if (call >= 2) { refreshEntered.resolve(); await release.promise }
      return Response.json({ access_token: `token-${call}`, expires_in: 3600 })
    }
    if (url.includes("/v1/projects/")) { probed.resolve(); return Response.json({}, { status: 403 }) }
    const attempt = ++models
    const token = input.headers.get("authorization")
    assert.equal(await input.text(), body)
    if (token === "Bearer token-1") {
      // The second refusal waits until a refresh is in flight, so its own
      // refresh either joins that one or starts another we can count.
      if (attempt === 2) await refreshEntered.promise
      return Response.json({}, { status: 401 })
    }
    assert.equal(token, "Bearer token-2")
    return Response.json({ ok: true })
  }
  try {
    await fixture.setAdc()
    const hooks = await plugin()
    const auth = { project: "concurrent-project", accountId: "concurrent@example.com", authMode: "adc", cloudsdkConfig: fixture.sdk }
    const loaded = await hooks.auth.loader(async () => auth)
    await probed.promise
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(tokens, 1)
    const url = `${loaded.baseURL}/models/gemini-2.5-flash:generateContent`
    const init = { method: "POST", body, headers: { "content-type": "application/json" } }
    const pair = Promise.all([loaded.fetch(url, init), loaded.fetch(url, init)])
    await refreshEntered.promise
    // A second refresh would be another token call, after the credential file is read.
    let stableSince = Date.now(), last = tokens
    const start = Date.now()
    while (Date.now() - start < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (tokens !== last) { last = tokens; stableSince = Date.now() }
      else if (Date.now() - stableSince >= 50) break
    }
    assert.equal(tokens, 2)
    release.resolve()
    const responses = await pair
    assert.deepEqual(responses.map((response) => response.status), [200, 200])
    assert.equal(tokens, 2)
    assert.equal(models, 4)
  } finally { release.resolve(); globalThis.fetch = original; await fixture.close() }
})

test("token cache is per fetch function and does not keep a dropped fetch", async () => {
  const fixture = await fakeGcloud()
  try {
    await fixture.setAdc()
    const run = () => assert.fail("OAuth should supply the token")
    const options = { authMode: "adc", account: "cache@example.com", project: "cache-project", cloudsdkConfig: fixture.sdk }
    let a = 0, b = 0
    const fetchA = async () => ({ ok: true, json: async () => ({ access_token: `a-${++a}`, expires_in: 3600 }) })
    const fetchB = async () => ({ ok: true, json: async () => ({ access_token: `b-${++b}`, expires_in: 3600 }) })
    const first = tokenProvider(options, run, fetchA)
    const again = tokenProvider(options, run, fetchA)
    const otherRun = tokenProvider(options, () => assert.fail("other run"), fetchA)
    const otherFetch = tokenProvider(options, run, fetchB)
    assert.equal(await first(), "a-1")
    assert.equal(await again(), "a-1")
    assert.equal(await otherRun(), "a-2")
    assert.equal(await otherFetch(), "b-1")
    assert.equal(a, 2)
    assert.equal(b, 1)
    assert.equal(await first(), "a-1")

    let orphan = async () => ({ ok: true, json: async () => ({ access_token: "orphan", expires_in: 3600 }) })
    const ref = new WeakRef(orphan)
    // The provider has to be out of this frame: its promise would otherwise
    // keep the fetch alive until the test function itself returns.
    await (async (request) => {
      await tokenProvider({ ...options, account: "orphan@example.com" }, run, request)()
    })(orphan)
    orphan = undefined
    if (typeof global.gc === "function") {
      await new Promise((resolve) => setImmediate(resolve))
      for (let i = 0; i < 8; i++) global.gc()
      assert.equal(ref.deref(), undefined)
    }
  } finally { await fixture.close() }
})

for (const status of [429, 500, 502, 503, 504, "network", 401]) {
  test(`a background probe returning ${status} ${status === 401 ? "blocks" : "does not block"} a later model request`, async () => {
    const fixture = await fakeGcloud()
    const original = globalThis.fetch
    const probed = deferred()
    let models = 0, projectReads = 0
    globalThis.fetch = async (input) => {
      const url = String(input.url ?? input)
      if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "probe-token", expires_in: 3600 })
      if (url.includes("/v1/projects/")) {
        // A 401 is retried once with a fresh token before the verdict is kept.
        if (++projectReads === (status === 401 ? 2 : 1)) probed.resolve()
        if (status === "network") throw new Error("offline")
        return Response.json({}, { status })
      }
      models++
      return new Response("{}")
    }
    try {
      await fixture.setAdc()
      const hooks = await plugin()
      const auth = { project: "transient-project", accountId: "probe@example.com", authMode: "adc", cloudsdkConfig: fixture.sdk }
      const loaded = await hooks.auth.loader(async () => auth)
      await probed.promise
      await new Promise((resolve) => setImmediate(resolve))
      const response = loaded.fetch(`${loaded.baseURL}/models/gemini-2.5-flash:generateContent`)
      if (status === 401) {
        await assert.rejects(response, /endpoint is not usable/)
        assert.equal(models, 0)
      } else {
        assert.equal((await response).status, 200)
        assert.equal(models, 1)
      }
    } finally { globalThis.fetch = original; await fixture.close() }
  })
}

test("a probe refused a stale cached token refreshes it and does not block requests", async () => {
  const fixture = await fakeGcloud()
  const original = globalThis.fetch
  const refreshed = deferred()
  let tokens = 0, reads = 0, models = 0
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input)
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: `token-${++tokens}`, expires_in: 3600 })
    const token = (input instanceof Request ? input.headers : new Headers(init?.headers)).get("authorization")
    if (url.includes("/v1/projects/")) {
      if (url.includes(":countTokens")) return Response.json({ totalTokens: 1 })
      reads++
      // The cached token is refused; only a token minted after the refresh works.
      if (token === "Bearer token-1") return Response.json({}, { status: 401 })
      refreshed.resolve()
      return Response.json({}, { status: 200 })
    }
    models++
    assert.equal(token, "Bearer token-2")
    return new Response("{}")
  }
  try {
    await fixture.setAdc()
    const auth = { project: "stale-project", accountId: "stale@example.com", authMode: "adc", cloudsdkConfig: fixture.sdk }
    // A token an earlier read already cached, as the models hook does before a loader.
    await tokenProvider({ project: auth.project, account: auth.accountId, source: "gcloud", authMode: "adc", cloudsdkConfig: fixture.sdk })()
    assert.equal(tokens, 1)
    const hooks = await plugin()
    const loaded = await hooks.auth.loader(async () => auth)
    let timer
    await Promise.race([
      refreshed.promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("the probe did not retry after the 401")), 2000) }),
    ])
    clearTimeout(timer)
    await new Promise((resolve) => setImmediate(resolve))
    const response = await loaded.fetch(`${loaded.baseURL}/models/gemini-2.5-flash:generateContent`)
    assert.equal(response.status, 200)
    assert.equal(tokens, 2)
    assert.equal(reads, 2)
    assert.equal(models, 1)
  } finally { globalThis.fetch = original; await fixture.close() }
})

test("background endpoint probe does not block requests and shares failures", async () => {
  const original = globalThis.fetch
  const entered = deferred(), release = deferred(), finished = deferred()
  let probes = 0, models = 0
  globalThis.fetch = async (input) => {
    const url = String(input.url ?? input)
    if (url.includes("/v1/projects/")) {
      probes++
      entered.resolve()
      await release.promise
      // The 401 is retried once with a fresh token before the verdict is kept.
      if (probes === 2) finished.resolve()
      return { ok: false, status: 401, json: async () => ({}) }
    }
    models++
    return new Response("{}")
  }
  try {
    const hooks = await plugin()
    const auth = { project: "probe-project", accountId: "probe@example.com", authMode: "gcloud" }
    const fixture = await fakeGcloud()
    try {
      const first = await hooks.auth.loader(async () => auth)
      const second = await hooks.auth.loader(async () => auth)
      await entered.promise
      await first.fetch(`${first.baseURL}/models/gemini-2.5-flash:generateContent`)
      assert.equal(models, 1)
      assert.equal(probes, 1)
      release.resolve()
      await finished.promise
      await new Promise((resolve) => setImmediate(resolve))
      await assert.rejects(second.fetch(`${second.baseURL}/models/gemini-2.5-flash:generateContent`), /endpoint is not usable/)
    } finally { release.resolve(); await fixture.close() }
  } finally { globalThis.fetch = original }
})

test("account settings beat the row, and row settings beat environment defaults", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  const original = globalThis.fetch
  const previousCache = process.env.XDG_CACHE_HOME
  const options = {
    project: "row-project", location: "us-central1", account: "row@example.com", authMode: "gcloud",
    billingAccount: "AAAAAA-BBBBBB-CCCCCC", profile: join(fixture.directory, "row-profile"), cloudsdkConfig: fixture.sdk,
  }
  const auth = {
    project: "account-project", location: "europe-west1", accountId: "account@example.com", account: "legacy@example.com", authMode: "adc",
    billingAccount: "DDDDDD-EEEEEE-FFFFFF", profile: join(fixture.directory, "account-profile"), cloudsdkConfig: join(fixture.directory, "account-sdk"),
  }
  const requests = []
  const probesFinished = deferred()
  let probes = 0
  globalThis.fetch = async (input) => {
    const url = String(input.url ?? input)
    requests.push(url)
    if (url.includes(":countTokens") && ++probes === 3) probesFinished.resolve()
    return { ok: true, status: 200, json: async () => ({}) }
  }
  try {
    process.env.XDG_CACHE_HOME = join(fixture.directory, "cache")
    process.env.GOOGLE_VERTEX_PROJECT = "environment-project"
    process.env.GOOGLE_VERTEX_LOCATION = "asia-east1"
    process.env.VERTEX_GCLOUD_ACCOUNT = "environment@example.com"
    process.env.VERTEX_GCLOUD_AUTH_MODE = "invalid-mode"
    process.env.VERTEX_BILLING_ACCOUNT = "invalid-billing"
    process.env.VERTEX_CHROME_PROFILE = join(fixture.directory, "environment-profile")
    await mkdir(auth.cloudsdkConfig)
    await writeFile(join(auth.cloudsdkConfig, "application_default_credentials.json"), "{}")
    await fixture.set({ tokens: { [auth.cloudsdkConfig]: "account-token" } })
    const hooks = await plugin()
    for (const [record, expected] of [[auth, { ...auth, account: auth.accountId }], [{ ...auth, accountId: undefined }, auth], [{}, options]]) {
      const loaded = await hooks.auth.loader(async () => record, { options })
      assert.ok(loaded.baseURL.includes(`/projects/${expected.project}/locations/${expected.location}/`))
      await loaded.fetch(`${loaded.baseURL}/models/gemini-2.5-flash:generateContent`)
      const calls = await fixture.calls()
      assert.ok(calls.some((args) => expected.authMode === "adc" ? args.includes("application-default") : args.includes(`--account=${expected.account}`)))
      // The cache identifies project, billing account, profile, account and ADC
      // together. A cached failure lets the public usage hook verify that choice
      // without opening a browser or relying on any machine credentials.
      const identity = JSON.stringify([expected.profile, expected.project, expected.billingAccount, expected.account, expected.cloudsdkConfig])
      const digest = createHash("sha256").update(identity).digest("hex").slice(0, 24)
      const file = join(process.env.XDG_CACHE_HOME, "magpie", "gcp-ai", `credits-${digest}.json`)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, JSON.stringify({ failedAt: new Date().toISOString(), error: `cached settings for ${expected.account}` }))
      const usage = await hooks.auth.usage(async () => ({ ...record, accountId: expected.account }), { options })
      assert.equal(usage.error, `cached settings for ${expected.account}`)
    }
    await probesFinished.promise
    assert.ok(requests.some((url) => url.includes("/projects/account-project/locations/europe-west1")))
    assert.ok(requests.some((url) => url.includes("/projects/row-project/locations/us-central1")))
  } finally {
    globalThis.fetch = original
    if (previousCache === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = previousCache
    await fixture.close()
  }
})

test("the usage hook takes the billing, currency and profile maps from the provider's or the plugin's options", async () => {
  // No account: nothing asks gcloud for a token before the options are read.
  const auth = { type: "success" }
  for (const [name, bad, wanted] of [
    ["billingAccounts", { "example-project": "nope" }, /billingAccounts: /],
    ["billingCurrencies", { "AAAAAA-BBBBBB-CCCCCC": "EUR" }, /billingCurrencies: "EUR" is not a currency/],
    ["profileDirectories", { "reader@example.com": "../elsewhere" }, /profileDirectories: Invalid Chrome profile directory/],
  ]) {
    const fromRow = await (await plugin()).auth.usage(async () => auth, { options: { billingAccount: "AAAAAA-BBBBBB-CCCCCC", [name]: bad } })
    assert.match(fromRow.error, wanted)
    assert.equal(fromRow.signIn, "kept")
    const fromPlugin = await (await plugin({}, { [name]: bad })).auth.usage(async () => auth, { options: { billingAccount: "AAAAAA-BBBBBB-CCCCCC" } })
    assert.match(fromPlugin.error, wanted)
  }
  const pinned = await (await plugin()).auth.usage(async () => auth, { options: { billingAccount: "AAAAAA-BBBBBB-CCCCCC", profileDirectory: "-flag" } })
  assert.match(pinned.error, /Invalid Chrome profile directory/)
  const pinnedByPlugin = await (await plugin({}, { profileDirectory: "a/b" })).auth.usage(async () => auth, { options: { billingAccount: "AAAAAA-BBBBBB-CCCCCC" } })
  assert.match(pinnedByPlugin.error, /Invalid Chrome profile directory/)
})

test("usage accepts plugin-level aliases while provider options take precedence", async () => {
  const hooks = await plugin({}, { consoleAccountAliases: "invalid-plugin-aliases" })
  const auth = { accountId: "old@example.com" }
  const provider = { options: { billingAccount: "AAAAAA-BBBBBB-CCCCCC" } }
  const usage = await hooks.auth.usage(async () => auth, provider)
  assert.match(usage.error, /consoleAccountAliases must be an object/)
  const override = await hooks.auth.usage(async () => auth, {
    options: { ...provider.options, consoleAccountAliases: { "old@example.com": "invalid-email" } },
  })
  assert.match(override.error, /intended Google account email/)
})
