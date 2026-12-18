import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const PROVIDER_ID = 'codex-persistent'
export const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:3425'
export const DEFAULT_API_KEY = 'magpie'
export const DEFAULT_CATALOG_PATH = path.join(os.homedir(), '.codex', 'magpie-desktop-models.json')
export const DEFAULT_CONTEXT_WINDOW = 872000
export const DEFAULT_MAX_OUTPUT_TOKENS = 128000

export const FALLBACK_MODEL_MAP = Object.freeze({
  'gpt-6.3-astra': 'codex/gpt-6.3-astra',
})

export const BUNDLED_PERSISTENT_INSTRUCTIONS = [
  '## Proactivity',
  'Keep working on the requested task until it is complete, blocked, or the user stops it.',
  'Check the result before finishing. Ask for authorization when required.',
  'A longer task budget does not authorize unrelated work or additional actions.',
].join('\n')

export const BUNDLED_TURN_BUDGET = Object.freeze({
  budget_seconds: 86400,
  refresh_interval_seconds: 3600,
  deadline_template: 'The task deadline is {{ deadline }}.',
  instructions: [
    '# Instructions',
    '',
    'Be extremely persistent. Use your 24-hour time budget fully to produce the best answer you can. Keep improving and verifying your work before submitting your final answer.',
  ].join('\n'),
})

export function hashValue(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 24)
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}'
}

