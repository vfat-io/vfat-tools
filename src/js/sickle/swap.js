/**
 * Swap routes for locally built Sickle actions
 *
 * Quotes come from the KyberSwap aggregator through our proxy (server/proxy.mjs /api/swap-quote),
 * never from quote.vfat.io. Sickle only executes swaps through routers its ConnectorRegistry
 * whitelists, so a route is rejected unless it targets the whitelisted KyberSwap router.
 */

import { encodeAbiParameters, zeroAddress } from 'viem'

export const NATIVE_TOKEN = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'

/** Slippage the quote API uses for these actions (0.5%). */
export const DEFAULT_SLIPPAGE_BPS = 50

// The quote API's default price impact limit (DEFAULT_PRICE_IMPACT_LIMIT_PCT).
const MAX_PRICE_IMPACT_PCT = 90
const SWAP_QUOTE_TIMEOUT_MS = 20000

// KyberSwap MetaAggregationRouterV2, the same address on every chain.
const KYBER_ROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5'

/**
 * Chains whose Sickle ConnectorRegistry whitelists the KyberSwap router (hasConnector, checked
 * 2026-10-21) and that KyberSwap serves. Must match KYBER_CHAINS in server/proxy.mjs.
 */
const KYBER_CHAINS = new Set([1, 10, 56, 130, 137, 143, 146, 999, 4663, 8453, 9745, 42161, 42793, 43114, 59144])

const AGGREGATOR_EXTRA_DATA_ABI = [{ type: 'tuple', components: [{ name: 'data', type: 'bytes' }] }]

/**
 * Whether swaps can be routed without the quote API on this chain
 * @param {number} chainId - Chain ID
 * @returns {boolean}
 */
export function canSwapLocally(chainId) {
  return KYBER_CHAINS.has(Number(chainId))
}

/**
 * Quote one swap executed by the Sickle (sender and recipient)
 * @param {Object} params - { chainId, tokenIn, tokenOut, amountIn (bigint), sender, slippageBps, excludedPools (pool addresses the route must avoid) }
 * @returns {Promise<Object>} { router, tokenIn, tokenOut, amountIn, amountOut, minAmountOut (bigints), amountInUsd, amountOutUsd, data, hops }
 */
export async function quoteSwap({ chainId, tokenIn, tokenOut, amountIn, sender, slippageBps = DEFAULT_SLIPPAGE_BPS, excludedPools = [] }) {
  if (!canSwapLocally(chainId)) throw new Error(`No whitelisted swap aggregator for chain ${chainId}`)

  const query = new URLSearchParams({
    chainid: String(Number(chainId)),
    tokenIn,
    tokenOut,
    amountIn: amountIn.toString(),
    sender,
    slippageBps: String(slippageBps),
  })
  if (excludedPools.length > 0) query.set('excludedPools', excludedPools.join(','))
  const quote = await fetchFromProxy(query)

  const hops = []
  for (const h of quote.hops || []) {
    if (!h || h.pool == null || h.tokenIn == null || h.swapAmount == null) continue
    try {
      hops.push({ pool: String(h.pool).toLowerCase(), tokenIn: String(h.tokenIn).toLowerCase(), swapAmount: BigInt(h.swapAmount) })
    } catch {
      // Ignore malformed hop metadata rather than aborting a valid quote.
    }
  }

  const route = {
    router: String(quote.router).toLowerCase(),
    tokenIn: String(quote.tokenIn).toLowerCase(),
    tokenOut: String(quote.tokenOut).toLowerCase(),
    amountIn: BigInt(quote.amountIn),
    amountOut: BigInt(quote.amountOut),
    minAmountOut: BigInt(quote.minAmountOut),
    amountInUsd: quote.amountInUsd,
    amountOutUsd: quote.amountOutUsd,
    data: quote.data,
    // The pools the route swaps through and how much each takes (to model the price impact on a position's own pool).
    hops,
  }

  if (route.amountOut <= 0n) throw Object.assign(new Error('Swap route returned zero output amount'), { code: 'ZERO_OUTPUT', unswappable: true })
  if (route.router !== KYBER_ROUTER) throw Object.assign(new Error(`Swap route uses a router Sickle does not whitelist: ${route.router}`), { unswappable: true })
  if (route.tokenIn !== tokenIn.toLowerCase() || route.tokenOut !== tokenOut.toLowerCase() || route.amountIn !== BigInt(amountIn)) {
    throw new Error('Swap route does not match the requested swap')
  }
  if (typeof route.amountInUsd === 'number' && route.amountInUsd > 0 && typeof route.amountOutUsd === 'number' && Number.isFinite(route.amountOutUsd)
    && (route.amountInUsd - route.amountOutUsd) / route.amountInUsd * 100 > MAX_PRICE_IMPACT_PCT) {
    // Flagged so a caller can tell a dust swap (aggregators return nonsense for those) from a real one.
    throw Object.assign(new Error(`Swap price impact too high: $${route.amountInUsd} in, $${route.amountOutUsd} out`), { priceImpactTooHigh: true, amountInUsd: route.amountInUsd })
  }
  return route
}

