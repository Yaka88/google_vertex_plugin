import { guardedFetch } from "./network.mjs"
import { restoreFetchAfterEach } from "./restore-fetch.mjs"
import assert from "node:assert/strict"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import test from "./serial.mjs"
import { adcDirectoryFor, knownAccounts, startLogin } from "../lib/credentials.mjs"
import { fakeGcloud } from "./gcloud.mjs"
import plugin from "../index.mjs"

restoreFetchAfterEach()

async function fixture(t) {
  const gcloud = await fakeGcloud()
  const root = join(gcloud.directory, ".config", "gcp-ai")
  const identities = new Map()
  const logins = []
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://openidconnect.googleapis.com/v1/userinfo")
    const identity = identities.get(init.headers.authorization.replace(/^Bearer /, ""))
    return { ok: Boolean(identity), json: async () => identity }
  }
  t.after(async () => {
    try {
      await Promise.all(logins.map((login) => login.close()))
    } finally {
      globalThis.fetch = guardedFetch
      await gcloud.close()
    }
  })
  const seed = async (email, token) => {
    const directory = adcDirectoryFor(email, root)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, "application_default_credentials.json"), "{}")
    await writeFile(join(directory, ".fixture-account"), token)
    return directory
  }
  const start = async (options = {}) => {
    const login = await startLogin({ adcRoot: root, project: "example-project", ...options }, async () => ({
      ended: new Promise(() => {}), close: async () => {},
    }))
    logins.push(login)
    return login
  }
  const signIn = async (token, options = {}) => {
    await gcloud.set({ approved: token })
    return (await start(options)).result
  }
  const directories = async () => (await readdir(root)).filter((name) => name.startsWith("adc-")).sort()
  return { gcloud, root, identities, seed, start, signIn, directories }
}

// CryptoSarom on X: removing a GCP AI account in magpie tells the plugin
// nothing, so its ADC stays here, and signing in with that Google account
// again was refused as "already signed in". A sign-in of a subject that has
// an ADC here renews that ADC; magpie keeps one account per subject
// (auth.same), so an account still there is renewed, not added twice.
test("a Google account whose ADC is here signs in again into that ADC", async (t) => {
  const f = await fixture(t)
  f.identities.set("first", { email: "me@example.com", sub: "stable-subject" })
  const first = await f.signIn("first")
  assert.equal(first.project, "example-project")
  f.identities.set("again", { email: "me@example.com", sub: "stable-subject" })
  const again = await f.signIn("again")
  assert.equal(again.warning, undefined)
  assert.equal(again.project, "example-project")
  assert.equal(again.creditsSession, "ready")
  assert.equal(again.subject, "stable-subject")
  assert.equal(again.accountId, first.accountId)
  assert.equal(again.cloudsdkConfig, first.cloudsdkConfig)
  // The new consent's ADC replaced the old one in place; no staging
  // directory or second ADC is left.
  assert.equal(JSON.parse(await readFile(join(first.cloudsdkConfig, "application_default_credentials.json"), "utf8")).approved, "again")
  assert.deepEqual(await f.directories(), ["adc-me-example-com"])
  assert.deepEqual((await readdir(f.root)).filter((name) => name.includes("pending")), [])
})

test("magpie keeps one account per Google subject", async () => {
  const hooks = await plugin({})
  const record = (googleSubject, accountId = "me@example.com") => ({ type: "oauth", accountId, ...(googleSubject ? { googleSubject } : {}) })
  assert.equal(hooks.auth.same(record("stable-subject"), record("stable-subject", "old@example.com")), true)
  assert.equal(hooks.auth.same(record("stable-subject"), record("another-subject")), false)
  // A record saved before the subject was kept is left to magpie's own match.
  assert.equal(hooks.auth.same(record("stable-subject"), record()), undefined)
  assert.equal(hooks.auth.same(undefined, record("stable-subject")), undefined)
})

for (const existingEmail of ["old@example.com", "new@example.com"]) {
  test(`same subject renews the old ADC for a renamed login when it returns ${existingEmail}`, async (t) => {
    const f = await fixture(t)
    const oldDirectory = await f.seed("old@example.com", "old-token")
    f.identities.set("old-token", { email: existingEmail, sub: "stable-subject" })
    f.identities.set("new-token", { email: "new@example.com", sub: "stable-subject" })
    const result = await f.signIn("new-token", { account: "new@example.com" })
    assert.equal(result.project, "example-project")
    assert.equal(result.subject, "stable-subject")
    assert.equal(result.cloudsdkConfig, oldDirectory)
    assert.equal(JSON.parse(await readFile(join(oldDirectory, "application_default_credentials.json"), "utf8")).approved, "new-token")
    assert.deepEqual(await f.directories(), ["adc-old-example-com"])
  })
}

