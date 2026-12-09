import http from 'node:http'
import path from 'node:path'
import { URL, fileURLToPath } from 'node:url'

// NOTE: This server intentionally relies on environment variables provided via
// `process.env` (e.g. systemd EnvironmentFile=...).
// No .env parsing/loading happens in this file.

// Minimal Etherscan v2 proxy.
// - Keeps ETHERSCAN_API_KEY on the server
// - Avoids shipping it to the browser bundle
// - Validates allowed module/action to avoid becoming an open proxy

const PORT = Number(process.env.PORT || 8787)
const HOST = process.env.HOST || '127.0.0.1'

const ETHERSCAN_V2_API_URL = 'https://api.etherscan.io/v2/api'
// Snowtrace uses an Etherscan-like API for Avalanche.
// Docs link (may be behind JS/WAF): https://snowtrace.io/documentation/api/etherscan-like/accounts
// Default upstream base for the Etherscan-like endpoint:
//   https://api.snowtrace.io/api
const DEFAULT_SNOWTRACE_API_URL = 'https://api.snowtrace.io/api'

// chainId -> Alchemy network subdomain. Only these chains are proxied.
const ALCHEMY_NETWORKS = new Map([
  ['1', 'eth-mainnet'],
  ['10', 'opt-mainnet'],
  ['56', 'bnb-mainnet'],
  ['130', 'unichain-mainnet'],
  ['137', 'polygon-mainnet'],
  ['8453', 'base-mainnet'],
  ['42161', 'arb-mainnet'],
  ['43114', 'avax-mainnet'],
])

// Upper bound on Alchemy pages per request (100 NFTs each), so one call can't fan out.
const ALCHEMY_MAX_PAGES = 10

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/u
const CHAIN_ID_RE = /^(?:[1-9][0-9]{0,18}|0x[1-9a-fA-F][0-9a-fA-F]{0,15})$/u
const NON_NEG_INT_RE = /^[0-9]{1,18}$/u

// KyberSwap aggregator, for Sickle swaps built in the browser (src/js/sickle/swap.js).
// chainId -> KyberSwap chain slug. Only chains whose Sickle ConnectorRegistry whitelists
// the KyberSwap router, and that KyberSwap serves, are proxied.
const KYBER_API_URL = 'https://aggregator-api.kyberswap.com'
const KYBER_CHAINS = new Map([
  ['1', 'ethereum'],
  ['10', 'optimism'],
  ['56', 'bsc'],
  ['130', 'unichain'],
  ['137', 'polygon'],
  ['143', 'monad'],
  ['146', 'sonic'],
  ['999', 'hyperevm'],
  ['4663', 'robinhood'],
  ['8453', 'base'],
  ['9745', 'plasma'],
  ['42161', 'arbitrum'],
  ['42793', 'etherlink'],
  ['43114', 'avalanche'],
  ['59144', 'linea'],
])
const UINT_RE = /^[1-9][0-9]{0,76}$/u
// Slippage tolerance in basis points; the quote API uses 50 (0.5%).
const MAX_SLIPPAGE_BPS = 500
const DEFAULT_UPSTREAM_TIMEOUT_MS = 15000

const ALLOWED = new Set([
  // What we currently need for base_uniswap_v4.js
  'account:tokennfttx',
])

export function parseUsdAmount(value, available) {
  if (available === false || value == null || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return null
  return available === true ? n : (n > 0 ? n : null)
}

function sendJson(res, statusCode, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function sendJsonText(res, statusCode, text) {
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(text)
}

function isAvaxChainId(chainid) {
  // normalize: allow "43114" or "0xa86a" etc
  const s = String(chainid).trim().toLowerCase()
  if (s === '43114') return true
  if (s.startsWith('0x')) {
    try {
      return parseInt(s, 16) === 43114
    } catch {
      return false
    }
  }
  return false
}

function isTimeoutOrAbortError(err) {
  return err?.name === 'TimeoutError' || err?.name === 'AbortError'
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }))
  }
  let onAbort
  const abortPromise = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  promise.catch(() => {})
  return Promise.race([promise, abortPromise]).finally(() => {
    signal.removeEventListener('abort', onAbort)
  })
}

