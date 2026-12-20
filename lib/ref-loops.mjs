// Tool schemas whose $refs loop, in the shape Vertex AI takes them (#2183).
//
// Vertex holds a function declaration's schema to a rule on recursion: "ref
// loops are only supported if they include optional or nullable property
// values, or a potentially-zero-length array items". A loop that can't end
// is answered 400 for the whole request, so every turn that declares such a
// tool fails. Codex's request_environment_input is one: its JSON value,
// $defs.__schema0, is an anyOf whose object branch has
// `additionalProperties: {"$ref": "#/$defs/__schema0"}` (viowai, gcp-ai
// 0.2.7 on gemini-4-carbon: "a ref loop of required fields was found at
// $defs.__schema0.anyOf.5.additionalProperties").
//
// What ends a loop, as Vertex counts it (the reporter's runs against it):
// - a property that isn't in its object's required, or is nullable (a null
//   type, nullable: true, or a null branch in its anyOf / oneOf);
// - array items when the array may be empty (no minItems, or 0).
// Nothing else does: additionalProperties and patternProperties count as
// required even under a nullable anyOf, and anyOf / oneOf / allOf branches
// and a $ref pass the loop on.
//
// breakRefLoops finds each loop with nothing in it that ends it and changes
// one step of it, the least it can, until none is left:
// 1. a required property: it leaves the object's required;
// 2. array items: the array's minItems goes;
// 3. additionalProperties, or one patternProperties entry: it goes;
// 4. a loop with none of these (a $ref only through unions): the $ref goes,
//    its notes kept.
// Of a loop's steps the first kind on this list is changed, and of those
// the one nearest the $ref that closes it. Everything else is kept: a $defs
// entry referred to from many places, or recursion Vertex already takes, is
// left exactly as it came.

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v)

const UNIONS = ["anyOf", "oneOf", "allOf"]
// Keywords whose value is one schema, or a map of them, that a loop can pass
// through without Vertex counting it as ended.
const PASS_ONE = ["not", "if", "then", "else", "contains", "propertyNames", "unevaluatedProperties", "unevaluatedItems", "additionalItems", "contentSchema"]
const PASS_MAP = ["dependentSchemas"]
const DEFS = ["$defs", "definitions"]

const RANK = { required: 0, minItems: 1, additional: 2, ref: 3 }

const nullType = (s) => isObj(s) && (s.type === "null" || (Array.isArray(s.type) && s.type.includes("null")))
const nullable = (s) => isObj(s) && (s.nullable === true || nullType(s) || UNIONS.slice(0, 2).some((k) => Array.isArray(s[k]) && s[k].some(nullType)))

function pointer(root, ref) {
  if (ref === "#") return root
  if (!ref.startsWith("#/")) return undefined
  let cur = root
  for (let tok of ref.slice(2).split("/")) {
    try { tok = decodeURIComponent(tok) } catch {}
    tok = tok.replaceAll("~1", "/").replaceAll("~0", "~")
    if (!isObj(cur) && !Array.isArray(cur)) return undefined
    if (!Object.hasOwn(cur, tok)) return undefined
    cur = cur[tok]
  }
  return cur
}

// The steps out of schema s that don't end a loop: [target, kind, fix].
// kind is null for a step that passes the loop on and can't be changed.
function steps(root, s) {
  const out = []
  const add = (to, kind, fix) => { if (isObj(to)) out.push({ to, kind, fix }) }
  if (typeof s.$ref === "string") {
    const t = pointer(root, s.$ref)
    add(t, "ref", () => { delete s.$ref })
  }
  if (isObj(s.properties)) {
    const req = Array.isArray(s.required) ? s.required : []
    for (const [k, v] of Object.entries(s.properties)) {
      if (!req.includes(k) || nullable(v)) continue
      add(v, "required", () => {
        const rest = s.required.filter((r) => r !== k)
        if (rest.length) s.required = rest
        else delete s.required
      })
    }
  }
  if ((typeof s.minItems === "number" && s.minItems > 0)) {
    const drop = () => { delete s.minItems }
    if (isObj(s.items)) add(s.items, "minItems", drop)
    for (const key of ["items", "prefixItems"]) {
      if (!Array.isArray(s[key])) continue
      s[key].forEach((v, i) => { if (i < s.minItems) add(v, "minItems", drop) })
    }
  }
  if (isObj(s.additionalProperties)) add(s.additionalProperties, "additional", () => { delete s.additionalProperties })
  if (isObj(s.patternProperties)) {
    for (const [p, v] of Object.entries(s.patternProperties)) {
      add(v, "additional", () => {
        delete s.patternProperties[p]
        if (Object.keys(s.patternProperties).length === 0) delete s.patternProperties
      })
    }
  }
  for (const k of UNIONS) if (Array.isArray(s[k])) for (const v of s[k]) add(v, null)
  for (const k of PASS_ONE) add(s[k], null)
  for (const k of PASS_MAP) if (isObj(s[k])) for (const v of Object.values(s[k])) add(v, null)
  return out
}

