import { URL } from 'node:url'

// Minimal Etherscan v2 proxy request handler.
// - Keeps ETHERSCAN_API_KEY on the server
// - Avoids shipping it to the browser bundle
// - Validates allowed module/action to avoid becoming an open proxy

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

// KyberSwap answers 403/429 (x-ratelimit-limit 20 per 10 s) and sometimes 5xx under load; the same call
// succeeds moments later. One swap-quote request may retry at most SWAP_MAX_RETRIES times in total (routes and
// route/build share the budget), waiting at most SWAP_MAX_WAIT_MS in total and SWAP_MAX_DELAY_MS per wait. The
// browser gives up after 20 s (SWAP_QUOTE_TIMEOUT_MS in src/js/sickle/swap.js), so no backoff starts once the
// request is older than SWAP_RETRY_DEADLINE_MS.
const SWAP_MAX_RETRIES = 3
const SWAP_MAX_WAIT_MS = 6000
const SWAP_MAX_DELAY_MS = 3000
const SWAP_BASE_DELAY_MS = 500
const SWAP_RETRY_DEADLINE_MS = 12000
const SWAP_BUSY_MESSAGE = 'Swap service is busy, please try again'

function isTransientStatus(status) {
  return status === 403 || status === 429 || status >= 500
}

// Seconds from retry-after / x-ratelimit-reset-after, as ms; null when absent or not a number.
function upstreamDelayHintMs(resp) {
  for (const name of ['retry-after', 'x-ratelimit-reset-after']) {
    const raw = resp?.headers?.get?.(name)
    if (raw == null || raw.trim() === '') continue
    const v = Number(raw)
    if (Number.isFinite(v) && v >= 0) return v * 1000
  }
  return null
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason || Object.assign(new Error('Client disconnected'), { name: 'AbortError' }))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason || Object.assign(new Error('Client disconnected'), { name: 'AbortError' }))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

