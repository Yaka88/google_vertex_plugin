import "./network.mjs"
import { restoreFetchAfterEach } from "./restore-fetch.mjs"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, X509Certificate } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:https"
import { createServer as httpServer } from "node:http"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "./serial.mjs"
import { chromeExecutable, openSignInWindow } from "../lib/browser.mjs"
import { openBrowser } from "../lib/browser-runtime.mjs"
import plugin from "../index.mjs"
import { fetchCredits } from "../lib/credits.mjs"

restoreFetchAfterEach()

const browser = process.env.BROWSER_TEST && process.env.BROWSER_TEST !== "1" ? process.env.BROWSER_TEST : await chromeExecutable().catch(() => undefined)
const subjects = { a: "111111111111111111111", b: "222222222222222222222" }

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "gcp-cdp-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const name of ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "GCP_AI_BROWSER_CDP", "VERTEX_CHROME_PATH", "VERTEX_GCLOUD_ACCOUNT"]) {
    const previous = process.env[name]
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous })
  }
  delete process.env.VERTEX_GCLOUD_ACCOUNT
  process.env.XDG_CONFIG_HOME = process.env.XDG_CACHE_HOME = root
  process.env.VERTEX_CHROME_PATH = join(root, "no-local-browser")
  const keyfile = join(root, "key.pem"), certfile = join(root, "cert.pem")
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=console.cloud.google.com", "-keyout", keyfile, "-out", certfile], { stdio: "ignore" })
  const cert = await readFile(certfile)
  const pin = createHash("sha256").update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64")
  const expired = new Set()
  let probeSubject, status = 200
  const site = createServer({ key: await readFile(keyfile), cert }, (req, res) => {
    const login = req.url === "/?hl=en" ? "a" : req.url.match(/^\/login\/([ab])$/)?.[1]
    if (login) res.setHeader("Set-Cookie", `__Secure-1PSID=example-${login}; Domain=.google.com; Secure; HttpOnly; Path=/`)
    const user = login || req.headers.cookie?.match(/__Secure-1PSID=example-([ab])/)?.[1]
    if (!user || expired.has(user)) return res.writeHead(401).end("Sign in with your Google Account")
    const id = (req.url.startsWith("/?") && probeSubject) || subjects[user]
    const identity = { oPEP7c: `${user}@example.com`, W3Yyqf: id, S06Grb: id, qDCSke: id }
    res.writeHead(status, { "Content-Type": "text/html" }).end(`<!doctype html><script type="application/json">${JSON.stringify(identity)}</script><h1>Google Cloud Console</h1>
      <table><thead><tr><th>Credit name</th><th>Status</th><th>Remaining value</th><th>Original value</th><th>Credit ID</th></tr></thead>
      <tbody><tr><td>Benefit</td><td>Available</td><td>$${user === "a" ? 12 : 18}.00</td><td>$20.00</td><td>one</td></tr></tbody></table>`)
  })
  site.listen(0, "127.0.0.1")
  await once(site, "listening")
  t.after(() => site.close())
  let runtime, port
  // Keep one CDP address while each new Chromium picks its own listening port.
  const forward = net.createServer(socket => {
    const upstream = net.connect(port, "127.0.0.1")
    socket.on("error", () => upstream.destroy()).pipe(upstream).on("error", () => socket.destroy()).pipe(socket)
  })
  forward.listen(0, "127.0.0.1")
  await once(forward, "listening")
  t.after(() => forward.close())
  const endpoint = process.env.GCP_AI_BROWSER_CDP = `http://127.0.0.1:${forward.address().port}`
  const profile = join(root, "external")
  async function restart() {
    await runtime?.close()
    runtime = await openBrowser({ browser, profile, headless: true, args: [
      "--no-proxy-server", "--disable-background-networking", `--ignore-certificate-errors-spki-list=${pin}`,
      `--host-resolver-rules=MAP console.cloud.google.com 127.0.0.1:${site.address().port}, MAP * ~NOTFOUND`,
    ] })
    port = Number((await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0])
  }
  t.after(() => runtime?.close())
  await restart()
  async function login(user) {
    const flow = await openSignInWindow({ cdpURL: endpoint, profile: join(root, "local"), url: `https://console.cloud.google.com/login/${user}` })
    try {
      await flow.ended
      return await flow.save({ account: `${user}@example.com`, subject: subjects[user] })
    } finally { await flow.close() }
  }
  return {
    login, restart, root,
    async closeLogin() {
      const { browserContextIds } = await runtime.send("Target.getBrowserContexts")
      const { targetInfos } = await runtime.send("Target.getTargets")
      const tab = targetInfos.find(t => t.type === "page" && browserContextIds.includes(t.browserContextId))
      await runtime.send("Target.closeTarget", { targetId: tab.targetId })
    },
    contexts: async () => (await runtime.send("Target.getBrowserContexts")).browserContextIds,
    defaults: () => runtime.cookies(),
    probeSubject: value => { probeSubject = value },
    status: value => { status = value },
    expire: (user) => expired.add(user),
    readStored: async (id) => JSON.parse(await readFile(join(root, "gcp-ai", "console", `${id}.json`), "utf8")),
  }
}

