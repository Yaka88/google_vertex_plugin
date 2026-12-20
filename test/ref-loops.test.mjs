import "./network.mjs"
import assert from "node:assert/strict"
import test from "./serial.mjs"
import { harden, hardenRequest } from "../lib/history.mjs"
import { breakRefLoops } from "../lib/ref-loops.mjs"

// #2183 (viowai): Vertex answered gcp-ai 0.2.7 400 "ref loops are only
// supported if they include optional or nullable property values, or a
// potentially-zero-length array items, but a ref loop of required fields was
// found at $defs.__schema0.anyOf.5.additionalProperties" for Codex's
// request_environment_input. Its JSON value is zod's z.json(), which zod
// 4.6.7's toJSONSchema writes as below (byte for byte, run on a tool with a
// required and an optional z.json()): anyOf index 5 is the object branch
// whose additionalProperties refers back.
const ZOD_JSON_TOOL = '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"request":{"type":"string"},"value":{"$ref":"#/$defs/__schema0"},"extra":{"$ref":"#/$defs/__schema1"}},"required":["request","value"],"additionalProperties":false,"$defs":{"__schema0":{"anyOf":[{"type":"string"},{"type":"number"},{"type":"boolean"},{"type":"null"},{"type":"array","items":{"$ref":"#/$defs/__schema0"}},{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"$ref":"#/$defs/__schema0"}}]},"__schema1":{"anyOf":[{"type":"string"},{"type":"number"},{"type":"boolean"},{"type":"null"},{"type":"array","items":{"$ref":"#/$defs/__schema1"}},{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"$ref":"#/$defs/__schema1"}}]}}}'

