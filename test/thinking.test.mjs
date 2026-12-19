import assert from "node:assert/strict"
import test from "node:test"
import { hardenRequest } from "../lib/history.mjs"
import { BUDGET_UNSUPPORTED, hardenThinking, levelFor, levelOnly, modelOf } from "../lib/thinking.mjs"

test("the model id and the level-only models are read from the route", () => {
  assert.equal(modelOf("/v1beta1/projects/p/locations/global/publishers/google/models/gemini-helium:generateContent"), "gemini-helium")
  assert.equal(modelOf("/models/gemini-4-helium-preview:streamGenerateContent"), "gemini-4-helium-preview")
  assert.equal(modelOf("/models/gemini-4-neon:countTokens"), "gemini-4-neon")
  assert.equal(levelOnly("gemini-helium"), true)
  assert.equal(levelOnly("gemini-4-helium"), true)
  assert.equal(levelOnly("gemini-4-neon"), false)
  assert.equal(levelOnly("gemini-4-heliums"), false)
})

test("a budget becomes the nearest level, a level already set wins", () => {
  assert.equal(levelFor(0), "low")
  assert.equal(levelFor(-1), "high")
  assert.equal(levelFor(1024), "low")
  assert.equal(levelFor(8192), "medium")
  assert.equal(levelFor(24576), "high")
  assert.equal(levelFor(undefined), "high")

  const body = { generationConfig: { thinkingConfig: { thinkingBudget: 8192, includeThoughts: true }, maxOutputTokens: 64 } }
  const before = structuredClone(body)
  const { body: out, changed } = hardenThinking(body)
  assert.equal(changed, true)
  assert.deepEqual(body, before, "the caller's body is not changed")
  assert.deepEqual(out.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "medium" })
  assert.equal(out.generationConfig.maxOutputTokens, 64)

  const set = { generationConfig: { thinkingConfig: { thinkingBudget: 1024, thinkingLevel: "high" } } }
  assert.equal(hardenThinking(set).body.generationConfig.thinkingConfig.thinkingLevel, "high")
  for (const odd of [undefined, null, {}, { contents: [] }, { generationConfig: {} }, { generationConfig: { thinkingConfig: { thinkingLevel: "high" } } }]) {
    assert.equal(hardenThinking(odd).changed, false)
  }
  const snake = { generation_config: { thinking_config: { thinkingBudget: 0 } } }
  assert.deepEqual(hardenThinking(snake).body.generation_config.thinking_config, { thinkingLevel: "low" })
})

test("Vertex's refusal is recognised, other 400s are not", () => {
  assert.match("thinking budget is not supported", BUDGET_UNSUPPORTED)
  assert.match(JSON.stringify({ error: { message: "Invalid JSON payload: thinkingBudget is not supported for this model." } }), BUDGET_UNSUPPORTED)
  assert.doesNotMatch("Requests ending with a model turn are not supported.", BUDGET_UNSUPPORTED)
})

test("a helium request's budget is rewritten before it is sent, other models are untouched", async () => {
  const body = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: { thinkingConfig: { thinkingBudget: 24576 } } })
  const helium = await hardenRequest(new Request("https://aiplatform.googleapis.com/v1beta1/projects/p/locations/global/publishers/google/models/gemini-helium:generateContent", { method: "POST", body }))
  assert.equal(helium.thinking, true)
  const sent = JSON.parse(await helium.request.text())
  assert.deepEqual(sent.generationConfig.thinkingConfig, { thinkingLevel: "high" })
  assert.equal(helium.body, JSON.stringify(sent))

  const neon = await hardenRequest(new Request("https://aiplatform.googleapis.com/v1beta1/projects/p/locations/global/publishers/google/models/gemini-4-neon:generateContent", { method: "POST", body }))
  assert.equal(neon.body, undefined, "the body is not rebuilt")
  assert.equal(await neon.request.text(), body, "sent byte for byte")
  assert.deepEqual(neon.parsed.generationConfig.thinkingConfig, { thinkingBudget: 24576 }, "parsed is kept for the 400 fallback")

  // countTokens is not a conversation: not read, not rewritten.
  const counted = await hardenRequest(new Request("https://aiplatform.googleapis.com/v1beta1/projects/p/locations/global/publishers/google/models/gemini-helium:countTokens", { method: "POST", body }))
  assert.equal(counted.parsed, undefined)
})