test("external Console logins keep two accounts separate and leave the default profile untouched", { skip: !browser }, async t => {
  const remote = await fixture(t)
  const before = await remote.defaults()
  const a = await remote.login("a")
  const b = await remote.login("b")
  assert.notEqual(a, b)
  if (process.platform !== "win32") assert.equal((await stat(join(remote.root, "gcp-ai", "console", `${a}.json`))).mode & 0o777, 0o600)
  assert.equal((await remote.contexts()).length, 2)
  assert.deepEqual(await remote.defaults(), before)
})

function credits(cdpSession, user) {
  return fetchCredits({ cdpSession, account: `${user}@example.com`, googleSubject: subjects[user], billingAccount: "AAAAAA-BBBBBB-CCCCCC", force: true, scrapeTimeout: 1500 })
}

test("credits recover each account after Chromium restarts and reuse the verified new contexts", { skip: !browser }, async t => {
  const remote = await fixture(t)
  const a = await remote.login("a"), b = await remote.login("b")
  assert.equal((await credits(b, "b")).remaining, 18)
  await remote.restart()
  assert.deepEqual(await remote.contexts(), [])
  const before = await remote.defaults()
  assert.equal((await credits(a, "a")).remaining, 12)
  assert.equal((await credits(b, "b")).remaining, 18)
  const recovered = await remote.contexts()
  assert.equal(recovered.length, 2)
  assert.equal((await credits(a, "a")).remaining, 12)
  assert.deepEqual(new Set(await remote.contexts()), new Set(recovered))
  assert.deepEqual(await remote.defaults(), before)
})

test("changing the endpoint cannot transfer a session to another browser", { skip: !browser }, async t => {
  const remote = await fixture(t)
  const b = await remote.login("b")
  const before = await remote.readStored(b)
  await remote.restart()
  process.env.GCP_AI_BROWSER_CDP = "http://127.0.0.1:1"
  await assert.rejects(credits(b, "b"), /GCP_AI_BROWSER_CDP has changed/)
  assert.deepEqual(await remote.readStored(b), before)
  assert.deepEqual(await remote.contexts(), [])
})

test("a CDP account never falls back to the local browser when its endpoint is unset", { skip: !browser }, async t => {
  const remote = await fixture(t)
  const b = await remote.login("b")
  delete process.env.GCP_AI_BROWSER_CDP
  await assert.rejects(credits(b, "b"), /GCP_AI_BROWSER_CDP/)
})

test("a foreign Console subject on recovery is refused before the credits page can mask it", { skip: !browser }, async t => {
  const remote = await fixture(t)
  const a = await remote.login("a")
  const before = await remote.readStored(a)
  await remote.restart()
  remote.probeSubject(subjects.b)
  await assert.rejects(credits(a, "a"), /subject/i)
  assert.deepEqual(await remote.contexts(), [])
  assert.deepEqual(await remote.readStored(a), before)
  remote.probeSubject(undefined)
  remote.status(403)
  await assert.rejects(credits(a, "a"), /Console/)
  assert.deepEqual(await remote.contexts(), [])
  assert.deepEqual(await remote.readStored(a), before)
  remote.status(200)
  assert.equal((await credits(a, "a")).remaining, 12)
})

test("a session from a different account cannot be used to restore a context", { skip: !browser }, async t => {
  const remote = await fixture(t)
  const a = await remote.login("a")
  await remote.restart()
  await assert.rejects(credits(a, "b"), /subject/i)
  assert.deepEqual(await remote.contexts(), [])
})

