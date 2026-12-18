import {
  DEFAULT_API_KEY,
  DEFAULT_CATALOG_PATH,
  DEFAULT_GATEWAY_URL,
  PROVIDER_ID,
  buildModelMap,
  buildUpstreamHeaders,
  createCatalogReader,
  createPersistentStateStore,
  resolveModelLimits,
  rewritePersistentRequest,
} from './lib/persistent.mjs'

function makeModelDefs(baseUrl, modelMap, catalogReader) {
  const out = {}
  for (const [alias, upstream] of Object.entries(modelMap)) {
    const limit = resolveModelLimits(upstream, catalogReader)
    out[alias] = {
      id: alias,
      name: `${alias} (Persistent -> ${upstream})`,
      limit,
      tool_call: true,
      api: { id: alias, url: baseUrl, npm: '@ai-sdk/openai' },
      capabilities: {
        temperature: false,
        reasoning: true,
        attachment: true,
        toolcall: true,
        input: { text: true, image: true, audio: false, video: false, pdf: false },
        output: { text: true },
        interleaved: false,
      },
    }
  }
  return out
}

async function readRequestBody(input, init) {
  const raw = init?.body
  if (typeof raw === 'string') return raw
  if (raw instanceof Uint8Array) return Buffer.from(raw).toString('utf8')
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8')
  if (input instanceof Request) return await input.clone().text()
  return ''
}

export async function CodexPersistentPlugin(_ctx, options = {}) {
  const gatewayUrl = String(options.gatewayUrl || DEFAULT_GATEWAY_URL).replace(/\/+$/, '')
  const apiKey = String(options.apiKey || DEFAULT_API_KEY)
  const catalogPath = String(options.catalogPath || DEFAULT_CATALOG_PATH)
  const upstreamResponsesUrl = `${gatewayUrl}/backend-api/codex/responses`
  const providerBaseUrl = `${gatewayUrl}/backend-api/codex`
  const catalogReader = createCatalogReader(catalogPath)
  const stateStore = createPersistentStateStore()
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch

  function currentModelMap() {
    return buildModelMap(options, catalogReader)
  }

  async function customFetch(input, init = {}) {
    const method = String(init.method || (input instanceof Request ? input.method : 'POST')).toUpperCase()
    const rawText = await readRequestBody(input, init)
    if (method !== 'POST' || !rawText) {
      return new Response(
        JSON.stringify({
          error: {
            message: `codex-persistent only supports POST Responses API requests (got ${method})`,
            type: 'invalid_request_error',
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      )
    }

    let parsed
    try {
      parsed = JSON.parse(rawText)
    } catch (err) {
      return new Response(
        JSON.stringify({
          error: {
            message: `Invalid JSON body: ${err?.message || err}`,
            type: 'invalid_request_error',
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      )
    }

    let rewritten
    try {
      rewritten = rewritePersistentRequest(parsed, {
        modelMap: currentModelMap(),
        catalogReader,
        stateStore,
      })
    } catch (err) {
      return new Response(
        JSON.stringify({
          error: {
            message: err?.message || String(err),
            type: 'invalid_request_error',
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const headers = buildUpstreamHeaders(init.headers || (input instanceof Request ? input.headers : undefined), apiKey)
    return await fetchImpl(upstreamResponsesUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(rewritten),
      signal: init.signal,
    })
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER_ID] ??= {
        name: 'Codex Persistent',
        npm: '@ai-sdk/openai',
        api: providerBaseUrl,
        passthrough: true,
        models: makeModelDefs(providerBaseUrl, currentModelMap(), catalogReader),
      }
    },

    auth: {
      provider: PROVIDER_ID,
      maxConcurrency: 8,
      methods: [
        {
          type: 'api',
          keyless: true,
          label: 'Local Magpie Codex gateway (no login)',
          labels: {
            zh: '本机 Magpie Codex 网关（免登录）',
            en: 'Local Magpie Codex gateway (no login)',
          },
          authorize: async () => ({
            type: 'success',
            key: apiKey,
            accountId: 'local-magpie',
            metadata: { gatewayUrl },
          }),
        },
      ],
      async loader(getAuth) {
        const auth = await getAuth()
        if (!auth) return {}
        return {
          baseURL: providerBaseUrl,
          apiKey: auth.key || apiKey,
          fetch: customFetch,
        }
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models() {
        return makeModelDefs(providerBaseUrl, currentModelMap(), catalogReader)
      },
    },
  }
}

export default CodexPersistentPlugin