export function createProxyHandler(options = {}) {
  const env = options.env || process.env
  const fetchImpl = options.fetch || fetch
  const upstreamTimeoutMs = Number(options.upstreamTimeoutMs || env.UPSTREAM_TIMEOUT_MS || DEFAULT_UPSTREAM_TIMEOUT_MS)

  const snowtraceApiUrl = env.SNOWTRACE_API_URL || DEFAULT_SNOWTRACE_API_URL
  const etherscanApiKey = env.ETHERSCAN_API_KEY || ''
  const snowtraceApiKey = env.SNOWTRACE_API_KEY || ''
  const positionsApiUrl = env.POSITIONS_API_URL || ''
  const positionsApiKey = env.POSITIONS_API_KEY || ''
  const alchemyApiKey = env.ALCHEMY_API_KEY || ''
  const kyberClientId = env.KYBER_CLIENT_ID || 'vfat-tools'

  async function fetchUpstream(clientAbort, targetUrl, init = {}, readMode = 'json') {
    if (clientAbort.signal.aborted) {
      throw clientAbort.signal.reason || Object.assign(new Error('Client disconnected'), { name: 'AbortError' })
    }
    const timeoutController = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      const err = new Error('Upstream request timed out')
      err.name = 'TimeoutError'
      timeoutController.abort(err)
    }, upstreamTimeoutMs)
    const signal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([clientAbort.signal, timeoutController.signal])
      : timeoutController.signal
    try {
      const resp = await raceWithSignal(fetchImpl(targetUrl, { ...init, signal }), signal)
      if (readMode === 'text') {
        const text = await raceWithSignal(resp.text(), signal)
        return { resp, text }
      }
      if (typeof resp.text === 'function') {
        const text = await raceWithSignal(resp.text(), signal)
        let json = null
        try {
          json = JSON.parse(text)
        } catch {}
        return { resp, text, json }
      }
      const json = await raceWithSignal(resp.json(), signal).catch(() => null)
      return { resp, json }
    } catch (e) {
      if (timedOut) {
        const err = new Error('Upstream request timed out')
        err.name = 'TimeoutError'
        throw err
      }
      throw e
    } finally {
      clearTimeout(timer)
    }
  }

  return async function handleRequest(req, res) {
    const clientAbort = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) {
        clientAbort.abort(Object.assign(new Error('Client disconnected'), { name: 'AbortError' }))
      }
    }
    res.once('close', onClose)
    try {
      // Basic CORS for same-origin setups; adjust if you need cross-origin.
      res.setHeader('access-control-allow-origin', '*')
      res.setHeader('access-control-allow-methods', 'GET, OPTIONS')
      res.setHeader('access-control-allow-headers', 'content-type')

      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        res.end()
        return
      }

      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' })
        return
      }

      let url
      try {
        url = new URL(req.url || '/', 'http://localhost')
      } catch {
        sendJson(res, 400, { error: 'Invalid request URL' })
        return
      }

      // Health check
      if (url.pathname === '/healthz') {
        sendJson(res, 200, { ok: true })
        return
      }

      // Position lookup, used as the last automatic tier of the v4 NFT lookup on
      // chains the Etherscan plan does not cover.
      // Example:
      //   /api/positions?address=0x...
      if (url.pathname === '/api/positions') {
        if (!positionsApiUrl) {
          sendJson(res, 501, { error: 'Position lookup is not configured on this proxy' })
          return
        }

        // Missing and malformed are both the caller's fault, so answer 400 rather
        // than letting a thrown required-param error surface as a 500.
        const address = url.searchParams.get('address') || ''
        if (!ADDRESS_RE.test(address)) {
          sendJson(res, 400, { error: 'address must be a 0x-prefixed 20-byte address' })
          return
        }

        const upstream = new URL(positionsApiUrl)
        upstream.searchParams.set('addresses', address)

        const headers = { accept: 'application/json' }
        if (positionsApiKey) headers.authorization = `Bearer ${positionsApiKey}`

        const { resp: upstreamResp, text } = await fetchUpstream(
          clientAbort,
          upstream.toString(),
          { method: 'GET', headers },
          'text'
        )
        try {
          JSON.parse(text)
        } catch {
          sendJson(res, 502, { error: `Position upstream returned non-JSON response (${upstreamResp.status})` })
          return
        }

        sendJsonText(res, upstreamResp.status, text)
        return
      }

      // NFT ids an owner holds in one collection, via Alchemy's NFT API.
      // Used as the first tier of the v4 NFT lookup.
      // Example:
      //   /api/nfts?chainid=8453&owner=0x...&contract=0x...
      // Response: { ids: ["123", ...] }
      if (url.pathname === '/api/nfts') {
        if (!alchemyApiKey) {
          sendJson(res, 501, { error: 'NFT lookup is not configured on this proxy' })
          return
        }

        const chainid = String(url.searchParams.get('chainid') || '').trim()
        const network = ALCHEMY_NETWORKS.get(chainid)
        if (!network) {
          sendJson(res, 400, { error: `Unsupported chainid: ${chainid}` })
          return
        }

        const owner = url.searchParams.get('owner') || ''
        const contract = url.searchParams.get('contract') || ''
        if (!ADDRESS_RE.test(owner) || !ADDRESS_RE.test(contract)) {
          sendJson(res, 400, { error: 'owner and contract must be 0x-prefixed 20-byte addresses' })
          return
        }

        const ids = []
        let pageKey = null
        for (let page = 0; page < ALCHEMY_MAX_PAGES; page++) {
          const upstream = new URL(`https://${network}.g.alchemy.com/nft/v3/${alchemyApiKey}/getNFTsForOwner`)
          upstream.searchParams.set('owner', owner)
          upstream.searchParams.append('contractAddresses[]', contract)
          upstream.searchParams.set('withMetadata', 'false')
          upstream.searchParams.set('pageSize', '100')
          if (pageKey) upstream.searchParams.set('pageKey', pageKey)

          if (clientAbort.signal.aborted || res.destroyed) return
          const { resp: upstreamResp, json: data } = await fetchUpstream(
            clientAbort,
            upstream.toString(),
            { headers: { accept: 'application/json' } },
            'json'
          )
          if (!upstreamResp.ok) {
            // Never echo the upstream URL: it carries the key.
            sendJson(res, 502, { error: `NFT upstream failed (${upstreamResp.status})` })
            return
          }

          if (!data || typeof data !== 'object') {
            sendJson(res, 502, { error: 'NFT upstream returned invalid JSON' })
            return
          }
          for (const nft of data.ownedNfts || []) {
            if (nft?.tokenId != null) ids.push(String(nft.tokenId))
          }

          pageKey = data.pageKey
          if (!pageKey) break
        }

        sendJson(res, 200, { ids })
        return
      }

      // Swap route + calldata for one Sickle swap, via KyberSwap (routes, then route/build).
      // The swap runs from the Sickle, so it is both sender and recipient.
      // Example:
      //   /api/swap-quote?chainid=42161&tokenIn=0x...&tokenOut=0x...&amountIn=1000&sender=0x...&slippageBps=50
      // Response: { aggregator, router, tokenIn, tokenOut, amountIn, amountOut, minAmountOut,
      //             amountInUsd, amountOutUsd, data, hops: [{ pool, tokenIn, tokenOut, swapAmount }] }
      if (url.pathname === '/api/swap-quote') {
        const q = url.searchParams
        const chainid = String(q.get('chainid') || '').trim()
        const slug = KYBER_CHAINS.get(chainid)
        if (!slug) {
          sendJson(res, 400, { error: `Unsupported chainid: ${chainid}` })
          return
        }

        const tokenIn = q.get('tokenIn') || ''
        const tokenOut = q.get('tokenOut') || ''
        const sender = q.get('sender') || ''
        if (![tokenIn, tokenOut, sender].every(a => ADDRESS_RE.test(a)) || tokenIn.toLowerCase() === tokenOut.toLowerCase()) {
          sendJson(res, 400, { error: 'tokenIn, tokenOut and sender must be distinct 0x-prefixed 20-byte addresses' })
          return
        }

        const amountIn = q.get('amountIn') || ''
        if (!UINT_RE.test(amountIn)) {
          sendJson(res, 400, { error: 'amountIn must be a positive integer (raw token units)' })
          return
        }

        const slippageBps = Number(q.get('slippageBps') || 50)
        if (!Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > MAX_SLIPPAGE_BPS) {
          sendJson(res, 400, { error: `slippageBps must be an integer from 1 to ${MAX_SLIPPAGE_BPS}` })
          return
        }

        const headers = { accept: 'application/json', 'x-client-id': kyberClientId }
        // A route can go stale between routes and route/build ("quoted amount is smaller than estimated"),
        // so a failed build re-fetches the routes and builds again, up to 2 extra attempts.
        const routes = new URL(`${KYBER_API_URL}/${slug}/api/v1/routes`)
        routes.searchParams.set('tokenIn', tokenIn)
        routes.searchParams.set('tokenOut', tokenOut)
        routes.searchParams.set('amountIn', amountIn)
        let routeSummary
        let built
        for (let attempt = 0; attempt < 3; attempt++) {
          if (clientAbort.signal.aborted || res.destroyed) return
          const { resp: routesResp, json: routesJson } = await fetchUpstream(
            clientAbort,
            routes.toString(),
            { headers },
            'json'
          )
          routeSummary = routesJson?.data?.routeSummary
          if (!routesResp.ok || !routeSummary) {
            sendJson(res, 502, { error: `No swap route (${routesJson?.message || routesResp.status})` })
            return
          }

          if (clientAbort.signal.aborted || res.destroyed) return
          const { resp: buildResp, json: buildJson } = await fetchUpstream(
            clientAbort,
            `${KYBER_API_URL}/${slug}/api/v1/route/build`,
            {
              method: 'POST',
              headers: { ...headers, 'content-type': 'application/json' },
              body: JSON.stringify({ routeSummary, sender, recipient: sender, slippageTolerance: slippageBps }),
            },
            'json'
          )
          built = buildJson?.data
          if (buildResp.ok && built?.data && built?.routerAddress) break
          if (attempt === 2) {
            sendJson(res, 502, { error: `Swap build failed (${buildJson?.message || buildResp.status})` })
            return
          }
        }

        let amountOut
        try {
          amountOut = BigInt(routeSummary.amountOut)
        } catch {
          sendJson(res, 502, { error: 'Swap route returned an invalid output amount' })
          return
        }
        if (amountOut <= 0n) {
          sendJson(res, 502, { error: 'Swap route returned zero output amount' })
          return
        }

        sendJson(res, 200, {
          aggregator: 'kyber',
          router: built.routerAddress,
          tokenIn: routeSummary.tokenIn,
          tokenOut: routeSummary.tokenOut,
          amountIn: routeSummary.amountIn,
          amountOut: amountOut.toString(),
          minAmountOut: ((amountOut * BigInt(10000 - slippageBps)) / 10000n).toString(),
          amountInUsd: parseUsdAmount(routeSummary.amountInUsd, routeSummary.tokenInMarketPriceAvailable),
          amountOutUsd: parseUsdAmount(routeSummary.amountOutUsd, routeSummary.tokenOutMarketPriceAvailable),
          data: built.data,
          hops: (routeSummary.route || []).flat().map(h => ({ pool: h.pool, tokenIn: h.tokenIn, tokenOut: h.tokenOut, swapAmount: h.swapAmount })),
        })
        return
      }

      // Main proxy endpoint
      // Example:
      //   /api/etherscan-v2?chainid=8453&module=account&action=tokennfttx&address=...&contractaddress=...
      if (url.pathname !== '/api/etherscan-v2') {
        sendJson(res, 404, { error: 'Not found' })
        return
      }

      const q = url.searchParams

      const chainid = String(q.get('chainid') || '').trim()
      const moduleName = String(q.get('module') || '').trim()
      const action = String(q.get('action') || '').trim()

      if (!chainid || !moduleName || !action) {
        sendJson(res, 400, { error: 'chainid, module and action are required query params' })
        return
      }
      if (!CHAIN_ID_RE.test(chainid)) {
        sendJson(res, 400, { error: `Invalid chainid: ${chainid}` })
        return
      }

      const key = `${moduleName}:${action}`
      if (!ALLOWED.has(key)) {
        sendJson(res, 400, { error: `Unsupported Etherscan call: ${key}` })
        return
      }

      const useSnowtrace = isAvaxChainId(chainid)
      const apiKey = useSnowtrace ? snowtraceApiKey : etherscanApiKey
      if (!apiKey) {
        sendJson(res, 501, { error: 'Explorer lookup is not configured on this proxy' })
        return
      }

      // Validate optional params for tokennfttx before forwarding with server API key.
      const validated = {}
      for (const k of ['contractaddress', 'address']) {
        const v = q.get(k)
        if (v != null && v !== '') {
          if (!ADDRESS_RE.test(v)) {
            sendJson(res, 400, { error: `${k} must be a 0x-prefixed 20-byte address` })
            return
          }
          validated[k] = v
        }
      }
      for (const k of ['page', 'offset', 'startblock', 'endblock']) {
        const v = q.get(k)
        if (v != null && v !== '') {
          if (!NON_NEG_INT_RE.test(v)) {
            sendJson(res, 400, { error: `${k} must be a non-negative integer` })
            return
          }
          validated[k] = v
        }
      }
      const sort = q.get('sort')
      if (sort != null && sort !== '') {
        const normalizedSort = sort.toLowerCase()
        if (normalizedSort !== 'asc' && normalizedSort !== 'desc') {
          sendJson(res, 400, { error: 'sort must be asc or desc' })
          return
        }
        validated.sort = normalizedSort
      }

      // Rebuild URL to upstream and inject server-side key.
      // - AVAX (43114): Snowtrace Etherscan-like
      // - other chains: Etherscan v2
      const upstream = new URL(useSnowtrace ? snowtraceApiUrl : ETHERSCAN_V2_API_URL)

      // Copy through only the params we expect.
      // (This prevents someone using your endpoint as a general-purpose proxy.)
      if (!useSnowtrace) {
        upstream.searchParams.set('chainid', chainid)
      }
      upstream.searchParams.set('module', moduleName)
      upstream.searchParams.set('action', action)
      for (const [k, v] of Object.entries(validated)) {
        upstream.searchParams.set(k, v)
      }
      upstream.searchParams.set('apikey', apiKey)

      const { resp: upstreamResp, text } = await fetchUpstream(
        clientAbort,
        upstream.toString(),
        { method: 'GET', headers: { accept: 'application/json' } },
        'text'
      )
      try {
        JSON.parse(text)
      } catch {
        sendJson(res, 502, { error: `Explorer upstream returned non-JSON response (${upstreamResp.status})` })
        return
      }

      sendJsonText(res, upstreamResp.status, text)
    } catch (e) {
      if (clientAbort.signal.aborted || res.writableEnded || res.destroyed) return
      if (isTimeoutOrAbortError(e)) {
        if (!res.headersSent) sendJson(res, 504, { error: 'Upstream request timed out' })
        else res.destroy()
        return
      }
      console.error('[proxy] request failed:', e?.message || e)
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal proxy error' })
      else res.destroy()
    } finally {
      res.removeListener('close', onClose)
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  if (!process.env.ETHERSCAN_API_KEY) {
    console.warn('[proxy] ETHERSCAN_API_KEY is not set. Non-AVAX requests will fail.')
  }
  if (!process.env.SNOWTRACE_API_KEY) {
    console.warn('[proxy] SNOWTRACE_API_KEY is not set. AVAX (43114) requests will fail.')
  }
  if (!process.env.POSITIONS_API_URL) {
    console.warn('[proxy] POSITIONS_API_URL is not set. /api/positions will report 501.')
  }
  if (!process.env.ALCHEMY_API_KEY) {
    console.warn('[proxy] ALCHEMY_API_KEY is not set. /api/nfts will report 501.')
  }

  const server = http.createServer(createProxyHandler())
  server.listen(PORT, HOST, () => {
    console.log(`[proxy] listening on http://${HOST}:${PORT}`)
  })
}