test("invalid external sign-in settings are rejected before starting any local login", async t => {
  const old = process.env.GCP_AI_BROWSER_CDP
  t.after(() => { if (old === undefined) delete process.env.GCP_AI_BROWSER_CDP; else process.env.GCP_AI_BROWSER_CDP = old })
  process.env.GCP_AI_BROWSER_CDP = "https://private@example.invalid/"
  const hooks = await plugin()
  await hooks.config({ provider: { "gcp-ai": { options: { authMode: "invalid" } } } })
  const result = await (await hooks.auth.methods[0].authorize()).callback()
  assert.equal(result.type, "failed")
  assert.match(result.error, /GCP_AI_BROWSER_CDP/)
  assert.doesNotMatch(result.error, /private/)
})

test("the login callback binds an imported ADC to its own external Console session, which survives a restart", { skip: !browser }, async t => {
  const remote = await fixture(t)
  const adc = join(remote.root, "application_default_credentials.json")
  const original = JSON.stringify({ type: "authorized_user", client_id: "example", client_secret: "test-only", refresh_token: "not-a-credential" })
  await writeFile(adc, original)
  const oauth = httpServer((req, res) => {
    if (req.url === "/token") return res.end(JSON.stringify({ access_token: "loopback-token", expires_in: 3600 }))
    if (req.url === "/v1/userinfo" && req.headers.authorization === "Bearer loopback-token") return res.end(JSON.stringify({ email: "a@example.com", sub: subjects.a }))
    res.writeHead(401).end()
  })
  oauth.listen(0, "127.0.0.1")
  await once(oauth, "listening")
  t.after(() => oauth.close())
  const request = globalThis.fetch
  globalThis.fetch = (url, init) => {
    const target = new URL(url)
    if (["oauth2.googleapis.com", "openidconnect.googleapis.com"].includes(target.hostname)) return request(`http://127.0.0.1:${oauth.address().port}${target.pathname}`, init)
    return request(url, init)
  }
  const hooks = await plugin({ magpie: { cardActions: true } })
  await hooks.config({ provider: { "gcp-ai": { options: { authMode: "adc", cloudsdkConfig: remote.root, project: "sample-project", billingAccount: "AAAAAA-BBBBBB-CCCCCC" } } } })
  const result = await (await hooks.auth.methods[0].authorize()).callback()
  assert.equal(result.type, "success", result.error)
  assert.equal(result.creditsSession, "ready")
  assert.equal(result.googleSubject, subjects.a)
  assert.equal(result.authMode, "adc")
  assert.doesNotMatch(JSON.stringify(result), /example-a|loopback-token|not-a-credential|__Secure-|127\.0\.0\.1/)
  assert.equal(await readFile(adc, "utf8"), original)
  await remote.restart()
  const saved = await remote.readStored(result.cdpSession)
  const other = { ...result, googleSubject: subjects.b }
  const rejected = await hooks.auth.usage(async () => other)
  assert.match(rejected.error, /credentials no longer identify/)
  assert.deepEqual(await remote.contexts(), [])
  assert.deepEqual(await remote.readStored(result.cdpSession), saved)
  const usage = await hooks.auth.usage(async () => result)
  assert.equal(usage.error, undefined)
  assert.equal(usage.user, "a@example.com")
  assert.equal((await remote.contexts()).length, 1)
  await remote.restart()
  remote.expire("a")
  const expired = await hooks.auth.usage(async () => result, undefined, { forceCredits: true })
  assert.equal(expired.signIn, "kept")
  assert.match(expired.error, /sign in/i)
  assert.equal(expired.actions[0].id, "retry-credits")
  assert.deepEqual(await remote.contexts(), [])
})


test("closing the consent tab cancels the external sign-in and discards the isolated context", { skip: !browser }, async t => {
  const remote = await fixture(t)
  const flow = await openSignInWindow({ cdpURL: process.env.GCP_AI_BROWSER_CDP, url: "https://console.cloud.google.com/login/a" })
  try {
    await flow.ended
    await remote.closeLogin()
    await assert.rejects(flow.save({ account: "a@example.com", subject: subjects.a }), /closed/)
  } finally { await flow.close() }
  assert.deepEqual(await remote.contexts(), [])
})