// Merkl rewards, for claiming a Sickle's pending Merkl rewards without vfat's backend.
const MERKL_API_URL = 'https://api.merkl.xyz/v4/users'
const MERKL_MAX_BYTES = 2 * 1024 * 1024
const MERKL_CHAIN_ID_RE = /^[1-9][0-9]{0,18}$/u
const MERKL_UINT_RE = /^(?:0|[1-9][0-9]{0,77})$/u
const MERKL_PROOF_RE = /^0x[0-9a-fA-F]{64}$/u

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
  const merklApiKey = env.MERKL_API_KEY || ''
  const sleep = options.sleep || sleepAbortable
  const random = options.random || Math.random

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
      //   /api/swap-quote?chainid=42161&tokenIn=0x...&tokenOut=0x...&amountIn=1000&sender=0x...&slippageBps=50[&excludedPools=0x..,0x..]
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

        // Pools the route must avoid (e.g. the one a rebalance is about to drain): up to 10 pool addresses.
        const excludedPools = (q.get('excludedPools') || '').split(',').filter(Boolean)
        if (excludedPools.length > 10 || !excludedPools.every(a => ADDRESS_RE.test(a))) {
          sendJson(res, 400, { error: 'excludedPools must be up to 10 comma-separated 0x-prefixed 20-byte addresses' })
          return
        }

        const headers = { accept: 'application/json', 'x-client-id': kyberClientId }
        // One call to Kyber, retried while it answers with a transient status (see SWAP_MAX_RETRIES).
        // Returns the last answer; `transient` is set when it is still a transient failure.
        const startedAt = Date.now()
        let retriesLeft = SWAP_MAX_RETRIES
        let waitLeftMs = SWAP_MAX_WAIT_MS
        const kyberCall = async (targetUrl, init) => {
          for (;;) {
            const answer = await fetchUpstream(clientAbort, targetUrl, init, 'json')
            if (!isTransientStatus(answer.resp.status)) return answer
            const hint = upstreamDelayHintMs(answer.resp)
            const backoff = SWAP_BASE_DELAY_MS * 2 ** (SWAP_MAX_RETRIES - retriesLeft)
            const delay = Math.min(
              (hint ?? backoff) + Math.floor(random() * 250),
              SWAP_MAX_DELAY_MS,
              waitLeftMs
            )
            if (retriesLeft <= 0 || delay <= 0 || Date.now() - startedAt + delay > SWAP_RETRY_DEADLINE_MS) {
              return { ...answer, transient: true }
            }
            retriesLeft--
            waitLeftMs -= delay
            await sleep(delay, clientAbort.signal)
          }
        }
        // A route can go stale between routes and route/build ("quoted amount is smaller than estimated"),
        // so a failed build re-fetches the routes and builds again, up to 2 extra attempts.
        const routes = new URL(`${KYBER_API_URL}/${slug}/api/v1/routes`)
        routes.searchParams.set('tokenIn', tokenIn)
        routes.searchParams.set('tokenOut', tokenOut)
        routes.searchParams.set('amountIn', amountIn)
        if (excludedPools.length > 0) routes.searchParams.set('excludedPools', excludedPools.join(','))
        let routeSummary
        let built
        for (let attempt = 0; attempt < 3; attempt++) {
          if (clientAbort.signal.aborted || res.destroyed) return
          const { resp: routesResp, json: routesJson, transient: routesBusy } = await kyberCall(routes.toString(), { headers })
          if (routesBusy) {
            sendJson(res, 503, { error: SWAP_BUSY_MESSAGE, code: 'BUSY' })
            return
          }
          routeSummary = routesJson?.data?.routeSummary
          if (!routesResp.ok || !routeSummary) {
            sendJson(res, 502, { error: `No swap route (${routesJson?.message || routesResp.status})`, code: 'NO_ROUTE' })
            return
          }

          if (clientAbort.signal.aborted || res.destroyed) return
          const { resp: buildResp, json: buildJson, transient: buildBusy } = await kyberCall(
            `${KYBER_API_URL}/${slug}/api/v1/route/build`,
            {
              method: 'POST',
              headers: { ...headers, 'content-type': 'application/json' },
              body: JSON.stringify({ routeSummary, sender, recipient: sender, slippageTolerance: slippageBps }),
            }
          )
          if (buildBusy) {
            sendJson(res, 503, { error: SWAP_BUSY_MESSAGE, code: 'BUSY' })
            return
          }
          built = buildJson?.data
          if (buildResp.ok && built?.data && built?.routerAddress) break
          if (attempt === 2) {
            sendJson(res, 502, { error: `Swap build failed (${buildJson?.message || buildResp.status})`, code: 'BUILD_FAILED' })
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
          sendJson(res, 502, { error: 'Swap route returned zero output amount', code: 'ZERO_OUTPUT' })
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

      // Merkl rewards (merkle claim proofs) of one address on one chain. Read-only, never cached:
      // proofs change whenever Merkl rotates its root.
      // Example:
      //   /api/merkl-rewards?chainid=10&address=0x<sickle>
      // Response: { rewards: [{ token, amount, proofs }] }. `amount` is the CUMULATIVE amount of the
      // merkle leaf (what Distributor.claim takes as `amount`), not the pending part: the contract pays
      // out amount minus what it has already paid. Zero amounts are dropped; upstream order is kept.
      // Any malformed upstream entry fails the whole request with 502.
      if (url.pathname === '/api/merkl-rewards') {
        const q = url.searchParams
        const chainid = String(q.get('chainid') || '').trim()
        // A positive decimal integer that is also one of the Sickle swap chains (KYBER_CHAINS).
        if (!MERKL_CHAIN_ID_RE.test(chainid) || !KYBER_CHAINS.has(chainid)) {
          sendJson(res, 400, { error: `Unsupported chainid: ${chainid}` })
          return
        }
        const address = String(q.get('address') || '')
        if (!ADDRESS_RE.test(address)) {
          sendJson(res, 400, { error: 'address must be a 0x-prefixed 20-byte address' })
          return
        }

        const headers = { accept: 'application/json' }
        if (merklApiKey) headers['x-api-key'] = merklApiKey
        const upstream = new URL(`${MERKL_API_URL}/${address}/rewards`)
        upstream.searchParams.set('chainId', chainid)
        const bad = message => sendJson(res, 502, { error: message })
        let upstreamResp, text, json
        try {
          ;({ resp: upstreamResp, text, json } = await fetchUpstream(
            clientAbort,
            upstream.toString(),
            { method: 'GET', headers },
            'json'
          ))
        } catch (e) {
          // Timeouts and client aborts keep the handler-wide 504 / silent handling.
          if (isTimeoutOrAbortError(e)) throw e
          bad('Merkl upstream unreachable')
          return
        }
        if (!upstreamResp.ok) {
          bad(`Merkl upstream error (${upstreamResp.status})`)
          return
        }
        if ((text || '').length > MERKL_MAX_BYTES || !Array.isArray(json)) {
          bad('Merkl upstream returned an unexpected response')
          return
        }

        const rewards = []
        for (const entry of json) {
          const entryChainId = entry?.chain?.id
          if (entryChainId === undefined || entryChainId === null || !Array.isArray(entry.rewards)) {
            bad('Merkl upstream returned a malformed entry')
            return
          }
          if (String(entryChainId) !== chainid) continue
          for (const r of entry.rewards) {
            const token = r?.token?.address
            const proofs = r?.proofs
            if (
              !ADDRESS_RE.test(token) ||
              typeof r.amount !== 'string' || !MERKL_UINT_RE.test(r.amount) ||
              !Array.isArray(proofs) || !proofs.every(p => typeof p === 'string' && MERKL_PROOF_RE.test(p))
            ) {
              bad('Merkl upstream returned a malformed reward')
              return
            }
            if (BigInt(r.amount) === 0n) continue
            rewards.push({ token, amount: r.amount, proofs })
          }
        }
        sendJson(res, 200, { rewards })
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
