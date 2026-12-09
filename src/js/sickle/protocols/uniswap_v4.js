// Shared Uniswap v4 helpers used by multiple chain pages.
//
// This module is bundled via `src/js/index.js` and exposed on:
//   window.Sickle.protocols.uniswapV4
//
// The chain page scripts under `src/static/js/*_uniswap_v4.js` are not ES modules,
// so they consume these helpers via `window`.

import { ethers } from 'ethers'
import * as ethcall from 'ethcall'

export function isLocalhostHostname(hostname) {
  const h = String(hostname || '').toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0'
}

export function defaultProxyBases() {
  // In prod, the proxy is reverse-proxied at /api/etherscan-v2.
  // In local dev, we *prefer* a locally-running proxy, but fall back to vfat.tools
  // so devs can still test without running the proxy.
  const hostname = (typeof window !== 'undefined' && window?.location?.hostname) || ''
  if (isLocalhostHostname(hostname)) {
    const protocol = (typeof window !== 'undefined' && window?.location?.protocol) || 'http:'
    const localOrigin = `${protocol}//${hostname}:8787`
    return [`${localOrigin}/api/etherscan-v2`, 'https://vfat.tools/api/etherscan-v2']
  }
  return ['/api/etherscan-v2']
}

const DEFAULT_PROXY_TIMEOUT_MS = 15000
const DEFAULT_PRICE_TIMEOUT_MS = 5000
const MAX_ETHERSCAN_PAGES = 20
const MASK256 = (1n << 256n) - 1n

