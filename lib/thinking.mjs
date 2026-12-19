// Gemini Helium takes a `thinkingLevel` but not a `thinkingBudget`; sending
// one is answered 400 "thinking budget is not supported". The budget an agent
// asks for is turned into the nearest level before the request goes out, and a
// 400 that names the budget is the fallback for a model this list doesn't know.
export const BUDGET_UNSUPPORTED = /thinking\s*budget\s*(?:is\s*)?not\s*supported/i

// What a budget asks for, as a level: 0 means don't think, -1 is dynamic (the
// model decides, which a level of high leaves to it).
export function levelFor(budget) {
  if (typeof budget !== "number" || !Number.isFinite(budget)) return "high"
  if (budget === 0) return "low"
  if (budget < 0) return "high"
  if (budget < 4096) return "low"
  if (budget < 16384) return "medium"
  return "high"
}

// The model id in a request path, e.g. .../models/gemini-helium:generateContent
export function modelOf(pathname) {
  const match = /\/models\/([^/:]+)/.exec(pathname ?? "")
  return match ? match[1] : ""
}

const LEVEL_ONLY = /(?:^|[-.])helium(?:$|[-.])/i
export const levelOnly = (model) => LEVEL_ONLY.test(model)

// hardenThinking gives body with thinkingBudget replaced by thinkingLevel, or
// the same body when there is no budget to replace (or no config at all). A
// level the caller already set wins over the budget; body is never changed.
export function hardenThinking(body) {
  const config = body?.generationConfig ?? body?.generation_config
  const key = config && Object.prototype.hasOwnProperty.call(config, "thinkingConfig") ? "thinkingConfig"
    : config && Object.prototype.hasOwnProperty.call(config, "thinking_config") ? "thinking_config" : undefined
  const thinking = key ? config[key] : undefined
  if (!thinking || typeof thinking !== "object" || thinking.thinkingBudget === undefined) return { body, changed: false }
  const level = thinking.thinkingLevel ?? thinking.thinking_level ?? levelFor(thinking.thinkingBudget)
  const { thinkingBudget: _budget, ...rest } = thinking
  const generation = { ...config, [key]: { ...rest, thinkingLevel: level } }
  const out = body.generationConfig !== undefined || body.generation_config === undefined
    ? { ...body, generationConfig: generation }
    : { ...body, generation_config: generation }
  return { body: out, changed: true }
}