/**
 * USD value of an amount too small for the aggregator to route: quotes 1000x, 1e6x and 1e9x larger amounts
 * (a quote doesn't need the balance) and scales the value back down.
 * @param {Object} params - as quoteSwap
 * @returns {Promise<number|null>} null when no size could be priced
 */
export async function dustValueUsd(params) {
  for (const factor of [1_000n, 1_000_000n, 1_000_000_000n]) {
    try {
      const route = await quoteSwap({ ...params, amountIn: params.amountIn * factor })
      if (route.amountInUsd > 0) return route.amountInUsd / Number(factor)
    } catch (e) {
      // Too small still, or priced absurdly (price impact): try the next size.
    }
  }
  return null
}

/**
 * NftFarmStrategy SwapParams for a quoted route. The AggregatorConnector forwards extraData.data to the router.
 * @param {Object} route - From quoteSwap
 * @returns {Object} SwapParams
 */
export function swapParams(route) {
  return {
    tokenApproval: route.router,
    router: route.router,
    amountIn: route.amountIn,
    desiredAmountOut: route.amountOut,
    minAmountOut: route.minAmountOut,
    tokenIn: route.tokenIn === NATIVE_TOKEN ? zeroAddress : route.tokenIn,
    tokenOut: route.tokenOut === NATIVE_TOKEN ? zeroAddress : route.tokenOut,
    extraData: encodeAbiParameters(AGGREGATOR_EXTRA_DATA_ABI, [{ data: route.data }]),
  }
}

/**
 * URLs of one of our proxy's routes, in the order to try them. Same shape as the other proxy routes: in local dev
 * prefer a locally running proxy, then vfat.tools.
 * @param {string} route - Route name under /api/ (e.g. 'swap-quote')
 * @returns {string[]}
 */
export function proxyBases(route = 'swap-quote') {
  const hostname = (typeof window !== 'undefined' && window?.location?.hostname) || ''
  if (['localhost', '127.0.0.1', '0.0.0.0'].includes(hostname.toLowerCase())) {
    const protocol = window.location.protocol || 'http:'
    return [`${protocol}//${hostname}:8787/api/${route}`, `https://vfat.tools/api/${route}`]
  }
  return [`/api/${route}`]
}

/**
 * What the proxy's error answer says about a swap: `code` (its own, or inferred from the message by an older proxy), `transient` (the
 * service failed, the swap may exist: try again) and `unswappable` (the aggregator says it can't be swapped: no route, zero output).
 * Anything else (a bad request) is neither and stays an error.
 */
function classifyProxyError(status, body) {
  const message = String(body.error || '')
  let code = body.code
  if (!code && /^No swap route/.test(message)) code = 'NO_ROUTE'
  if (!code && /zero output amount|output amount is too small/i.test(message)) code = 'ZERO_OUTPUT'
  if (!code && /Swap service is busy/.test(message)) code = 'BUSY'
  const transient = code === 'BUSY' || code === 'BUILD_FAILED' || (!code && (status === 429 || status >= 500))
  // A build that fails on a too-small output is the aggregator's verdict on the swap, not a hiccup.
  const tooSmall = code === 'BUILD_FAILED' && /output amount is too small|zero output/i.test(message)
  if (tooSmall) return { code: 'ZERO_OUTPUT', unswappable: true }
  return { code, transient, unswappable: code === 'NO_ROUTE' || code === 'ZERO_OUTPUT' }
}

/** Whether a failed quote is the aggregator's verdict that the swap can't be done (no route, zero output, price impact, router not whitelisted). */
export const isUnswappable = e => !!e && (e.unswappable === true || e.priceImpactTooHigh === true || e.code === 'NO_ROUTE' || e.code === 'ZERO_OUTPUT')

/** Whether a failed quote is a service failure (busy, timeout, network, unparsable answer): nothing is known about the swap, so the action must be retried. */
export const isTransientSwapError = e => !!e && e.transient === true

async function fetchFromProxy(query, timeoutMs = SWAP_QUOTE_TIMEOUT_MS) {
  let lastError
  for (const base of proxyBases()) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
    try {
      const resp = await fetch(`${base}?${query}`, {
        headers: { accept: 'application/json' },
        ...(controller ? { signal: controller.signal } : {}),
      })
      const body = await resp.json().catch(() => null)
      if (resp.ok && body?.data) return body
      // A 4xx/502 answer is the proxy's verdict on this swap; another base would give the same.
      if (body?.error) {
        const verdict = classifyProxyError(resp.status, body)
        throw Object.assign(new Error(`Swap quote failed: ${body.error}${verdict.transient && !/try again/i.test(body.error) ? ', please try again' : ''}`), { final: true, ...verdict })
      }
      // No verdict at all (HTML from a gateway, an unparsable answer, an error status): the swap may well exist, so it is a transient failure.
      lastError = Object.assign(new Error(`Swap quote failed (${resp.status}), please try again`), { transient: true })
    } catch (e) {
      if (e?.final) throw e
      // A timeout or a network error says nothing about the swap either.
      lastError = Object.assign(e?.name === 'AbortError' ? new Error('Swap quote request timed out, please try again') : new Error(`Swap quote failed (${e?.message || e}), please try again`), { transient: true })
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  throw lastError
}