export function formatDeadlineUtc(epochSeconds) {
  const d = new Date(Math.floor(epochSeconds) * 1000)
  const pad = (n) => String(n).padStart(2, '0')
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`
  )
}

function developerItem(text) {
  return {
    type: 'message',
    role: 'developer',
    content: [{ type: 'input_text', text }],
  }
}

export function isGpt63AstraSlug(slug) {
  const bare = String(slug || '').trim().toLowerCase().split('/').pop() || ''
  return bare === 'gpt-6.3-astra' || bare.startsWith('gpt-6.3-astra-') || bare.startsWith('gpt-6.3-astra@')
}

function entrySupportsPersistent(entry) {
  const slug = String(entry?.slug || entry?.id || '').trim()
  if (!slug || slug.toLowerCase().startsWith(`${PROVIDER_ID}/`)) return false
  if (!isGpt63AstraSlug(slug)) return false
  const levels = entry?.supported_reasoning_levels
  if (!Array.isArray(levels)) return false
  return levels.some((lv) => {
    const val = typeof lv === 'string' ? lv : lv?.effort
    return String(val || '').trim().toLowerCase() === 'persistent'
  })
}

/**
 * Derive a clean model alias from a Magpie Codex catalog slug:
 *   "codex/gpt-6.3-astra"        -> "gpt-6.3-astra"
 *   "edge/codex/gpt-6.3-astra"   -> "edge-gpt-6.3-astra"
 *   "gpt-6.3-astra"              -> "gpt-6.3-astra"
 */
export function aliasForUpstreamSlug(slug) {
  const raw = String(slug || '').trim()
  if (!raw) return ''
  const parts = raw.split('/').filter(Boolean)
  if (parts.length === 2 && parts[0].toLowerCase() === 'codex') {
    return parts[1]
  }
  const filtered = parts.filter((p, idx) => !(p.toLowerCase() === 'codex' && idx < parts.length - 1))
  return filtered.join('-') || raw.replace(/\//g, '-')
}

export function createCatalogReader(catalogPath = DEFAULT_CATALOG_PATH) {
  let cachedMtime = -1
  let cachedEntries = new Map()

  function load() {
    try {
      const st = statSync(catalogPath)
      if (st.mtimeMs === cachedMtime) return cachedEntries
      const raw = JSON.parse(readFileSync(catalogPath, 'utf8'))
      const models = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : []
      const map = new Map()
      for (const entry of models) {
        if (!entry || typeof entry !== 'object') continue
        const slug = String(entry.slug || entry.id || '').trim()
        if (!slug) continue
        const mm = entry.model_messages && typeof entry.model_messages === 'object' ? entry.model_messages : {}
        const instructions = typeof mm.persistent_instructions === 'string' ? mm.persistent_instructions : null
        const rawBudget = mm.persistent_turn_budget
        const budget =
          rawBudget &&
          typeof rawBudget === 'object' &&
          typeof rawBudget.instructions === 'string' &&
          typeof rawBudget.deadline_template === 'string' &&
          Number(rawBudget.budget_seconds) > 0
            ? {
                instructions: rawBudget.instructions,
                deadline_template: rawBudget.deadline_template,
                budget_seconds: Number(rawBudget.budget_seconds),
                refresh_interval_seconds:
                  Number(rawBudget.refresh_interval_seconds) > 0 ? Number(rawBudget.refresh_interval_seconds) : null,
              }
            : null
        const rawCtx = Number(entry.context_window)
        const rawOut = Number(entry.max_output_tokens)
        map.set(slug, {
          slug,
          persistent: entrySupportsPersistent(entry),
          contextWindow: Number.isFinite(rawCtx) && rawCtx > 0 ? Math.floor(rawCtx) : null,
          maxOutputTokens: Number.isFinite(rawOut) && rawOut > 0 ? Math.floor(rawOut) : null,
          instructions,
          budget,
        })
      }
      cachedMtime = st.mtimeMs
      cachedEntries = map
      return cachedEntries
    } catch {
      return cachedEntries
    }
  }

  return {
    get(upstreamModel) {
      const map = load()
      return (
        map.get(upstreamModel) || {
          slug: upstreamModel,
          persistent: false,
          contextWindow: null,
          maxOutputTokens: null,
          instructions: null,
          budget: null,
        }
      )
    },
    listPersistentSlugs() {
      const map = load()
      const slugs = []
      for (const entry of map.values()) {
        if (entry.persistent) slugs.push(entry.slug)
      }
      return slugs
    },
  }
}

export function resolveModelLimits(upstreamModel, catalogReader = null) {
  const entry = catalogReader && typeof catalogReader.get === 'function' ? catalogReader.get(upstreamModel) : null
  const context =
    entry && Number.isFinite(entry.contextWindow) && entry.contextWindow > 0
      ? entry.contextWindow
      : DEFAULT_CONTEXT_WINDOW
  const output =
    entry && Number.isFinite(entry.maxOutputTokens) && entry.maxOutputTokens > 0
      ? entry.maxOutputTokens
      : DEFAULT_MAX_OUTPUT_TOKENS
  return { context, output }
}

export function buildModelMap(options = {}, catalogReader = null) {
  const autoDiscover = options.autoDiscover !== false
  const merged = {}

  if (autoDiscover && catalogReader && typeof catalogReader.listPersistentSlugs === 'function') {
    for (const slug of catalogReader.listPersistentSlugs()) {
      const alias = aliasForUpstreamSlug(slug)
      if (alias && !merged[alias]) merged[alias] = slug
    }
  }

  if (options.models && typeof options.models === 'object') {
    for (const [alias, target] of Object.entries(options.models)) {
      const k = String(alias || '').trim()
      const v = String(target || '').trim()
      if (k && v) merged[k] = v
    }
  }

  if (Object.keys(merged).length === 0) {
    Object.assign(merged, FALLBACK_MODEL_MAP)
  }

  return merged
}

export function resolveUpstreamModel(requestedModel, modelMap) {
  const raw = String(requestedModel || '').trim()
  if (!raw) return null
  if (modelMap[raw]) return modelMap[raw]
  // Magpie may pass either bare model id ("gpt-6.3-astra") or provider-prefixed ("codex-persistent/...").
  const prefix = `${PROVIDER_ID}/`
  if (raw.startsWith(prefix)) {
    const bare = raw.slice(prefix.length)
    if (modelMap[bare]) return modelMap[bare]
  }
  return null
}

function normalizeInput(input) {
  if (Array.isArray(input)) return input.map((item) => structuredClone(item))
  if (typeof input === 'string' && input.length > 0) {
    return [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: input }] }]
  }
  return []
}

function deriveSessionKey(body, items) {
  const key = body.prompt_cache_key || body.session_id || body.conversation_id
  if (typeof key === 'string' && key.trim()) return `key:${key.trim()}`
  const firstUser = items.find((item) => item && typeof item === 'object' && item.role === 'user')
  if (firstUser) return `first:${hashValue(firstUser)}`
  return `instr:${hashValue(body.instructions || '')}`
}

function deriveTurnIdentity(items) {
  let userCount = 0
  let lastUser = null
  for (const item of items) {
    if (item && typeof item === 'object' && item.role === 'user') {
      userCount += 1
      lastUser = item
    }
  }
  if (!lastUser) return null
  return hashValue([userCount, lastUser])
}

function validateLedger(state, items) {
  for (let i = 0; i < state.ledger.length; i += 1) {
    const entry = state.ledger[i]
    if (entry.span > items.length || hashValue(items.slice(0, entry.span)) !== entry.prefixHash) {
      state.ledger.splice(i)
      state.modeKnown = false
      state.budgetKnown = false
      state.modeHash = null
      state.budgetInstrHash = null
      state.budgetDeadlineHash = null
      return
    }
  }
}

function modeUpdate(state, instructionsText) {
  const currentHash = instructionsText ? hashValue(instructionsText) : null
  if (state.modeKnown && state.modeHash === currentHash) return null
  const previousHad = state.modeKnown && state.modeHash !== null
  state.modeKnown = true
  state.modeHash = currentHash
  if (!instructionsText) return null
  const body = previousHad
    ? `These persistent-mode instructions replace all previously provided persistent-mode instructions.\n\n${instructionsText}`
    : instructionsText
  return `<persistent_mode>\n${body}\n</persistent_mode>`
}

function budgetUpdate(state, budget, nowSeconds) {
  if (!budget) return null
  if (state.turnStart === null) state.turnStart = nowSeconds
  const refresh = budget.refresh_interval_seconds
  let start = refresh && state.renewal !== null ? state.renewal : state.turnStart
  if (refresh && nowSeconds - start >= refresh) {
    state.renewal = nowSeconds
    start = nowSeconds
  }
  const deadline = formatDeadlineUtc(start + Number(budget.budget_seconds))
  const message = budget.deadline_template.replace('{{ deadline }}', deadline)
  const instrHash = hashValue([state.turnId, budget.instructions])
  const deadlineHash = hashValue(message)
  const previousKnown = state.budgetKnown
  if (previousKnown && state.budgetInstrHash === instrHash && state.budgetDeadlineHash === deadlineHash) {
    return null
  }
  const sameInstructions = previousKnown && state.budgetInstrHash === instrHash
  state.budgetKnown = true
  state.budgetInstrHash = instrHash
  state.budgetDeadlineHash = deadlineHash
  if (sameInstructions) {
    return `<developer_instructions>${message} This replaces the previous task deadline.</developer_instructions>`
  }
  return `<developer_instructions>${budget.instructions}</developer_instructions>\n\n${message}`
}

function insertAt(items, anchor, injected) {
  const copy = items.slice()
  copy.splice(anchor, 0, ...injected)
  return copy
}

export function createPersistentStateStore({ maxSessions = 128, ttlMs = 24 * 60 * 60 * 1000 } = {}) {
  const sessions = new Map()

  function prune(nowMs) {
    for (const [k, st] of sessions.entries()) {
      if (nowMs - st.lastSeenMs > ttlMs) sessions.delete(k)
    }
    while (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value
      if (oldest === undefined) break
      sessions.delete(oldest)
    }
  }

  function getOrCreate(key, nowMs) {
    prune(nowMs)
    let st = sessions.get(key)
    if (!st) {
      st = {
        modeKnown: false,
        modeHash: null,
        budgetKnown: false,
        budgetInstrHash: null,
        budgetDeadlineHash: null,
        turnId: null,
        turnStart: null,
        renewal: null,
        ledger: [],
        lastSeenMs: nowMs,
      }
      sessions.set(key, st)
    } else {
      sessions.delete(key)
      st.lastSeenMs = nowMs
      sessions.set(key, st)
    }
    return st
  }

  return { getOrCreate, size: () => sessions.size }
}

/**
 * Rewrite an OpenAI/Codex Responses API request body into a ChatGPT/Codex subscription
 * Persistent-mode request targeting Magpie's `/backend-api/codex/responses` endpoint.
 */
export function rewritePersistentRequest(rawBody, {
  modelMap,
  catalogReader,
  stateStore,
  nowMs = Date.now(),
}) {
  if (!rawBody || typeof rawBody !== 'object') {
    throw new Error('Request body must be a JSON object')
  }
  const upstreamModel = resolveUpstreamModel(rawBody.model, modelMap)
  if (!upstreamModel) {
    throw new Error(`Unknown codex-persistent model: ${String(rawBody.model || '')}`)
  }

  const body = structuredClone(rawBody)
  body.model = upstreamModel

  // Codex rust-v0.177.3 maps local Persistent to wire reasoning.effort = "disabled".
  const prevReasoning = body.reasoning && typeof body.reasoning === 'object' ? body.reasoning : {}
  const summary = typeof prevReasoning.summary === 'string' && prevReasoning.summary ? prevReasoning.summary : 'auto'
  body.reasoning = { effort: 'disabled', summary }

  // Codex /backend-api/codex/responses requires store=false and a non-empty instructions field.
  body.store = false
  if (typeof body.instructions !== 'string' || !body.instructions.trim()) {
    body.instructions = 'You are a helpful assistant.'
  }

  const originalItems = normalizeInput(body.input)
  const sessionKey = deriveSessionKey(body, originalItems)
  const state = stateStore.getOrCreate(sessionKey, nowMs)

  // Validate ledger against the raw (pre-injection) transcript.
  validateLedger(state, originalItems)

  const turnId = deriveTurnIdentity(originalItems)
  if (turnId !== null && turnId !== state.turnId) {
    state.turnId = turnId
    state.turnStart = nowMs / 1000
    state.renewal = null
  }

  const catalog = catalogReader ? catalogReader.get(upstreamModel) : { instructions: null, budget: null }
  const modeInstructions =
    catalog.instructions === ''
      ? ''
      : typeof catalog.instructions === 'string'
        ? catalog.instructions
        : BUNDLED_PERSISTENT_INSTRUCTIONS
  const budget = catalog.budget || BUNDLED_TURN_BUDGET

  const newTexts = []
  const modeText = modeUpdate(state, modeInstructions)
  if (modeText) newTexts.push(modeText)
  const budgetText = budgetUpdate(state, budget, nowMs / 1000)
  if (budgetText) newTexts.push(budgetText)

  if (newTexts.length > 0) {
    // Anchor right before the last user item (or at the end if none) so the existing prefix stays cache-stable.
    let anchor = originalItems.length
    for (let i = originalItems.length - 1; i >= 0; i -= 1) {
      if (originalItems[i] && typeof originalItems[i] === 'object' && originalItems[i].role === 'user') {
        anchor = i
        break
      }
    }
    const span = Math.min(originalItems.length, anchor + 1)
    state.ledger.push({
      anchor,
      span,
      prefixHash: hashValue(originalItems.slice(0, span)),
      items: newTexts.map(developerItem),
    })
  }

  let outItems = originalItems
  let offset = 0
  for (const entry of state.ledger) {
    outItems = insertAt(outItems, entry.anchor + offset, entry.items)
    offset += entry.items.length
  }
  body.input = outItems
  return body
}

export function buildUpstreamHeaders(incomingHeaders, apiKey) {
  const out = new Headers()
  const drop = new Set([
    'host',
    'content-length',
    'content-encoding',
    'transfer-encoding',
    'connection',
    'authorization',
  ])
  if (incomingHeaders) {
    const entries =
      incomingHeaders instanceof Headers
        ? incomingHeaders.entries()
        : Object.entries(incomingHeaders)
    for (const [k, v] of entries) {
      const lower = k.toLowerCase()
      if (drop.has(lower) || lower.startsWith('x-magpie-')) continue
      out.set(k, String(v))
    }
  }
  out.set('Authorization', `Bearer ${apiKey}`)
  out.set('Content-Type', 'application/json')
  if (!out.has('Accept')) out.set('Accept', 'text/event-stream')
  return out
}
