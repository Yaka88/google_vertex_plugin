import nodeTest from "node:test"

// gcp-ai's tests share the process: a fixture points HOME, PATH and
// XDG_CACHE_HOME at its own folder and stubs globalThis.fetch, and the plugin
// reads them again after every await. A test the runner gives up on keeps
// running, and Bun runs its t.after at once, so the fixture's cleanup put the
// environment back while the test still used it, and its late work then ran
// beside the next test, which failed on state that wasn't its own (#2323).
//
// So every test here runs one at a time: each starts once the one before has
// ended, its cleanup included. The chain is one module, so in a `bun test` run
// a file's first test also waits for the last test of the file before it.
// t.after's cleanups run when the test's own work has ended, not when the
// runner stops waiting. Each spawn of the fake gcloud can take seconds on a
// busy machine, so a test has BUDGET instead of the runner's default 5s.
//
// A test still running when the next has waited BUDGET for it is stuck: the
// next fails saying so, and so does every test after it until the stuck one
// ends, at once rather than each waiting out its own budget behind it.
export const BUDGET = Number(process.env.GCP_AI_TEST_BUDGET) || 120_000

let chain = Promise.resolve()
let last
let stuck

export default function test(name, options, fn) {
  if (typeof options === "function") [options, fn] = [{}, options]
  // The runner's limit covers the wait for the test before and the test's own budget.
  const timeout = Math.max(options.timeout ?? 0, BUDGET) + BUDGET
  nodeTest(name, { ...options, timeout }, async (t) => {
    const previous = chain
    const before = last
    const cleanups = []
    let ended
    chain = Promise.all([previous, new Promise((resolve) => { ended = resolve })])
    last = name
    try {
      if (stuck) throw new Error(`"${stuck}" is still running past its budget, so this test can't run apart from it`)
      let timer
      const done = await Promise.race([
        previous.then(() => true),
        new Promise((resolve) => { timer = setTimeout(resolve, BUDGET, false) }),
      ])
      clearTimeout(timer)
      if (!done) {
        stuck = before
        previous.then(() => { if (stuck === before) stuck = undefined })
        throw new Error(`"${before}" is still running ${BUDGET}ms after this test began waiting for it`)
      }
      await fn({ name: t.name, mock: t.mock, after: (cleanup) => { cleanups.push(cleanup) } })
    } finally {
      try {
        for (const cleanup of cleanups.reverse()) await cleanup()
      } finally { ended() }
    }
  })
}
