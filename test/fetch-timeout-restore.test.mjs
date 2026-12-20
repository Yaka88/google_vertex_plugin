import "./network.mjs"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "./serial.mjs"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { guardedFetch } from "./network.mjs"
import { restoreFetchAfterEach } from "./restore-fetch.mjs"

restoreFetchAfterEach()

const execFileAsync = promisify(execFile)

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => "\n".repeat(block.split("\n").length - 1))
    .replace(/^\s*\/\/.*$/gm, "")
}

test("every gcp-ai test file that assigns globalThis.fetch calls restoreFetchAfterEach() at top level", async () => {
  const testDir = fileURLToPath(new URL(".", import.meta.url))
  const files = (await readdir(testDir)).filter((name) => name.endsWith(".test.mjs")).sort()
  const mutating = []
  for (const name of files) {
    const source = stripComments(await readFile(join(testDir, name), "utf8"))
    const assignsFetch = /\b(?:globalThis|global)\.fetch\s*=[^=]/.test(source)
      || /\b(?:Object\.defineProperty|Reflect\.set)\s*\(\s*(?:globalThis|global)\s*,\s*["']fetch["']/.test(source)
    const importsRestore = /^\s*import\s+\{[^}]*\brestoreFetchAfterEach\b[^}]*\}\s+from\s+["']\.\/restore-fetch\.mjs["']/m.test(source)
    if (!assignsFetch && !importsRestore) continue
    if (assignsFetch && name !== "fetch-timeout-restore.test.mjs") mutating.push(name)
    assert.ok(importsRestore, `${name} must import restoreFetchAfterEach from "./restore-fetch.mjs"`)
    const lines = source.split(/\r?\n/)
    let lastImportLine = -1
    let firstBodyLine = lines.length
    const callLines = []
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (/^import\s/.test(line)) lastImportLine = i
      if (firstBodyLine === lines.length && /^(?:test|describe|for|async\s+function|function)\b/.test(line)) {
        firstBodyLine = i
      }
      if (/^restoreFetchAfterEach\(\)\s*;?\s*(?:\/\/.*)?$/.test(line)) callLines.push(i)
    }
    assert.equal(callLines.length, 1, `${name} must call restoreFetchAfterEach() once at top level`)
    assert.ok(callLines[0] > lastImportLine, `${name} must call restoreFetchAfterEach() after its last import`)
    assert.ok(callLines[0] < firstBodyLine, `${name} must call restoreFetchAfterEach() before any test or helper block`)
  }
  for (const expected of ["accounts.test.mjs", "history.test.mjs", "identity.test.mjs", "plugin.test.mjs"]) {
    assert.ok(mutating.includes(expected), `expected ${expected} to assign globalThis.fetch`)
  }
})

test("guardedFetch stays installed and permits loopback HTTP requests", async () => {
  assert.equal(globalThis.fetch, guardedFetch)
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    const { port } = server.address()
    const response = await globalThis.fetch(`http://127.0.0.1:${port}/`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("a timed-out userinfo fetch stub is restored before later tests and files run (#2064)", { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vertex-fetch-timeout-"))
  const home = join(dir, "home")
  await mkdir(home, { recursive: true })
  const networkUrl = new URL("./network.mjs", import.meta.url).href
  const restoreUrl = new URL("./restore-fetch.mjs", import.meta.url).href
  const firstFile = join(dir, "01-gcp-timeout.test.mjs")
  const secondFile = join(dir, "02-later-pkg.test.mjs")
  try {
    await writeFile(firstFile, [
      `import ${JSON.stringify(networkUrl)}`,
      `import assert from "node:assert/strict"`,
      `import test from "node:test"`,
      `import { guardedFetch } from ${JSON.stringify(networkUrl)}`,
      `import { restoreFetchAfterEach } from ${JSON.stringify(restoreUrl)}`,
      ``,
      `restoreFetchAfterEach()`,
      ``,
      `test("ADC userinfo stub times out before finally", { timeout: 40 }, async () => {`,
      `  const hold = setTimeout(() => {}, 10_000)`,
      `  globalThis.__releaseTimeoutHold = () => clearTimeout(hold)`,
      `  const originalFetch = globalThis.fetch`,
      `  globalThis.fetch = async (url) => {`,
      `    assert.equal(url, "https://openidconnect.googleapis.com/v1/userinfo")`,
      `    return { ok: true, json: async () => ({ email: "user@example.com", sub: "google-user-1" }) }`,
      `  }`,
      `  try {`,
      `    await new Promise(() => {})`,
      `  } finally {`,
      `    clearTimeout(hold)`,
      `    globalThis.fetch = originalFetch`,
      `  }`,
      `})`,
      ``,
      `test("later test in the same file sees guardedFetch", () => {`,
      `  assert.equal(globalThis.fetch, guardedFetch)`,
      `  console.log("SAME_FILE_RESTORED_OK")`,
      `})`,
      ``,
    ].join("\n"))
    await writeFile(secondFile, [
      `import assert from "node:assert/strict"`,
      `import http from "node:http"`,
      `import test from "node:test"`,
      `import { guardedFetch } from ${JSON.stringify(networkUrl)}`,
      ``,
      `test("later package test fetches its own loopback server without hitting the userinfo stub", async () => {`,
      `  const server = http.createServer((_req, res) => {`,
      `    res.writeHead(200, { "content-type": "application/json" })`,
      `    res.end(JSON.stringify({ ok: true }))`,
      `  })`,
      `  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))`,
      `  try {`,
      `    const { port } = server.address()`,
      `    const response = await globalThis.fetch(\`http://127.0.0.1:\${port}/\`)`,
      `    assert.equal(response.status, 200)`,
      `    assert.deepEqual(await response.json(), { ok: true })`,
      `    assert.equal(globalThis.fetch, guardedFetch)`,
      `    console.log("NEXT_FILE_LOOPBACK_OK")`,
      `  } finally {`,
      `    globalThis.__releaseTimeoutHold?.()`,
      `    await new Promise((resolve) => server.close(resolve))`,
      `  }`,
      `})`,
      ``,
    ].join("\n"))
    const isolationFlag = Number((process.versions.node ?? "0").split(".")[0]) >= 24
      ? "--test-isolation=none"
      : "--experimental-test-isolation=none"
    const args = process.versions.bun
      ? ["test", firstFile, secondFile]
      : ["--test", "--test-reporter=spec", isolationFlag, firstFile, secondFile]
    const childEnv = { ...process.env, HOME: home, USERPROFILE: home }
    delete childEnv.NODE_TEST_CONTEXT
    let code = 0
    let stdout = ""
    let stderr = ""
    try {
      const res = await execFileAsync(process.execPath, args, {
        cwd: dir,
        timeout: 12000,
        env: childEnv,
      })
      stdout = res.stdout
      stderr = res.stderr
    } catch (error) {
      code = typeof error?.code === "number" ? error.code : 1
      stdout = String(error?.stdout ?? "")
      stderr = String(error?.stderr ?? "")
    }
    const output = `${stdout}\n${stderr}`
    assert.notEqual(code, 0, "the timed-out fixture test itself must fail")
    assert.doesNotMatch(output, /openidconnect\.googleapis\.com\/v1\/userinfo/, output)
    assert.match(output, /SAME_FILE_RESTORED_OK/, output)
    assert.match(output, /NEXT_FILE_LOOPBACK_OK/, output)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