test("same email with distinct subjects creates separate ADCs", async (t) => {
  const f = await fixture(t)
  const accounts = []
  for (const subject of ["Subject", "subject", "third-subject"]) {
    f.identities.set(subject, { email: "same@example.com", sub: subject })
    const result = await f.signIn(subject)
    assert.equal(result.project, "example-project")
    assert.equal(result.subject, subject)
    accounts.push(result)
  }
  // `sub` identifies the Google Account, compared exactly: three subjects are
  // three accounts even though they share one email label. The host account
  // key must be distinct too, or a later callback could overwrite the first.
  assert.equal(new Set(accounts.map((a) => a.cloudsdkConfig)).size, 3)
  assert.equal(new Set(accounts.map((a) => a.accountId)).size, 3)
  assert.equal(accounts[0].accountId, "same@example.com")
  assert.match(accounts[1].accountId, /^same@example\.com#[a-f0-9]{12}$/)
  assert.match(accounts[2].accountId, /^same@example\.com#[a-f0-9]{12}$/)
  for (const account of accounts) {
    assert.ok(await readFile(join(account.cloudsdkConfig, "application_default_credentials.json")))
  }
})

test("missing email or subject on a new login cannot register an incomplete account", async (t) => {
  const f = await fixture(t)
  for (const [token, identity] of Object.entries({
    "missing-sub": { email: "new@example.com" },
    "missing-email": { sub: "stable-subject" },
    "invalid-email": { sub: "stable-subject", email: "not-an-email" },
    "empty-userinfo": {},
  })) {
    f.identities.set(token, identity)
    const result = await f.signIn(token, { account: "new@example.com" })
    assert.match(result.warning, /email and subject could not be confirmed/)
    assert.deepEqual(await f.directories(), [])
  }
})

// An ADC left by an account removed long ago may no longer be readable (its
// token revoked). It can't be told apart, so it decides nothing: it is kept,
// and the new account gets a directory of its own.
for (const unavailable of [true, false]) {
  test(`an existing ADC with ${unavailable ? "unavailable identity" : "missing subject"} is kept and doesn't stop a sign-in`, async (t) => {
    const f = await fixture(t)
    const oldDirectory = await f.seed("old@example.com", "old-token")
    if (!unavailable) f.identities.set("old-token", { email: "old@example.com" })
    f.identities.set("new-token", { email: "new@example.com", sub: "new-subject" })
    const result = await f.signIn("new-token")
    assert.equal(result.warning, undefined)
    assert.equal(result.project, "example-project")
    assert.equal(result.cloudsdkConfig, adcDirectoryFor("new@example.com", f.root))
    assert.equal(await readFile(join(oldDirectory, "application_default_credentials.json"), "utf8"), "{}")
    assert.deepEqual(await f.directories(), ["adc-new-example-com", "adc-old-example-com"])
  })
}

test("an email beginning with pending- remains discoverable while 0.1.1 adc-pending-* temp dirs are ignored", async (t) => {
  const f = await fixture(t)
  const legacyPending = join(f.root, "adc-pending-Ab12Cd")
  await mkdir(legacyPending, { recursive: true })
  await writeFile(join(legacyPending, "application_default_credentials.json"), "{}")
  const oldDirectory = await f.seed("pending-user@example.com", "old-token")
  f.identities.set("old-token", { email: "pending-user@example.com", sub: "stable-subject" })
  assert.deepEqual([...await knownAccounts({ adcRoot: f.root })], ["pending-user-example-com"])
  f.identities.set("new-token", { email: "renamed@example.com", sub: "stable-subject" })
  const result = await f.signIn("new-token", { account: "renamed@example.com" })
  assert.equal(result.cloudsdkConfig, oldDirectory)
  assert.equal(JSON.parse(await readFile(join(oldDirectory, "application_default_credentials.json"), "utf8")).approved, "new-token")
  assert.equal(await readFile(join(legacyPending, "application_default_credentials.json"), "utf8"), "{}")
  assert.deepEqual(await f.directories(), ["adc-pending-Ab12Cd", "adc-pending-user-example-com"])
})

test("an empty email-named directory is a storage collision, not a duplicate identity", async (t) => {
  const f = await fixture(t)
  const oldDirectory = adcDirectoryFor("same@example.com", f.root)
  await mkdir(oldDirectory, { recursive: true })
  await writeFile(join(oldDirectory, "keep"), "not-an-account")
  f.identities.set("new-token", { email: "same@example.com", sub: "new-subject" })
  const result = await f.signIn("new-token")
  assert.equal(result.project, "example-project")
  assert.notEqual(result.cloudsdkConfig, oldDirectory)
  assert.equal(await readFile(join(oldDirectory, "keep"), "utf8"), "not-an-account")
})

test("concurrent sign-ins register a subject only once", { timeout: 30000 }, async (t) => {
  const f = await fixture(t)
  f.identities.set("new-token", { email: "new@example.com", sub: "same-subject" })
  await f.gcloud.set({ approved: "new-token" })
  const logins = await Promise.all([f.start(), f.start()])
  const results = await Promise.all(logins.map((login) => login.result))
  // One files the ADC, the other renews it: one directory, one account key.
  assert.deepEqual(results.map((result) => result.project), ["example-project", "example-project"])
  assert.deepEqual(new Set(results.map((result) => result.cloudsdkConfig)).size, 1)
  assert.deepEqual(new Set(results.map((result) => result.accountId)).size, 1)
  assert.deepEqual(await f.directories(), ["adc-new-example-com"])
})
