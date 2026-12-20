import "./network.mjs"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import test from "./serial.mjs"

const execFileAsync = promisify(execFile)

test("every gcp-ai test file takes its test from serial.mjs (#2323)", async () => {
  const directory = fileURLToPath(new URL(".", import.meta.url))
  for (const name of (await readdir(directory)).filter((name) => name.endsWith(".test.mjs"))) {
    const source = await readFile(join(directory, name), "utf8")
    assert.ok(/^import test from "\.\/serial\.mjs"$/m.test(source), `${name} must import test from "./serial.mjs"`)
    assert.ok(!/^import\s[^\n]*from "node:test"/m.test(source), `${name} must not take tests from node:test`)
  }
})

// A test the runner gives up on keeps running. Its cleanup must wait for it,
// and the next test, in the next file too, must start only once it has ended:
// on node:test's own test, the cleanup ran at the timeout and the late work
// ran beside the next test (#2323).
test("a timed-out test's late work and cleanup end before the next file's test starts (#2323)", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vertex-serial-"))
  const home = join(directory, "home")
  await mkdir(home, { recursive: true })
  const serial = JSON.stringify(new URL("./serial.mjs", import.meta.url).href)
  const record = join(directory, "record.jsonl")
  const first = join(directory, "01-late.test.mjs")
  const second = join(directory, "02-next.test.mjs")
  try {
    await writeFile(first, [
      `import { appendFileSync } from "node:fs"`,
      `import { afterEach } from "node:test"`,
      `import test from ${serial}`,
      `const note = (event) => appendFileSync(${JSON.stringify(record)}, JSON.stringify({ event, marker: process.env.SERIAL_MARKER ?? null }) + "\\n")`,
      `// The runner's afterEach runs when it gives up on the test: the work`,
      `// after that is late, whatever the machine's speed.`,
      `let gaveUp`,
      `const givenUp = new Promise((resolve) => { gaveUp = resolve })`,
      `afterEach(() => gaveUp())`,
      `test("outlives its budget", async (t) => {`,
      `  process.env.SERIAL_MARKER = "late"`,
      `  t.after(() => { note("cleanup"); delete process.env.SERIAL_MARKER })`,
      `  // Node's timeout timer doesn't hold the process open; this does.`,
      `  const hold = setInterval(() => {}, 1000)`,
      `  await givenUp`,
      `  clearInterval(hold)`,
      `  await new Promise((resolve) => setTimeout(resolve, 50))`,
      `  note("late work")`,
      `})`,
      ``,
    ].join("\n"))
    await writeFile(second, [
      `import { appendFileSync } from "node:fs"`,
      `import test from ${serial}`,
      `const note = (event) => appendFileSync(${JSON.stringify(record)}, JSON.stringify({ event, marker: process.env.SERIAL_MARKER ?? null }) + "\\n")`,
      `test("next file", async () => {`,
      `  note("next starts")`,
      `  process.env.SERIAL_MARKER = "next"`,
      `  await new Promise((resolve) => setTimeout(resolve, 100))`,
      `  note("next ends")`,
      `})`,
      ``,
    ].join("\n"))
    const isolation = Number((process.versions.node ?? "0").split(".")[0]) >= 24
      ? "--test-isolation=none"
      : "--experimental-test-isolation=none"
    const args = process.versions.bun ? ["test", first, second] : ["--test", isolation, first, second]
    // The child's budget is short, so its first test times out, at 2s: 1s to
    // run and 1s the runner allows for the wait before it. Its late work ends
    // 50ms after that, well inside the next test's 1s wait for it.
    const env = { ...process.env, HOME: home, USERPROFILE: home, GCP_AI_TEST_BUDGET: "1000" }
    delete env.NODE_TEST_CONTEXT
    delete env.SERIAL_MARKER
    let output = ""
    try {
      const result = await execFileAsync(process.execPath, args, { cwd: directory, env, timeout: 60_000 })
      output = `${result.stdout}\n${result.stderr}`
    } catch (error) {
      output = `${error.stdout ?? ""}\n${error.stderr ?? ""}`
    }
    const events = (await readFile(record, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    assert.deepEqual(events, [
      { event: "late work", marker: "late" },
      { event: "cleanup", marker: "late" },
      { event: "next starts", marker: null },
      { event: "next ends", marker: "next" },
    ], output)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
