// Gemini 4 turns every thinkingBudget away ("Thinking budget is not
// supported for this model. Use thinking level instead."), and a model id
// that names no generation (gemini-helium) is still sent one by magpie's
// Code Assist translation (#10778). Convert the budget to the nearest level
// before the request goes to Vertex, and offer the same rewrite for a 400
// retry.

// Vertex's refusal when a model does not take a thinkingBudget.
export const BUDGET_UNSUPPORTED = /thinking[\s_-]?budget\s*(?:is\s*)?not\s*supported/i

// A model that takes levels, not budgets: Gemini 4 or later, or a Gemini
// whose id names no generation (helium). Gemini 2.5 and 3 take budgets.
function needsLevel(model) {
  const m = model.toLowerCase()
  if (/(?:^|\/)gemini-(?:[4-9]|\d{2,})(?:-|$)/.test(m)) return true
  return /(?:^|\/)gemini-/.test(m) && !/(?:^|\/)gemini-\d/.test(m)
}

function modelOf(pathname) {
  const m = /\/models\/([^/:]+)/.exec(pathname)
  if (!m) return ""
  try { return decodeURIComponent(m[1]) } catch { return m[1] }
}

// budgetAsLevel returns text with generationConfig.thinkingConfig's budget
// turned into a thinkingLevel, or null when there is nothing to change.
// force rewrites a budget on any Gemini model (a 400 refusal names the model
// that turned it away).
export function budgetAsLevel(text, pathname, force = false) {
  if (!text) return null
  let body
  try { body = JSON.parse(text) } catch { return null }
  if (!body || typeof body !== "object") return null
  const gcKey = body.generationConfig ? "generationConfig" : body.generation_config ? "generation_config" : null
  if (!gcKey || !body[gcKey] || typeof body[gcKey] !== "object") return null
  const gc = body[gcKey]
  const tcKey = gc.thinkingConfig ? "thinkingConfig" : gc.thinking_config ? "thinking_config" : null
  if (!tcKey || !gc[tcKey] || typeof gc[tcKey] !== "object") return null
  const tc = gc[tcKey]
  const b = tc.thinkingBudget ?? tc.thinking_budget
  if (typeof b !== "number") return null
  if (!force && !needsLevel(modelOf(pathname))) return null
  delete tc.thinkingBudget
  delete tc.thinking_budget
  // a level already asked for wins over the budget; -1 is the model's own
  // choice, so no level is set at all (and an emptied config goes away).
  const set = tc.thinkingLevel ?? tc.thinking_level
  delete tc.thinkingLevel
  delete tc.thinking_level
  if (set !== undefined) tc.thinkingLevel = set
  else if (b >= 0) tc.thinkingLevel = b <= 4096 ? "low" : b <= 10000 ? "medium" : "high"
  else if (Object.keys(tc).length === 0) delete gc[tcKey]
  return JSON.stringify(body)
}