async function fetchJsonWithTimeout(url, init = {}, timeoutMs = DEFAULT_PROXY_TIMEOUT_MS, errorLabel = 'Request') {
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  let timer = null
  let timedOut = false
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      if (controller) controller.abort()
      reject(new Error(`Request timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  })
  const work = (async () => {
    const resp = await fetch(url, controller ? { ...init, signal: controller.signal } : init)
    if (!resp.ok) {
      try { await resp.body?.cancel?.() } catch {}
      throw new Error(`${errorLabel} (${resp.status})`)
    }
    return await resp.json()
  })()
  work.catch(() => {})
  try {
    return await Promise.race([work, timeoutPromise])
  } catch (e) {
    if (timedOut || e?.name === 'AbortError') throw new Error(`Request timed out after ${timeoutMs}ms`)
    throw e
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function fetchEtherscanV2ViaProxy(params, opts = {}, retry = 0) {
  const bases = Array.isArray(opts.bases) && opts.bases.length > 0 ? opts.bases : defaultProxyBases()
  const timeoutMs = Number(opts.timeoutMs || DEFAULT_PROXY_TIMEOUT_MS)

  const search = new URLSearchParams()
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '') continue
    search.set(k, String(v))
  }
  console.log('fetchProxy', params, bases)
  let lastErr = null
  for (const base of bases) {
    const url = `${String(base).replace(/\?$/u, '')}?${search.toString()}`
    try {
      const res = await fetchJsonWithTimeout(url, { method: 'GET' }, timeoutMs, 'Proxy request failed')
      console.log('fetchProxy result', res)
      if (String(res?.status) === '0' && !Array.isArray(res?.result)) {
        const detail = String(res?.result || res?.message || '')
        if (/rate limit/i.test(detail) && retry < 3) {
          console.log('retrying...', retry + 1)
          await new Promise(resolve => setTimeout(resolve, 350 * (retry + 1)))
          return await fetchEtherscanV2ViaProxy(params, opts, retry + 1)
        }
      }

      return res
    } catch (e) {
      lastErr = e
    }
  }

  throw new Error(`Proxy request failed: ${lastErr?.message || lastErr}`)
}

export function normalizeAddress(a) {
  return (a || '').toLowerCase()
}

export function parseTokenIdFromNftTxRow(row) {
  // Etherscan-like fields vary slightly across endpoints/versions.
  const v = row?.tokenID ?? row?.tokenId ?? row?.tokenid ?? row?.tokenIDHex ?? row?.tokenIDhex
  if (v == null) return null
  const s = String(v).trim()
  if (!s) return null
  try {
    return BigInt(s)
  } catch {
    return null
  }
}

export async function getOwnedErc721TokenIdsViaProxy({ chainId, contractAddress, ownerAddress, bases, timeoutMs }) {
  const owner = normalizeAddress(ownerAddress)
  const owned = new Set()

  const offset = 10000
  let page = 1
  let completed = false

  while (page <= MAX_ETHERSCAN_PAGES) {
    const data = await fetchEtherscanV2ViaProxy(
      {
        chainid: chainId,
        module: 'account',
        action: 'tokennfttx',
        address: ownerAddress,
        contractaddress: contractAddress,
        page,
        offset,
        sort: 'asc',
      },
      { bases, timeoutMs }
    )

    if (!Array.isArray(data?.result)) {
      const msg = `${data?.message || ''} ${data?.result || ''}`
      if (/no (?:transactions|records) found/i.test(msg)) {
        completed = true
        break
      }
      throw new Error(`Indexer error: ${String(data?.result || data?.message || 'Unexpected response')}`)
    }

    const rows = data.result
    if (rows.length === 0) {
      completed = true
      break
    }

    for (const row of rows) {
      const from = normalizeAddress(row?.from)
      const to = normalizeAddress(row?.to)
      const tokenId = parseTokenIdFromNftTxRow(row)
      if (tokenId === null) continue

      if (to === owner) owned.add(tokenId.toString())
      else if (from === owner) owned.delete(tokenId.toString())
    }

    if (rows.length < offset) {
      completed = true
      break
    }
    page++
  }

  if (!completed) {
    throw new Error(`Indexer transfer history exceeded ${MAX_ETHERSCAN_PAGES}-page limit`)
  }

  return Array.from(owned)
    .map(x => BigInt(x))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

const ERC721_TRANSFER_TOPIC = ethers.utils.id('Transfer(address,address,uint256)')

// Enumerate an owner's ERC-721 token ids straight from Transfer logs.
//
// Uniswap v4's PositionManager is not ERC721Enumerable (no tokenOfOwnerByIndex),
// and the collections are far too large to walk with ownerOf — Robinhood Chain
// alone had ~1.8M minted position NFTs. Two topic-filtered log queries are the
// only cheap onchain route, and they are exact: replaying every Transfer in and
// out of the address yields current holdings, with burns covered because a burn
// is a Transfer to the zero address.
//
// Deliberately two full-range requests and no more. Public RPCs rate-limit
// bursts, and chunking a multi-million block chain from a browser is not
// viable. If the node refuses a full range, throw so the caller can fall back
// to an indexer rather than hammering it.
export async function getOwnedErc721TokenIdsOnchain({ provider, contractAddress, ownerAddress, fromBlock = 0 }) {
  if (!provider) throw new Error('Onchain NFT lookup needs a provider')
  if (!contractAddress || !ownerAddress) throw new Error('Onchain NFT lookup needs a contract and an owner')

  const ownerTopic = ethers.utils.hexZeroPad(ethers.utils.getAddress(ownerAddress), 32)
  const base = { address: contractAddress, fromBlock, toBlock: 'latest' }

  const [incoming, outgoing] = await Promise.all([
    provider.getLogs({ ...base, topics: [ERC721_TRANSFER_TOPIC, null, ownerTopic] }),
    provider.getLogs({ ...base, topics: [ERC721_TRANSFER_TOPIC, ownerTopic] }),
  ])

  // Order matters: the same token can arrive, leave, and arrive again. Replay
  // both directions in chain order rather than diffing two sets.
  const events = [...incoming, ...outgoing].sort(
    (a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex
  )

  const owner = normalizeAddress(ownerAddress)
  const owned = new Set()

  for (const log of events) {
    const topics = log?.topics || []
    if (topics.length < 4) continue

    const to = normalizeAddress(ethers.utils.hexDataSlice(topics[2], 12))
    const tokenId = BigInt(topics[3]).toString()

    if (to === owner) owned.add(tokenId)
    else owned.delete(tokenId)
  }

  return Array.from(owned)
    .map(x => BigInt(x))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

export function defaultNftProxyBases() {
  // Same shape as the Etherscan proxy: Alchemy's key stays server-side.
  const hostname = (typeof window !== 'undefined' && window?.location?.hostname) || ''
  if (isLocalhostHostname(hostname)) {
    const protocol = (typeof window !== 'undefined' && window?.location?.protocol) || 'http:'
    return [`${protocol}//${hostname}:8787/api/nfts`, 'https://vfat.tools/api/nfts']
  }
  return ['/api/nfts']
}

// One request per proxy base: the proxy pages through Alchemy itself and
// returns the ids the owner currently holds in the collection.
export async function getOwnedErc721TokenIdsViaAlchemy({ chainId, contractAddress, ownerAddress, bases, timeoutMs }) {
  const list = Array.isArray(bases) && bases.length > 0 ? bases : defaultNftProxyBases()
  const search = new URLSearchParams({
    chainid: String(Number(chainId)),
    owner: String(ownerAddress),
    contract: String(contractAddress),
  })

  let lastErr = null
  for (const base of list) {
    try {
      const data = await fetchJsonWithTimeout(
        `${String(base).replace(/\?$/u, '')}?${search.toString()}`,
        {},
        Number(timeoutMs || DEFAULT_PROXY_TIMEOUT_MS),
        'NFT request failed'
      )
      return (Array.isArray(data?.ids) ? data.ids : [])
        .map(x => BigInt(String(x)))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    } catch (e) {
      lastErr = e
    }
  }

  throw new Error(`NFT request failed: ${lastErr?.message || lastErr}`)
}

// PositionManager deployment blocks, so the onchain fallback doesn't scan from
// genesis. Chains not listed start at 0.
const POSITION_MANAGER_DEPLOY_BLOCKS = {
  8453: 25350993,
}

export function defaultPositionsProxyBases() {
  // Same shape as the Etherscan proxy: the page only ever talks to vfat.tools,
  // and the proxy decides what is upstream of it.
  const hostname = (typeof window !== 'undefined' && window?.location?.hostname) || ''
  if (isLocalhostHostname(hostname)) {
    const protocol = (typeof window !== 'undefined' && window?.location?.protocol) || 'http:'
    return [`${protocol}//${hostname}:8787/api/positions`, 'https://vfat.tools/api/positions']
  }
  return ['/api/positions']
}

export async function fetchPositionsViaProxy({ address }, opts = {}) {
  const bases =
    Array.isArray(opts.bases) && opts.bases.length > 0 ? opts.bases : defaultPositionsProxyBases()

  const search = new URLSearchParams({ address: String(address) })

  let lastErr = null
  for (const base of bases) {
    try {
      return await fetchJsonWithTimeout(
        `${String(base).replace(/\?$/u, '')}?${search.toString()}`,
        {},
        Number(opts.timeoutMs || DEFAULT_PROXY_TIMEOUT_MS),
        'Positions request failed'
      )
    } catch (e) {
      lastErr = e
    }
  }

  throw new Error(`Positions request failed: ${lastErr?.message || lastErr}`)
}

// Positions are keyed by the connected wallet, not by the Sickle: the service
// resolves the Sickle itself and reports it back on each row.
export async function getOwnedErc721TokenIdsFromPositions({
  chainId,
  contractAddress,
  ownerAddress,
  walletAddress,
  bases,
  timeoutMs,
}) {
  const address = walletAddress || ownerAddress
  if (!address) throw new Error('Positions lookup needs an address')

  const payload = await fetchPositionsViaProxy({ address }, { bases, timeoutMs })
  const rows = Array.isArray(payload) ? payload : payload?.positions || payload?.balances || []

  const manager = normalizeAddress(contractAddress)
  const sickle = normalizeAddress(ownerAddress)
  const chain = Number(chainId)
  const owned = new Set()

  for (const row of rows) {
    if (Number(row?.chainId) !== chain) continue

    const nft = row?.nft
    if (!nft || nft.id == null) continue
    if (normalizeAddress(nft.managerAddress) !== manager) continue

    // Only count what this Sickle holds, not everything the wallet owns.
    const holder = normalizeAddress(nft.ownerAddress || row?.sickleAddress)
    if (sickle && holder && holder !== sickle) continue

    try {
      owned.add(BigInt(String(nft.id)).toString())
    } catch {
      // ignore ids the service reports in a shape we cannot parse
    }
  }

  return Array.from(owned)
    .map(x => BigInt(x))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

export function rpcUrlForChain(chainId) {
  const networks = (typeof window !== 'undefined' && window.customNetworks) || []
  const network = networks.find(n => Number(n?.id) === Number(chainId))
  const url = network?.rpcUrls?.default?.http?.[0]
  return typeof url === 'string' && url ? url : null
}

// Read logs through the chain's own RPC rather than the wallet's: a wallet
// provider need not serve log history for a chain it is merely connected to.
export function chainReadProvider(App, chainId) {
  const rpcUrl = rpcUrlForChain(chainId)
  if (rpcUrl) {
    try {
      // Static: a plain JsonRpcProvider re-checks eth_chainId around every
      // call, and these RPCs bill that against the same rate budget as the
      // reads we actually want.
      return new ethers.providers.StaticJsonRpcProvider(rpcUrl, {
        chainId: Number(chainId),
        name: `eip155-${chainId}`,
      })
    } catch (e) {
      console.log('Falling back to the wallet provider for reads:', e)
    }
  }
  return App?.provider || null
}

// One ladder for every v4 page, fastest source first.
//
// Alchemy answers in one request on every chain it covers, including Base,
// where neither Etherscan's nor Moralis's free plan works. Etherscan covers what
// its plan allows. Onchain logs are exact but slow and most public RPCs cap
// eth_getLogs, so they are the last resort. Callers treat an empty result as
// "ask the user for the id" rather than as an answer.
export async function resolveOwnedErc721TokenIds({
  App,
  chainId,
  contractAddress,
  ownerAddress,
  fromBlock,
  bases,
}) {
  const tried = []

  try {
    const ids = await getOwnedErc721TokenIdsViaAlchemy({ chainId, contractAddress, ownerAddress })
    if (ids.length > 0) {
      console.log(`Found ${ids.length} NFT(s) via Alchemy for ${ownerAddress}`)
      return ids
    }
    // An unsupported chain and a genuinely empty wallet look identical here, so
    // keep going rather than reporting "none" on one source's say-so.
    tried.push('alchemy: nothing returned')
  } catch (e) {
    tried.push(`alchemy: ${e?.message || e}`)
  }

  try {
    const ids = await getOwnedErc721TokenIdsViaProxy({ chainId, contractAddress, ownerAddress, bases })
    if (ids.length > 0) {
      console.log(`Found ${ids.length} NFT(s) via the indexer for ${ownerAddress}`)
      return ids
    }
    tried.push('indexer: nothing returned')
  } catch (e) {
    tried.push(`indexer: ${e?.message || e}`)
  }

  const provider = chainReadProvider(App, chainId)
  if (provider) {
    try {
      const ids = await getOwnedErc721TokenIdsOnchain({
        provider,
        contractAddress,
        ownerAddress,
        fromBlock: fromBlock ?? POSITION_MANAGER_DEPLOY_BLOCKS[Number(chainId)] ?? 0,
      })
      console.log(`Found ${ids.length} NFT(s) onchain for ${ownerAddress}`)
      return ids
    } catch (e) {
      tried.push(`onchain: ${e?.message || e}`)
    }
  }

  console.log('No NFT source could answer:', tried.join(' | '))
  return []
}

export function decodeSignedIntN(unsigned, bits) {
  const u = BigInt(unsigned)
  const b = BigInt(bits)
  const signBit = 1n << (b - 1n)
  const mask = (1n << b) - 1n
  const v = u & mask
  return (v & signBit) !== 0n ? -((~v & mask) + 1n) : v
}

export function normalizePoolKey(poolKey) {
  if (!poolKey) return null
  // ethcall may return tuple as array-like or object-like.
  return {
    currency0: poolKey.currency0 ?? poolKey[0],
    currency1: poolKey.currency1 ?? poolKey[1],
    fee: poolKey.fee ?? poolKey[2],
    tickSpacing: poolKey.tickSpacing ?? poolKey[3],
    hooks: poolKey.hooks ?? poolKey[4],
  }
}

export function decodePositionInfo(infoU256) {
  // Verified packing (high -> low bits):
  // 200 bits poolId | 24 bits tickUpper | 24 bits tickLower | 8 bits hasSubscriber
  const info = BigInt(infoU256.toString())
  const tickLowerU = (info >> 8n) & ((1n << 24n) - 1n)
  const tickUpperU = (info >> (8n + 24n)) & ((1n << 24n) - 1n)

  const tickLower = Number(decodeSignedIntN(tickLowerU, 24))
  const tickUpper = Number(decodeSignedIntN(tickUpperU, 24))

  return { tickLower, tickUpper }
}

export function computeV4PoolIdBytes32(poolKey) {
  // Uniswap v4 poolId is keccak256(abi.encode(PoolKey))
  // PoolKey = (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)
  const coder = ethers.utils.defaultAbiCoder
  const encoded = coder.encode(
    ['tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)'],
    [[poolKey.currency0, poolKey.currency1, poolKey.fee, poolKey.tickSpacing, poolKey.hooks]]
  )
  return ethers.utils.keccak256(encoded)
}

export function truncateDecimalString(valueStr, displayDecimals) {
  if (typeof valueStr !== 'string') return 'N/A'
  const s = valueStr.trim()
  if (!s) return 'N/A'

  if (displayDecimals <= 0) {
    return s.split('.')[0]
  }

  const [i, f = ''] = s.split('.')
  const frac = f.slice(0, displayDecimals)
  if (!frac) return i
  return `${i}.${frac}`.replace(/(\.\d*?[1-9])0+$/u, '$1').replace(/\.0+$/u, '')
}

export function toBigIntSafe(v) {
  if (v == null) return 0n
  if (typeof v === 'bigint') return v
  if (typeof v === 'number') return BigInt(Math.trunc(v))
  if (typeof v === 'object' && typeof v.toString === 'function') {
    return BigInt(v.toString())
  }
  return BigInt(String(v))
}

export function computeUnclaimedFeesFromGrowth({
  liquidity,
  feeGrowthInside0X128,
  feeGrowthInside1X128,
  feeGrowthInside0LastX128,
  feeGrowthInside1LastX128,
}) {
  const liq = toBigIntSafe(liquidity)
  if (liq <= 0n) return { fees0Raw: 0n, fees1Raw: 0n }

  const cur0 = toBigIntSafe(feeGrowthInside0X128)
  const cur1 = toBigIntSafe(feeGrowthInside1X128)
  const last0 = toBigIntSafe(feeGrowthInside0LastX128)
  const last1 = toBigIntSafe(feeGrowthInside1LastX128)

  const d0 = (cur0 - last0) & MASK256
  const d1 = (cur1 - last1) & MASK256

  const Q128 = 1n << 128n
  return {
    fees0Raw: (d0 * liq) / Q128,
    fees1Raw: (d1 * liq) / Q128,
  }
}

export function formatTokenAmountHtmlFromRaw(rawAmount, tokenDecimals) {
  if (rawAmount == null) return 'N/A'

  const formatFixedDecimals = (full, decimals) => {
    const [i, f = ''] = String(full || '0').split('.')
    if (decimals <= 0) return i
    const frac = f.padEnd(decimals, '0').slice(0, decimals)
    return `${i}.${frac}`
  }

  try {
    const dec = Number(tokenDecimals ?? 18)
    const full = ethers.utils.formatUnits(rawAmount.toString(), dec)

    // Compact small-number display with leading-zero subscript.
    const [i, f = ''] = String(full || '0').split('.')
    if (i === '0') {
      let z = 0
      while (z < f.length && f[z] === '0') z++
      const rest = f.slice(z)
      if (!rest) return '0'

      if (z >= 2) {
        const sig = rest.slice(0, 3)
        return `0.0<sub>${z}</sub>${sig}`
      }
    }

    if (Number.isFinite(dec) && dec <= 6) {
      return formatFixedDecimals(full, 3)
    }

    return truncateDecimalString(full, 4)
  } catch {
    return 'N/A'
  }
}

export async function getErc20MetaCached(
  App,
  cache,
  tokenAddress,
  _chainId,
  opts = {}
) {
  const nativeSymbol = opts.nativeSymbol || 'ETH'
  const nativeDecimals = Number(opts.nativeDecimals ?? 18)

  const a = (tokenAddress || '').toLowerCase()
  if (!a) return { symbol: '?', decimals: 18 }
  if (cache.has(a)) return cache.get(a)

  if (a === '0x0000000000000000000000000000000000000000') {
    const meta = { symbol: nativeSymbol, decimals: nativeDecimals }
    cache.set(a, meta)
    return meta
  }

  const abi = (typeof window !== 'undefined' && window?.ERC20_ABI) || [
    {
      inputs: [],
      name: 'symbol',
      outputs: [{ internalType: 'string', name: '', type: 'string' }],
      stateMutability: 'view',
      type: 'function',
    },
    {
      inputs: [],
      name: 'decimals',
      outputs: [{ internalType: 'uint8', name: '', type: 'uint8' }],
      stateMutability: 'view',
      type: 'function',
    },
  ]

  const bytes32SymbolAbi = [
    {
      inputs: [],
      name: 'symbol',
      outputs: [{ internalType: 'bytes32', name: '', type: 'bytes32' }],
      stateMutability: 'view',
      type: 'function',
    },
  ]

  const fallbackSymbol = a.slice(0, 6) + '…' + a.slice(-4)
  const c = new ethcall.Contract(tokenAddress, abi)
  const runBatch = typeof App?.ethcallProvider?.tryAll === 'function'
    ? calls => App.ethcallProvider.tryAll(calls)
    : calls => App.ethcallProvider.all(calls)
  try {
    let [symbol, decimals] = await runBatch([c.symbol(), c.decimals()])
    if (!symbol && typeof App?.ethcallProvider?.tryAll === 'function') {
      try {
        const [rawBytes32] = await App.ethcallProvider.tryAll([new ethcall.Contract(tokenAddress, bytes32SymbolAbi).symbol()])
        if (rawBytes32) {
          symbol = ethers.utils.parseBytes32String(rawBytes32).replace(/\u0000/g, '').trim()
        }
      } catch {
        // Leave fallback symbol when bytes32 decoding is not applicable.
      }
    }
    const decNum = decimals != null ? Number(decimals) : NaN
    const meta = {
      symbol: symbol ? String(symbol) : fallbackSymbol,
      decimals: Number.isInteger(decNum) && decNum >= 0 ? decNum : 18,
    }
    if (Number.isInteger(decNum) && decNum >= 0) {
      cache.set(a, meta)
    }
    return meta
  } catch {
    return { symbol: fallbackSymbol, decimals: 18 }
  }
}

const LLAMA_CHAIN_BY_ID = {
  1: 'ethereum',
  10: 'optimism',
  56: 'bsc',
  130: 'unichain',
  137: 'polygon',
  8453: 'base',
  42161: 'arbitrum',
  43114: 'avax',
  143: 'monad',
}

const NATIVE_COINGECKO_BY_ID = {
  1: 'ethereum',
  10: 'ethereum',
  130: 'ethereum',
  8453: 'ethereum',
  42161: 'ethereum',
  56: 'binancecoin',
  43114: 'avalanche-2',
  137: 'polygon-ecosystem-token',
  143: 'monad',
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

// Returns Map<lowercaseAddress, usdPrice> via DefiLlama. Missing prices are simply absent.
export async function getTokenUsdPrices(chainId, tokenAddresses, opts = {}) {
  const out = new Map()
  try {
    const cid = Number(chainId)
    const llamaChain = LLAMA_CHAIN_BY_ID[cid]
    const nativeId = opts.nativeCoingeckoId || NATIVE_COINGECKO_BY_ID[cid]
    const keyToAddr = new Map()
    for (const raw of tokenAddresses || []) {
      const a = (raw || '').toLowerCase()
      if (!a) continue
      if (a === ZERO_ADDRESS) {
        if (nativeId) keyToAddr.set(`coingecko:${nativeId}`, a)
      } else if (llamaChain) {
        keyToAddr.set(`${llamaChain}:${a}`, a)
      }
    }
    if (keyToAddr.size === 0) return out
    const url = `https://coins.llama.fi/prices/current/${[...keyToAddr.keys()].join(',')}`
    const json = await fetchJsonWithTimeout(url, {}, Number(opts.timeoutMs || DEFAULT_PRICE_TIMEOUT_MS), 'DefiLlama HTTP')
    for (const [key, addr] of keyToAddr) {
      const price = json?.coins?.[key]?.price
      if (typeof price === 'number' && Number.isFinite(price)) out.set(addr, price)
    }
  } catch (e) {
    console.log('getTokenUsdPrices failed', e)
  }
  return out
}

// ` ≈ $<total>` for the two raw amounts, or '' if either price is missing.
export function formatUsdSuffix(amount0Raw, dec0, price0, amount1Raw, dec1, price1) {
  try {
    if (price0 == null || price1 == null) return ''
    const a0 = Number(ethers.utils.formatUnits(amount0Raw.toString(), Number(dec0 ?? 18)))
    const a1 = Number(ethers.utils.formatUnits(amount1Raw.toString(), Number(dec1 ?? 18)))
    const total = a0 * price0 + a1 * price1
    if (!Number.isFinite(total)) return ''
    const fm = typeof formatMoney === 'function' ? formatMoney : (typeof window !== 'undefined' ? window.formatMoney : null)
    return ` ≈ $${fm ? fm(total) : total.toFixed(2)}`
  } catch {
    return ''
  }
}

export async function getV4PoolSlot0(App, poolIdBytes32, stateViewAddress) {
  try {
    const stateView = new ethers.Contract(
      stateViewAddress,
      [
        'function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
      ],
      App.provider
    )

    const res = await stateView.getSlot0(poolIdBytes32)
    const sqrtPriceX96 = res?.sqrtPriceX96 ?? res?.[0]
    const tick = res?.tick ?? res?.[1]
    if (sqrtPriceX96 != null && tick != null) {
      return { sqrtPriceX96: BigInt(sqrtPriceX96.toString()), tick: Number(tick) }
    }
    return null
  } catch {
    return null
  }
}