// Every schema in root, $defs entries and those a loop never reaches
// included: a loop is looked for from each of them.
function schemas(root) {
  const all = []
  const seen = new Set()
  const walk = (s) => {
    if (!isObj(s) || seen.has(s)) return
    seen.add(s)
    all.push(s)
    for (const k of ["properties", "patternProperties", ...PASS_MAP, ...DEFS]) if (isObj(s[k])) for (const v of Object.values(s[k])) walk(v)
    for (const k of ["items", "additionalProperties", ...PASS_ONE]) walk(s[k])
    for (const k of ["items", "prefixItems", ...UNIONS]) if (Array.isArray(s[k])) for (const v of s[k]) walk(v)
  }
  walk(root)
  return all
}

// A loop with nothing in it that ends it, as the steps that make it, or
// undefined when there is none.
function findLoop(root) {
  const state = new Map() // schema → 1 on the path, 2 done
  const path = [] // the steps taken to reach the schema on top
  const at = new Map() // schema on the path → its depth in path
  const visit = (s) => {
    state.set(s, 1)
    at.set(s, path.length)
    for (const step of steps(root, s)) {
      const st = state.get(step.to)
      if (st === 1) return [...path.slice(at.get(step.to)), step]
      if (st === 2) continue
      path.push(step)
      const loop = visit(step.to)
      if (loop) return loop
      path.pop()
    }
    state.set(s, 2)
    at.delete(s)
    return undefined
  }
  for (const s of schemas(root)) {
    if (state.has(s)) continue
    const loop = visit(s)
    if (loop) return loop
  }
  return undefined
}

// breakRefLoops gives schema with every loop Vertex turns away broken, and
// whether it changed. schema itself is never changed: a copy is.
export function breakRefLoops(schema) {
  if (!isObj(schema) || !JSON.stringify(schema).includes('"$ref"')) return { schema, changed: false }
  if (!findLoop(schema)) return { schema, changed: false }
  const copy = structuredClone(schema)
  // Each break takes one step out of the graph, so this ends; the bound only
  // guards against a schema too large to be worth it.
  for (let i = 0; i < 10000; i++) {
    const loop = findLoop(copy)
    if (!loop) break
    let pick
    for (let j = loop.length - 1; j >= 0; j--) {
      const step = loop[j]
      if (step.kind == null) continue
      if (!pick || RANK[step.kind] < RANK[pick.kind]) pick = step
    }
    // A loop of unions alone with no $ref can't be built from JSON
    if (!pick) break
    pick.fix()
  }
  return { schema: copy, changed: true }
}

// The function declarations in a generateContent body's tools, under either
// spelling Google's API reads.
const DECLS = ["functionDeclarations", "function_declarations"]
const PARAMS = ["parametersJsonSchema", "parameters_json_schema", "parameters"]

// breakToolRefLoops gives a generateContent body with every tool's schema
// put through breakRefLoops, and whether anything changed. body itself is
// never changed.
export function breakToolRefLoops(body) {
  if (!isObj(body) || !Array.isArray(body.tools)) return { body, changed: false }
  let changed = false
  const tools = body.tools.map((tool) => {
    if (!isObj(tool)) return tool
    let next = tool
    for (const dk of DECLS) {
      if (!Array.isArray(tool[dk])) continue
      let declsChanged = false
      const decls = tool[dk].map((d) => {
        if (!isObj(d)) return d
        let nd = d
        for (const pk of PARAMS) {
          const r = breakRefLoops(d[pk])
          if (r.changed) {
            if (nd === d) nd = { ...d }
            nd[pk] = r.schema
          }
        }
        if (nd !== d) declsChanged = true
        return nd
      })
      if (declsChanged) {
        if (next === tool) next = { ...tool }
        next[dk] = decls
      }
    }
    if (next !== tool) changed = true
    return next
  })
  return changed ? { body: { ...body, tools }, changed } : { body, changed }
}
