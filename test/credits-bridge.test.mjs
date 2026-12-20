import "./network.mjs"
import { restoreFetchAfterEach } from "./restore-fetch.mjs"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "./serial.mjs"
import { fetchCredits } from "../lib/credits.mjs"

restoreFetchAfterEach()

const BILLING = "AAAAAA-BBBBBB-CCCCCC"
const tables = [{
  headers: ["Credit name", "Status", "Remaining value", "Original value", "Credit ID", "End date"],
  rows: [["Trial", "Available", "$12.00", "$20.00", "fixture-credit", "January 2, 2099"]],
}]
const good = { ok: true, billingAccount: BILLING, consoleAccount: "person@example.com", tables }

// A stand-in bridge: it logs each request, then answers as the test says.
const script = `
const { appendFileSync, readFileSync } = require("node:fs")
const { join } = require("node:path")
appendFileSync(join(__dirname, "requests.log"), readFileSync(0, "utf8") + "\\n")
const answer = JSON.parse(readFileSync(join(__dirname, "answer.json"), "utf8"))
if (answer.hang) setInterval(() => {}, 1000)
else {
  process.stdout.write(answer.stdout)
  process.exitCode = answer.exit
}
`

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "vertex credits bridge "))
  const env = {
    XDG_CACHE_HOME: root, VERTEX_CHROME_PATH: join(root, "missing-chrome"),
    GCP_AI_CREDITS_BRIDGE_CMD: undefined, VERTEX_GCLOUD_ACCOUNT: undefined, VERTEX_BILLING_ACCOUNT: undefined,
    VERTEX_CHROME_PROFILE_DIRECTORY: undefined, VERTEX_CREDITS_CACHE_TTL: undefined,
    VERTEX_CREDITS_FAILURE_TTL: undefined, VERTEX_CREDITS_TRANSIENT_TTL: undefined,
  }
  const saved = Object.keys(env).map((key) => [key, process.env[key]])
  const setEnv = (key, value) => {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  for (const [key, value] of Object.entries(env)) setEnv(key, value)
  t.after(async () => {
    for (const [key, value] of saved) setEnv(key, value)
    await rm(root, { recursive: true, force: true })
  })
  const bridge = join(root, "bridge.cjs")
  await writeFile(bridge, script)
  process.env.GCP_AI_CREDITS_BRIDGE_CMD = JSON.stringify([process.execPath, bridge])
  const answer = (reply, extra) => writeFile(join(root, "answer.json"), JSON.stringify({ stdout: typeof reply === "string" ? reply : JSON.stringify(reply), exit: 0, ...extra }))
  await answer(good)
  return {
    root, answer,
    requests: async () => (await readFile(join(root, "requests.log"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    read: (extra) => fetchCredits({ profile: join(root, "profile"), project: "example-project", billingAccount: BILLING, account: "person@example.com", ...extra }),
  }
}

test("the bridge is left alone when GCP_AI_CREDITS_BRIDGE_CMD is unset or blank", async (t) => {
  const f = await fixture(t)
  for (const value of [undefined, "  "]) {
    if (value === undefined) delete process.env.GCP_AI_CREDITS_BRIDGE_CMD
    else process.env.GCP_AI_CREDITS_BRIDGE_CMD = value
    // The local Chrome read is taken, and there is no Chrome to start.
    await assert.rejects(f.read({ force: true }), (error) => !/bridge/i.test(error.message))
  }
  assert.deepEqual(await f.requests(), [])
})

test("a bridge's tables are read as the Console's own", async (t) => {
  const f = await fixture(t)
  const credits = await f.read()
  assert.equal(credits.remaining, 12)
  assert.equal(credits.original, 20)
  assert.equal(credits.runsOut, 12)
  assert.equal(credits.runsOutAt, "2099-01-02T00:00:00.000Z")
  assert.equal(credits.billingAccount, BILLING)
  assert.equal(credits.source, `https://console.cloud.google.com/billing/${BILLING}/credits/all?hl=en`)
  assert.deepEqual(await f.requests(), [{ account: "person@example.com", consoleAccount: "person@example.com", project: "example-project", billingAccount: BILLING, currency: "USD" }])
})

test("a bridge names the billing account when none is configured, and its currency applies", async (t) => {
  const f = await fixture(t)
  const yen = [{ ...tables[0], rows: [["Trial", "Available", "¥1200", "¥2000", "fixture-credit", ""]] }]
  await f.answer({ ...good, tables: yen })
  const credits = await f.read({ billingAccount: undefined, billingCurrencies: { [BILLING]: "JPY" } })
  assert.equal(credits.billingAccount, BILLING)
  assert.equal(credits.currency, "JPY")
  assert.equal(credits.remaining, 1200)
  assert.equal((await f.requests())[0].billingAccount, undefined)
})

test("bridge failures and malformed replies are reported, never a balance", async (t) => {
  const f = await fixture(t)
  const cases = [
    [{ ok: false, error: "browser is not running" }, /Credits bridge error: browser is not running/],
    [{ ok: false, error: "no such tab" }, /Credits bridge error: no such tab/, 2],
    ["", /exited with code 3/, 3],
    ["log line\n" + JSON.stringify(good), /did not print a JSON object/],
    [{ tables }, /did not print a JSON object/],
    [{ ...good, billingAccount: undefined }, /did not say which billing account/],
    [{ ...good, billingAccount: "DDDDDD-EEEEEE-FFFFFF" }, /read billing account DDDDDD-EEEEEE-FFFFFF, not/],
    [{ ...good, consoleAccount: "other@example.com" }, /did not confirm/],
    [{ ...good, tables: [{ headers: tables[0].headers }] }, /malformed tables/],
    [{ ...good, tables: [] }, /table was not found or is empty/],
  ]
  for (const [reply, message, exit = 0] of cases) {
    await f.answer(reply, { exit })
    await assert.rejects(f.read({ force: true }), message)
  }
})

test("a bridge sign-in failure is remembered until retried", async (t) => {
  const f = await fixture(t)
  await f.answer({ ok: false, code: "CONSOLE_SIGN_IN_REQUIRED", error: "2-step verification is needed" })
  await assert.rejects(f.read(), { code: "CONSOLE_SIGN_IN_REQUIRED" })
  await f.answer(good)
  await assert.rejects(f.read(), { code: "CONSOLE_SIGN_IN_REQUIRED" })
  assert.equal((await f.requests()).length, 1)
  assert.equal((await f.read({ force: true })).remaining, 12)
})

test("a bridge that hangs is stopped and retried as a transient failure", async (t) => {
  const f = await fixture(t)
  await f.answer(good, { hang: true })
  await assert.rejects(f.read({ bridgeTimeout: 1500 }), /timed out after 1500ms/)
  await f.answer(good)
  // Remembered for the transient delay, not run again at once.
  await assert.rejects(f.read(), /timed out after 1500ms/)
  assert.equal((await f.read({ transientTtl: 0 })).remaining, 12)
})

test("a command that can't be parsed or started says so", async (t) => {
  const f = await fixture(t)
  process.env.GCP_AI_CREDITS_BRIDGE_CMD = "[not json"
  await assert.rejects(f.read(), /must be an executable path or a JSON array/)
  process.env.GCP_AI_CREDITS_BRIDGE_CMD = join(f.root, "missing bridge")
  await assert.rejects(f.read(), /failed \(ENOENT\)/)
})
