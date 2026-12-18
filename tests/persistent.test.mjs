import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  FALLBACK_MODEL_MAP,
  aliasForUpstreamSlug,
  buildModelMap,
  buildUpstreamHeaders,
  createCatalogReader,
  createPersistentStateStore,
  resolveModelLimits,
  rewritePersistentRequest,
} from '../lib/persistent.mjs'

function makeCatalog(overrides = {}) {
  return {
    get(model) {
      return (
        overrides[model] || {
          slug: model,
          persistent: true,
          instructions: null,
          budget: {
            budget_seconds: 86400,
            refresh_interval_seconds: 3600,
            deadline_template: 'The task deadline is {{ deadline }}.',
            instructions: 'Be extremely persistent.',
          },
        }
      )
    },
    listPersistentSlugs() {
      return Object.keys(overrides)
    },
  }
}

test('derives clean aliases from Codex catalog slugs', () => {
  assert.equal(aliasForUpstreamSlug('codex/gpt-6.3-astra'), 'gpt-6.3-astra')
  assert.equal(aliasForUpstreamSlug('office/codex/gpt-6.3-astra'), 'office-gpt-6.3-astra')
  assert.equal(aliasForUpstreamSlug('gpt-6.3-astra'), 'gpt-6.3-astra')
})

test('auto-discovers persistent models from catalog and merges explicit options', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'magpie-codex-persistent-'))
  try {
    const catalogFile = path.join(tmpDir, 'models.json')
    writeFileSync(
      catalogFile,
      JSON.stringify({
        models: [
          {
            slug: 'codex/gpt-6.3-astra',
            context_window: 872000,
            supported_reasoning_levels: [{ effort: 'high' }, { effort: 'persistent' }],
            model_messages: {
              persistent_turn_budget: {
                budget_seconds: 86400,
                refresh_interval_seconds: 3600,
                deadline_template: 'The task deadline is {{ deadline }}.',
                instructions: 'Stay on task.',
              },
            },
          },
          {
            slug: 'node-b/codex/gpt-6.3-astra',
            context_window: 922000,
            max_output_tokens: 64000,
            supported_reasoning_levels: ['low', 'persistent'],
          },
          {
            slug: 'codex-persistent/gpt-6.3-astra',
            context_window: 1000000,
            supported_reasoning_levels: ['high', 'persistent'],
          },
          {
            slug: 'codex/gpt-6.2-sol',
            supported_reasoning_levels: ['low', 'high'],
          },
          {
            slug: 'other-vendor/glm-5.4',
            supported_reasoning_levels: ['high', 'persistent'],
          },
        ],
      }),
    )

    const reader = createCatalogReader(catalogFile)
    const discovered = buildModelMap({}, reader)
    assert.deepEqual(discovered, {
      'gpt-6.3-astra': 'codex/gpt-6.3-astra',
      'node-b-gpt-6.3-astra': 'node-b/codex/gpt-6.3-astra',
    })
    assert.deepEqual(resolveModelLimits('codex/gpt-6.3-astra', reader), {
      context: 872000,
      output: DEFAULT_MAX_OUTPUT_TOKENS,
    })
    assert.deepEqual(resolveModelLimits('node-b/codex/gpt-6.3-astra', reader), {
      context: 922000,
      output: 64000,
    })
    assert.deepEqual(resolveModelLimits('missing/gpt-6.3-astra', reader), {
      context: DEFAULT_CONTEXT_WINDOW,
      output: DEFAULT_MAX_OUTPUT_TOKENS,
    })

    const withOverride = buildModelMap({ models: { custom: 'team/codex/gpt-6.3-astra' } }, reader)
    assert.equal(withOverride.custom, 'team/codex/gpt-6.3-astra')
    assert.equal(withOverride['gpt-6.3-astra'], 'codex/gpt-6.3-astra')

    const fallback = buildModelMap({ autoDiscover: false }, reader)
    assert.deepEqual(fallback, FALLBACK_MODEL_MAP)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('rewrites model, forces effort=disabled, and injects persistent mode + budget once per turn', () => {
  const store = createPersistentStateStore()
  const catalog = makeCatalog()
  const modelMap = { 'gpt-6.3-astra': 'codex/gpt-6.3-astra' }
  const t0 = Date.UTC(2026, 11, 17, 6, 0, 0)

  const req1 = {
    model: 'codex-persistent/gpt-6.3-astra',
    prompt_cache_key: 'sess-1',
    instructions: 'System prompt.',
    reasoning: { effort: 'high', summary: 'detailed' },
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Build feature X' }] }],
  }

  const out1 = rewritePersistentRequest(req1, {
    modelMap,
    catalogReader: catalog,
    stateStore: store,
    nowMs: t0,
  })

  assert.equal(out1.model, 'codex/gpt-6.3-astra')
  assert.deepEqual(out1.reasoning, { effort: 'disabled', summary: 'detailed' })
  assert.equal(out1.store, false)
  assert.equal(out1.input.length, 3)
  assert.equal(out1.input[0].role, 'developer')
  assert.match(out1.input[0].content[0].text, /<persistent_mode>/)
  assert.equal(out1.input[1].role, 'developer')
  assert.match(out1.input[1].content[0].text, /2026-12-18 06:00:00 UTC/)
  assert.equal(out1.input[2].role, 'user')

  const req2 = {
    ...req1,
    input: [
      ...req1.input,
      { type: 'function_call', call_id: 'c1', name: 'ls', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: 'ok' },
    ],
  }
  const out2 = rewritePersistentRequest(req2, {
    modelMap,
    catalogReader: catalog,
    stateStore: store,
    nowMs: t0 + 120_000,
  })

  assert.equal(out2.input.length, 5)
  assert.deepEqual(out2.input.slice(0, 3), out1.input)
})

test('renews deadline after refresh_interval_seconds without mutating earlier prefix', () => {
  const store = createPersistentStateStore()
  const catalog = makeCatalog()
  const modelMap = { 'gpt-6.3-astra': 'codex/gpt-6.3-astra' }
  const t0 = Date.UTC(2026, 11, 17, 6, 0, 0)

  const baseInput = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Long task' }] }]
  const out1 = rewritePersistentRequest(
    { model: 'gpt-6.3-astra', prompt_cache_key: 'sess-renew', input: baseInput },
    { modelMap, catalogReader: catalog, stateStore: store, nowMs: t0 },
  )

  const out2 = rewritePersistentRequest(
    {
      model: 'gpt-6.3-astra',
      prompt_cache_key: 'sess-renew',
      input: [...baseInput, { type: 'function_call_output', call_id: 'c1', output: 'step 1' }],
    },
    { modelMap, catalogReader: catalog, stateStore: store, nowMs: t0 + 3601_000 },
  )

  assert.equal(out2.input.length, 5)
  assert.deepEqual(out2.input.slice(0, 2), out1.input.slice(0, 2))
  assert.match(out2.input[2].content[0].text, /This replaces the previous task deadline/)
})

test('resets ledger cleanly when prefix changes (compaction)', () => {
  const store = createPersistentStateStore()
  const catalog = makeCatalog()
  const modelMap = { 'node-b-gpt-6.3-astra': 'node-b/codex/gpt-6.3-astra' }
  const t0 = Date.UTC(2026, 11, 17, 6, 0, 0)

  rewritePersistentRequest(
    {
      model: 'node-b-gpt-6.3-astra',
      prompt_cache_key: 'sess-compact',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Original' }] }],
    },
    { modelMap, catalogReader: catalog, stateStore: store, nowMs: t0 },
  )

  const compacted = rewritePersistentRequest(
    {
      model: 'node-b-gpt-6.3-astra',
      prompt_cache_key: 'sess-compact',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Compacted summary' }] }],
    },
    { modelMap, catalogReader: catalog, stateStore: store, nowMs: t0 + 60_000 },
  )

  assert.equal(compacted.model, 'node-b/codex/gpt-6.3-astra')
  assert.equal(compacted.input.length, 3)
  assert.match(compacted.input[0].content[0].text, /<persistent_mode>/)
})

test('strips hop-by-hop and internal x-magpie headers and injects bearer auth', () => {
  const h = buildUpstreamHeaders(
    {
      Host: '127.0.0.1:3425',
      'Content-Length': '999',
      'X-Magpie-Caller-Agent': 'hermes',
      'OpenAI-Beta': 'responses=experimental',
    },
    'magpie',
  )
  assert.equal(h.get('authorization'), 'Bearer magpie')
  assert.equal(h.get('host'), null)
  assert.equal(h.get('content-length'), null)
  assert.equal(h.get('x-magpie-caller-agent'), null)
  assert.equal(h.get('openai-beta'), 'responses=experimental')
})
