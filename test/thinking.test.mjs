import "./network.mjs"
import { restoreFetchAfterEach } from "./restore-fetch.mjs"
import assert from "node:assert/strict"
import test from "./serial.mjs"
import plugin from "../index.mjs"
import { fakeGcloud } from "./gcloud.mjs"
import { BUDGET_UNSUPPORTED, budgetAsLevel } from "../lib/thinking.mjs"

restoreFetchAfterEach()

const route = (model, route = "generateContent") => `/v1beta1/projects/p/locations/global/publishers/google/models/${model}:${route}`
const bodyWith = (thinking) => JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: { thinkingConfig: thinking } })

test("a budget on Gemini 4 or a generationless id becomes a thinkingLevel", () => {
  const body = JSON.parse(budgetAsLevel(bodyWith({ thinkingBudget: 8192, includeThoughts: true }), route("gemini-4-neon")))
  assert.deepEqual(body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "medium" })

  for (const model of ["gemini-4-neon", "gemini-4-hydrogen", "gemini-helium", "gemini-5-pro", "gemini-pro-preview"]) {
    assert.notEqual(budgetAsLevel(bodyWith({ thinkingBudget: 1024 }), route(model)), null, model)
  }
  // Gemini 3 and older take budgets, and a body without a budget is untouched.
  assert.equal(budgetAsLevel(bodyWith({ thinkingBudget: 1024 }), route("gemini-3.1-pro")), null)
  assert.equal(budgetAsLevel(bodyWith({ thinkingLevel: "high" }), route("gemini-4-neon")), null)
  assert.equal(budgetAsLevel("not json", route("gemini-4-neon")), null)
  assert.equal(budgetAsLevel(JSON.stringify({ contents: [] }), route("gemini-4-neon")), null)
  assert.notEqual(budgetAsLevel(bodyWith({ thinkingBudget: 1024 }), route("gemini-3.1-pro"), true), null, "a 400 refusal rewrites any Gemini")
})

test("the level mapping keeps an explicit level and leaves -1 to the model", () => {
  const level = (budget) => JSON.parse(budgetAsLevel(bodyWith({ thinkingBudget: budget }), route("gemini-4-neon"))).generationConfig.thinkingConfig
  assert.deepEqual(level(0), { thinkingLevel: "low" })
  assert.deepEqual(level(4096), { thinkingLevel: "low" })
  assert.deepEqual(level(8192), { thinkingLevel: "medium" })
  assert.deepEqual(level(24576), { thinkingLevel: "high" })
  assert.equal(level(-1), undefined, "an emptied thinkingConfig is dropped")
  assert.deepEqual(JSON.parse(budgetAsLevel(JSON.stringify({ contents: [], generationConfig: { thinkingConfig: { thinkingBudget: -1, includeThoughts: true } } }), route("gemini-4-neon"))).generationConfig.thinkingConfig, { includeThoughts: true })
  assert.deepEqual(JSON.parse(budgetAsLevel(bodyWith({ thinkingBudget: 1024, thinkingLevel: "high" }), route("gemini-4-neon"))).generationConfig.thinkingConfig, { thinkingLevel: "high" })
})

test("Vertex's refusal is recognised, other 400s are not", () => {
  assert.match("thinking budget is not supported", BUDGET_UNSUPPORTED)
  assert.match("Thinking budget is not supported for this model. Use thinking level instead.", BUDGET_UNSUPPORTED)
  assert.match("thinkingBudget is not supported", BUDGET_UNSUPPORTED)
  assert.doesNotMatch("Requests ending with a model turn are not supported.", BUDGET_UNSUPPORTED)
})

test("the loader's fetch levels a budget, and retries a 400 with the same authenticated headers", { timeout: 30000 }, async () => {
  const fixture = await fakeGcloud()
  const original = globalThis.fetch
  const sent = []
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input)
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "token", expires_in: 3600 })
    if (url.includes("/v1/projects/")) return Response.json({}, { status: 200 })
    const req = input instanceof Request ? input : new Request(url, init)
    const text = await req.text()
    sent.push({ url, text, authorization: req.headers.get("authorization"), project: req.headers.get("x-goog-user-project") })
    const body = JSON.parse(text)
    const thinking = body.generationConfig?.thinkingConfig
    // A Gemini 3 id is left as it is by the pre-check; let Vertex refuse it.
    if (url.includes("/models/gemini-3-pro:") && thinking?.thinkingBudget !== undefined) {
      return Response.json({ error: { code: 400, message: "Thinking budget is not supported for this model. Use thinking level instead.", status: "INVALID_ARGUMENT" } }, { status: 400 })
    }
    return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] })
  }
  try {
    await fixture.setAdc()
    const hooks = await plugin()
    const auth = { project: "thinking-project", accountId: "thinking@example.com", authMode: "adc", cloudsdkConfig: fixture.sdk }
    const loaded = await hooks.auth.loader(async () => auth)
    const call = (model, body) => loaded.fetch(`${loaded.baseURL}/models/${model}:generateContent`, { method: "POST", body, headers: { "content-type": "application/json" } })
    const budgeted = bodyWith({ thinkingBudget: 8192, includeThoughts: true })

    const first = await call("gemini-4-neon", budgeted)
    assert.equal(first.status, 200, await first.clone().text())
    assert.equal(sent.length, 1, "Gemini 4 is rewritten before the first call")
    assert.deepEqual(JSON.parse(sent[0].text).generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "medium" })
    assert.equal(sent[0].authorization, "Bearer token")
    assert.equal(sent[0].project, "thinking-project")

    const helium = await call("gemini-helium", budgeted)
    assert.equal(helium.status, 200, await helium.clone().text())
    assert.equal(sent.length, 2)
    assert.deepEqual(JSON.parse(sent[1].text).generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "medium" })

    // A model the id check did not know: the 400 is retried once with a level.
    const before = sent.length
    const retried = await call("gemini-3-pro", budgeted)
    assert.equal(retried.status, 200, await retried.clone().text())
    const calls = sent.slice(before)
    assert.equal(calls.length, 2, "one refusal, one retry")
    assert.equal(JSON.parse(calls[0].text).generationConfig.thinkingConfig.thinkingBudget, 8192)
    assert.deepEqual(JSON.parse(calls[1].text).generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "medium" })
    assert.equal(calls[1].authorization, "Bearer token", "the retry carries the token")
    assert.equal(calls[1].project, "thinking-project", "the retry carries the project header")

    // Other 400s are returned as they came, not retried.
    globalThis.fetch = async (input, init) => {
      const url = String(input?.url ?? input)
      if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "token", expires_in: 3600 })
      const req = input instanceof Request ? input : new Request(url, init)
      sent.push({ url, text: await req.text() })
      return Response.json({ error: { code: 400, message: "Requests ending with a model turn are not supported.", status: "INVALID_ARGUMENT" } }, { status: 400 })
    }
    const beforeOther = sent.length
    const refused = await call("gemini-3-pro", JSON.stringify({ contents: [{ role: "model", parts: [{ text: "x" }] }] }))
    assert.equal(refused.status, 400)
    assert.equal(sent.length - beforeOther, 1, "an unrelated 400 is not retried")
  } finally { globalThis.fetch = original; await fixture.close() }
})
