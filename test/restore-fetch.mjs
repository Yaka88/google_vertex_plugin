import assert from "node:assert/strict"
import { after, afterEach } from "node:test"
import { guardedFetch } from "./network.mjs"

// A test that replaces globalThis.fetch and times out never reaches its
// finally block (#2064). Put network.mjs's loopback guard back after every
// test so a timed-out test cannot leak its stub into later tests or packages.
export function restoreFetchAfterEach() {
  afterEach(() => {
    globalThis.fetch = guardedFetch
  })
  after(() => {
    assert.equal(globalThis.fetch, guardedFetch)
  })
}