const geminiBody = (schema, key = "parametersJsonSchema") => ({
  contents: [{ role: "user", parts: [{ text: "set up the environment" }] }],
  tools: [{ functionDeclarations: [
    { name: "shell", description: "Runs a command", [key]: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
    { name: "request_environment_input", description: "Asks the user for input", [key]: schema },
  ] }],
  generationConfig: { thinkingConfig: { thinkingLevel: "high", includeThoughts: true } },
})

test("Codex's request_environment_input goes with its JSON value's object branch open, the rest as it came (#2183)", () => {
  const schema = JSON.parse(ZOD_JSON_TOOL)
  const body = geminiBody(schema)
  const before = structuredClone(body)
  const { body: out, changed } = harden(body)
  assert.equal(changed, true)
  assert.deepEqual(body, before, "the caller's body is not changed")

  const want = JSON.parse(ZOD_JSON_TOOL)
  delete want.$defs.__schema0.anyOf[5].additionalProperties
  delete want.$defs.__schema1.anyOf[5].additionalProperties
  assert.deepEqual(out.tools[0].functionDeclarations[1].parametersJsonSchema, want)
  // the array branch's loop already ends (items may be empty), so it stays
  assert.deepEqual(out.tools[0].functionDeclarations[1].parametersJsonSchema.$defs.__schema0.anyOf[4], { type: "array", items: { $ref: "#/$defs/__schema0" } })
  // the other tool and the rest of the request go as they came
  assert.equal(out.tools[0].functionDeclarations[0], body.tools[0].functionDeclarations[0])
  assert.equal(out.contents, body.contents)
  assert.equal(out.generationConfig, body.generationConfig)
})

test("the request Vertex is sent has the loop broken, and one without a loop goes byte for byte (#2183)", async () => {
  const url = "https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-4-carbon:streamGenerateContent?alt=sse"
  const asked = JSON.stringify(geminiBody(JSON.parse(ZOD_JSON_TOOL)))
  const { request, body } = await hardenRequest(new Request(url, { method: "POST", body: asked, headers: { "content-type": "application/json" } }))
  assert.equal(typeof body, "string")
  const sent = JSON.parse(await request.text())
  assert.equal(sent.tools[0].functionDeclarations[1].parametersJsonSchema.$defs.__schema0.anyOf[5].additionalProperties, undefined)

  const fine = JSON.stringify(geminiBody({ type: "object", properties: { a: { $ref: "#/$defs/a" } }, $defs: { a: { type: "string" } } }))
  const kept = await hardenRequest(new Request(url, { method: "POST", body: fine }))
  assert.equal(kept.body, undefined)
  assert.equal(await kept.request.text(), fine)
})

test("a loop through a nullable anyOf under additionalProperties is broken there too (#2183)", () => {
  const schema = {
    type: "object",
    properties: { tree: { $ref: "#/$defs/node" } },
    required: ["tree"],
    $defs: { node: { type: "object", properties: { label: { type: "string" } }, additionalProperties: { anyOf: [{ $ref: "#/$defs/node" }, { type: "null" }] } } },
  }
  const { schema: out, changed } = breakRefLoops(schema)
  assert.equal(changed, true)
  assert.deepEqual(out.$defs.node, { type: "object", properties: { label: { type: "string" } } })
  assert.deepEqual(out.properties, schema.properties)
  assert.ok(schema.$defs.node.additionalProperties, "the caller's schema is not changed")

  const pattern = { type: "object", patternProperties: { "^x-": { $ref: "#" }, "^y-": { type: "string" } } }
  assert.deepEqual(breakRefLoops(pattern).schema, { type: "object", patternProperties: { "^y-": { type: "string" } } })
})

test("a loop of required properties is ended by making the property that closes it optional, not by taking anything out (#2183)", () => {
  const schema = {
    type: "object",
    properties: { head: { $ref: "#/$defs/item" } },
    required: ["head"],
    $defs: { item: { type: "object", properties: { name: { type: "string" }, next: { $ref: "#/$defs/item" } }, required: ["name", "next"] } },
  }
  const { schema: out, changed } = breakRefLoops(schema)
  assert.equal(changed, true)
  assert.deepEqual(out.$defs.item, { type: "object", properties: { name: { type: "string" }, next: { $ref: "#/$defs/item" } }, required: ["name"] })
  assert.deepEqual(out.required, ["head"])

  // through the root, a property's only required entry: required goes
  const self = { type: "object", properties: { parent: { $ref: "#" } }, required: ["parent"] }
  assert.deepEqual(breakRefLoops(self).schema, { type: "object", properties: { parent: { $ref: "#" } } })
  // a required property in a loop that also passes minItems: the property
  // becomes optional, minItems stays
  const both = { $defs: { t: { type: "object", properties: { kids: { type: "array", minItems: 1, items: { $ref: "#/$defs/t" } } }, required: ["kids"] } }, $ref: "#/$defs/t" }
  const outBoth = breakRefLoops(both).schema
  assert.equal(outBoth.$defs.t.required, undefined)
  assert.equal(outBoth.$defs.t.properties.kids.minItems, 1)
})

test("a loop through array items that can't be empty loses minItems (#2183)", () => {
  const schema = {
    type: "object",
    properties: { path: { $ref: "#/$defs/segments" } },
    $defs: { segments: { type: "array", minItems: 1, items: { anyOf: [{ type: "string" }, { $ref: "#/$defs/segments" }] } } },
  }
  const { schema: out, changed } = breakRefLoops(schema)
  assert.equal(changed, true)
  assert.deepEqual(out.$defs.segments, { type: "array", items: { anyOf: [{ type: "string" }, { $ref: "#/$defs/segments" }] } })
  assert.equal(schema.$defs.segments.minItems, 1, "the caller's schema is not changed")
})

test("schemas Vertex already takes come back as the same object: a $defs DAG, and loops an optional, nullable or emptiable step ends", () => {
  const dag = {
    type: "object",
    properties: { a: { $ref: "#/$defs/a" }, again: { $ref: "#/$defs/a" }, map: { type: "object", additionalProperties: { $ref: "#/$defs/c" } }, list: { type: "array", minItems: 2, items: { $ref: "#/$defs/b" } } },
    required: ["a", "again", "map", "list"],
    $defs: {
      a: { type: "object", properties: { b: { $ref: "#/$defs/b" } }, required: ["b"] },
      b: { type: "object", properties: { c: { $ref: "#/$defs/c" } }, required: ["c"], additionalProperties: { $ref: "#/$defs/c" } },
      c: { anyOf: [{ type: "string" }, { type: "integer" }] },
    },
  }
  const optional = { $defs: { n: { type: "object", properties: { next: { $ref: "#/$defs/n" } } } }, $ref: "#/$defs/n" }
  const nullable = { $defs: { n: { type: "object", properties: { next: { anyOf: [{ $ref: "#/$defs/n" }, { type: "null" }] } }, required: ["next"] } }, $ref: "#/$defs/n" }
  const typeNull = { type: "object", properties: { up: { type: ["object", "null"], properties: { again: { $ref: "#" } } } }, required: ["up"] }
  const emptiable = { type: "array", minItems: 0, items: { $ref: "#" } }
  for (const schema of [dag, optional, nullable, typeNull, emptiable]) {
    const before = structuredClone(schema)
    const { schema: out, changed } = breakRefLoops(schema)
    assert.equal(changed, false, JSON.stringify(schema))
    assert.equal(out, schema)
    assert.deepEqual(schema, before)
  }
  const body = geminiBody(dag)
  assert.equal(harden(body).body, body)
  assert.equal(harden(body).changed, false)
})

test("either spelling of Google's tool fields is read, parameters included", () => {
  for (const key of ["parametersJsonSchema", "parameters", "parameters_json_schema"]) {
    const body = geminiBody(JSON.parse(ZOD_JSON_TOOL), key)
    const out = harden(body).body
    assert.equal(out.tools[0].functionDeclarations[1][key].$defs.__schema0.anyOf[5].additionalProperties, undefined, key)
  }
  const snake = { contents: [{ role: "user", parts: [{ text: "x" }] }], tools: [{ function_declarations: [{ name: "t", parameters: JSON.parse(ZOD_JSON_TOOL) }] }] }
  assert.equal(harden(snake).body.tools[0].function_declarations[0].parameters.$defs.__schema0.anyOf[5].additionalProperties, undefined)
  for (const odd of [{ tools: "x" }, { tools: [null, 1, { functionDeclarations: [null, { name: "n" }] }] }]) assert.equal(harden(odd).changed, false)
})
