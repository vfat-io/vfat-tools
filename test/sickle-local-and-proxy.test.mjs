import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createProxyHandler, parseUsdAmount } from '../server/proxy-handler.mjs'
import {
  getSqrtRatioAtTick,
  calculateUserLiquidity,
  formatTokenAmount,
} from '../src/js/uniswap/index.js'
import {
  canBuildLocally,
  targetRange,
  planZapIn,
  planHarvest,
  readNftSettings,
  nftWithdrawalMinimum,
  planRemoval,
} from '../src/js/sickle/builder.js'
import { quoteSwap } from '../src/js/sickle/swap.js'
import { isNftStrategyWhitelisted, clearWhitelistCache } from '../src/js/sickle/whitelist.js'
import { SICKLE_CHAINS } from '../src/js/sickle/chains.js'
import {
  computeUnclaimedFeesFromGrowth,
  parseTokenIdFromNftTxRow,
  getOwnedErc721TokenIdsViaProxy,
  getOwnedErc721TokenIdsViaAlchemy,
  fetchPositionsViaProxy,
  resolveOwnedErc721TokenIds,
  getErc20MetaCached,
  getTokenUsdPrices,
} from '../src/js/sickle/protocols/uniswap_v4.js'
import { ethers } from 'ethers'
import {
  OperationType,
  parseChainId,
  formatHexQuantity,
  initializeWalletProvider,
  handleTransactionReceipt,
} from '../src/js/sickle/utils.js'
import createErc20Sweep from '../src/js/sickle_erc20_sweep.js'

const ADDR_A = '0x0000000000000000000000000000000000000001'
const ADDR_B = '0x0000000000000000000000000000000000000002'
const ADDR_C = '0x0000000000000000000000000000000000000003'
const KYBER_ROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5'
const ARB_UNIV3_MANAGER = '0xc36442b4a4522e871399cd717abdd847ab11fe88'

async function withServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  }
}

test('proxy parseUsdAmount preserves priced zero while mapping unpriced to null', () => {
  assert.equal(parseUsdAmount('0', true), 0)
  assert.equal(parseUsdAmount('0.00', true), 0)
  assert.equal(parseUsdAmount('0', false), null)
  assert.equal(parseUsdAmount('0', undefined), null)
  assert.equal(parseUsdAmount('', true), null)
  assert.equal(parseUsdAmount('12.5', true), 12.5)
  assert.equal(parseUsdAmount('-1', true), null)
})

test('proxy validates etherscan params, rejects HTML upstream, and handles malformed Host', async () => {
  const fakeFetch = async (url) => {
    if (url.includes('api.etherscan.io')) {
      return new Response('<html>blocked</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }

  const handler = createProxyHandler({
    env: { ETHERSCAN_API_KEY: 'secret-key', POSITIONS_API_URL: 'https://positions.example/v1' },
    fetch: fakeFetch,
  })

  await withServer(handler, async (base) => {
    // Missing required params on /api/etherscan-v2 returns 400 (not 500).
    const missing = await fetch(`${base}/api/etherscan-v2?chainid=1`)
    assert.equal(missing.status, 400)
    assert.equal(missing.headers.get('x-content-type-options'), 'nosniff')

    // Invalid address on /api/etherscan-v2 returns 400 before contacting upstream.
    const badAddr = await fetch(`${base}/api/etherscan-v2?chainid=1&module=account&action=tokennfttx&address=notanaddr`)
    assert.equal(badAddr.status, 400)

    // Non-JSON HTML upstream response is converted to 502 JSON with nosniff.
    const htmlResp = await fetch(`${base}/api/etherscan-v2?chainid=1&module=account&action=tokennfttx&address=${ADDR_A}`)
    assert.equal(htmlResp.status, 502)
    assert.match(htmlResp.headers.get('content-type'), /application\/json/)
    assert.equal(htmlResp.headers.get('x-content-type-options'), 'nosniff')

    // Malformed Host header does not crash URL parsing with 500.
    const res = await new Promise((resolve, reject) => {
      const req = http.request(`${base}/healthz`, { headers: { host: 'bad host:invalid' } }, (r) => {
        let body = ''
        r.on('data', chunk => { body += chunk })
        r.on('end', () => resolve({ status: r.statusCode, body }))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(res.status, 200)
    assert.deepEqual(JSON.parse(res.body), { ok: true })
  })
})

test('proxy returns 501 when explorer key is missing and 504 on upstream timeout', async () => {
  const hangingFetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason || Object.assign(new Error('aborted'), { name: 'TimeoutError' })))
  })

  const noKeyHandler = createProxyHandler({ env: {}, fetch: hangingFetch })
  await withServer(noKeyHandler, async (base) => {
    const resp = await fetch(`${base}/api/etherscan-v2?chainid=1&module=account&action=tokennfttx&address=${ADDR_A}`)
    assert.equal(resp.status, 501)
  })

  const timeoutHandler = createProxyHandler({
    env: { ETHERSCAN_API_KEY: 'k' },
    fetch: hangingFetch,
    upstreamTimeoutMs: 40,
  })
  await withServer(timeoutHandler, async (base) => {
    const resp = await fetch(`${base}/api/etherscan-v2?chainid=1&module=account&action=tokennfttx&address=${ADDR_A}`)
    assert.equal(resp.status, 504)
  })
})

test('proxy /api/swap-quote preserves priced $0 output and rejects zero amountOut', async () => {
  let routeAmountOut = '1000'
  const fakeFetch = async (url) => {
    if (url.includes('/api/v1/routes')) {
      return new Response(JSON.stringify({
        data: {
          routeSummary: {
            tokenIn: ADDR_A,
            tokenOut: ADDR_B,
            amountIn: '1000000',
            amountOut: routeAmountOut,
            amountInUsd: '100',
            amountOutUsd: '0',
            tokenInMarketPriceAvailable: true,
            tokenOutMarketPriceAvailable: true,
            route: [],
          },
        },
      }), { status: 200 })
    }
    return new Response(JSON.stringify({
      data: { routerAddress: KYBER_ROUTER, data: '0x1234' },
    }), { status: 200 })
  }

  await withServer(createProxyHandler({ env: {}, fetch: fakeFetch }), async (base) => {
    const q = `chainid=42161&tokenIn=${ADDR_A}&tokenOut=${ADDR_B}&amountIn=1000000&sender=${ADDR_C}&slippageBps=50`
    const resp = await fetch(`${base}/api/swap-quote?${q}`)
    assert.equal(resp.status, 200)
    const body = await resp.json()
    assert.equal(body.amountOutUsd, 0)
    assert.equal(body.amountInUsd, 100)

    routeAmountOut = '0'
    const zeroResp = await fetch(`${base}/api/swap-quote?${q}`)
    assert.equal(zeroResp.status, 502)
  })
})

test('proxy /api/merkl-rewards returns cumulative proofs of the requested chain only', async () => {
  const proof = '0x' + 'ab'.repeat(32)
  const calls = []
  const upstreamBody = [
    { chain: { id: 8453 }, rewards: [{ amount: '5', token: { address: ADDR_A }, proofs: [proof] }] },
    {
      chain: { id: 10 },
      rewards: [
        { amount: '784', claimed: '700', token: { address: ADDR_A }, proofs: [proof, proof] },
        { amount: '0', token: { address: ADDR_B }, proofs: [] },
        { amount: '9', token: { address: ADDR_C }, proofs: [] },
      ],
    },
  ]
  const fakeFetch = async (url, init) => {
    calls.push({ url, headers: init.headers })
    return new Response(JSON.stringify(upstreamBody), { status: 200 })
  }
  await withServer(createProxyHandler({ env: { MERKL_API_KEY: 'k' }, fetch: fakeFetch }), async (base) => {
    const resp = await fetch(`${base}/api/merkl-rewards?chainid=10&address=${ADDR_C}`)
    assert.equal(resp.status, 200)
    assert.equal(resp.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await resp.json(), {
      rewards: [
        { token: ADDR_A, amount: '784', proofs: [proof, proof] },
        { token: ADDR_C, amount: '9', proofs: [] },
      ],
    })
    assert.equal(calls[0].url, `https://api.merkl.xyz/v4/users/${ADDR_C}/rewards?chainId=10`)
    assert.equal(calls[0].headers['x-api-key'], 'k')
  })

  upstreamBody.length = 0
  await withServer(createProxyHandler({ env: {}, fetch: async (url, init) => {
    assert.equal(init.headers['x-api-key'], undefined)
    return new Response('[]', { status: 200 })
  } }), async (base) => {
    const resp = await fetch(`${base}/api/merkl-rewards?chainid=10&address=${ADDR_C}`)
    assert.equal(resp.status, 200)
    assert.deepEqual(await resp.json(), { rewards: [] })
  })
})

test('proxy /api/merkl-rewards answers 502 on malformed entries or upstream failure', async () => {
  const proof = '0x' + 'ab'.repeat(32)
  const good = { amount: '1', token: { address: ADDR_A }, proofs: [proof] }
  const malformed = [
    { ...good, amount: '1.5' },
    { ...good, amount: 1 },
    { ...good, token: { address: '0x12' } },
    { ...good, proofs: ['0x12'] },
    { ...good, proofs: undefined },
  ]
  for (const bad of malformed) {
    const body = [{ chain: { id: 10 }, rewards: [good, bad] }]
    await withServer(createProxyHandler({ env: {}, fetch: async () => new Response(JSON.stringify(body), { status: 200 }) }), async (base) => {
      const resp = await fetch(`${base}/api/merkl-rewards?chainid=10&address=${ADDR_C}`)
      assert.equal(resp.status, 502)
    })
  }

  const failures = [
    async () => new Response('boom', { status: 500 }),
    async () => new Response('{"error":"x"}', { status: 200 }),
    async () => new Response('not json', { status: 200 }),
    async () => { throw new Error('https://api.merkl.xyz secret') },
  ]
  for (const fakeFetch of failures) {
    await withServer(createProxyHandler({ env: {}, fetch: fakeFetch }), async (base) => {
      const resp = await fetch(`${base}/api/merkl-rewards?chainid=10&address=${ADDR_C}`)
      assert.equal(resp.status, 502)
      assert.ok(!(await resp.text()).includes('merkl.xyz'))
    })
  }
})

test('proxy /api/merkl-rewards rejects bad params with 400 before calling upstream', async () => {
  let called = 0
  const fakeFetch = async () => { called++; return new Response('[]', { status: 200 }) }
  await withServer(createProxyHandler({ env: {}, fetch: fakeFetch }), async (base) => {
    for (const qs of [
      `address=${ADDR_C}`,
      `chainid=10`,
      `chainid=0x0a&address=${ADDR_C}`,
      `chainid=-1&address=${ADDR_C}`,
      `chainid=10abc&address=${ADDR_C}`,
      `chainid=999999&address=${ADDR_C}`,
      `chainid=10&address=0x12`,
      `chainid=10&address=${ADDR_C}/../x`,
    ]) {
      const resp = await fetch(`${base}/api/merkl-rewards?${qs}`)
      assert.equal(resp.status, 400, qs)
    }
  })
  assert.equal(called, 0)
})

test('quoteSwap rejects 100%-loss swap when amountOutUsd is 0 and tolerates malformed hops', async () => {
  const prevFetch = globalThis.fetch
  const prevWindow = globalThis.window
  globalThis.window = { location: { hostname: 'vfat.tools', protocol: 'https:' } }
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      router: KYBER_ROUTER,
      tokenIn: ADDR_A,
      tokenOut: ADDR_B,
      amountIn: '1000',
      amountOut: '10',
      minAmountOut: '9',
      amountInUsd: 100,
      amountOutUsd: 0,
      data: '0xabcd',
      hops: [{ pool: ADDR_C, tokenIn: ADDR_A, swapAmount: undefined }],
    }), { status: 200 })

    await assert.rejects(
      quoteSwap({ chainId: 42161, tokenIn: ADDR_A, tokenOut: ADDR_B, amountIn: 1000n, sender: ADDR_C }),
      /price impact too high/i
    )
  } finally {
    globalThis.fetch = prevFetch
    globalThis.window = prevWindow
  }
})

test('exact TickMath matches Uniswap V3 bounds and fixes negative formatTokenAmount', () => {
  assert.equal(getSqrtRatioAtTick(-887272), 4295128739n)
  assert.equal(getSqrtRatioAtTick(887272), 1461446703485210103287273052203988822378723970342n)
  assert.equal(getSqrtRatioAtTick(0), 1n << 96n)

  const exactAtLower = getSqrtRatioAtTick(200000)
  const { liquidity1 } = calculateUserLiquidity(exactAtLower, {
    tickLower: 200000,
    tickUpper: 200001,
    liquidity: 10n ** 18n,
  })
  assert.equal(liquidity1, 0n)

  assert.equal(formatTokenAmount(-0.000214), '-0.0<sub>3</sub>214')
  assert.equal(formatTokenAmount(-1.5), '-1.5000')
})

test('builder canBuildLocally, targetRange, and readNftSettings enforce safety checks', async () => {
  assert.equal(canBuildLocally(42161, { nftManagerAddress: ARB_UNIV3_MANAGER }), false)
  assert.equal(
    canBuildLocally('0xa4b1', {
      nftManagerAddress: ARB_UNIV3_MANAGER,
      poolAddress: ADDR_A,
      stakingAddress: ADDR_A,
    }),
    true
  )

  assert.throws(() => targetRange({ tick: 0, tickSpacing: 60 }, Number.NaN, 1), /Invalid rebalance range/)
  assert.throws(() => targetRange({ tick: 0, tickSpacing: 60 }, -10, -10), /target range/)

  const baseCtx = {
    chainId: 10,
    chain: { name: 'Optimism' },
    holder: Promise.resolve(ADDR_A),
    nftManager: ADDR_B,
    tokenId: 1n,
  }
  const unapproved = await readNftSettings({
    ...baseCtx,
    client: { readContract: async () => '0x0000000000000000000000000000000000000000' },
  })
  assert.equal(unapproved.autoRebalance, false)

  await assert.rejects(
    readNftSettings({
      ...baseCtx,
      client: { readContract: async () => ADDR_C },
    }),
    /nftSettingsRegistry is not configured/
  )
})

test('planZapIn handles exact lower tick boundary and never requests quote(0n)', async () => {
  const quotedAmounts = []
  const makeCtx = (extra = {}) => ({
    chainId: 42161,
    chain: { wrappedNative: ADDR_C },
    pool: ADDR_C,
    fee: 500,
    tokens: [ADDR_A, ADDR_B],
    holder: Promise.resolve(ADDR_C),
    client: {
      simulateContract: async () => { throw new Error('skip quoter') },
    },
    quoteSwap: async ({ amountIn }) => {
      quotedAmounts.push(amountIn)
      assert(amountIn > 0n, 'quoteSwap must never be called with amountIn <= 0n')
      return {
        router: KYBER_ROUTER,
        tokenIn: ADDR_A,
        tokenOut: ADDR_B,
        amountIn,
        amountOut: amountIn,
        minAmountOut: amountIn,
        data: '0x',
        hops: [],
      }
    },
    ...extra,
  })

  // Exact lower tick boundary: tick === tickLower === 0, sqrtPriceX96 === 2^96.
  const stateBoundary = { tick: 0, sqrtPriceX96: 1n << 96n, tickSpacing: 60 }
  const resBoth = await planZapIn(makeCtx(), stateBoundary, [1000000n, 1000000n], 0, 60, 50, 10)
  assert.equal(resBoth.routes.length, 1)
  const resOnly0 = await planZapIn(makeCtx(), stateBoundary, [1000000n, 0n], 0, 60, 50, 10)
  assert.equal(resOnly0.routes.length, 0)

  // Tiny rebalance scale truncation on 1n must skip swap instead of calling quote(0n).
  const stateMid = { tick: 0, sqrtPriceX96: getSqrtRatioAtTick(0), tickSpacing: 60 }
  const resScaled = await planZapIn(makeCtx(), stateMid, [100n, 100n], -60, 60, 50, 10, 9700, 1n)
  assert.equal(resScaled.routes.length, 0)

  // Pool-impact bisection converging to 0n must skip instead of quoting 0n or falling back.
  const quoterCtx = makeCtx({
    profile: { quoter: ADDR_B },
    client: {
      simulateContract: async () => ({ result: [1000n, getSqrtRatioAtTick(60)] }),
    },
  })
  const resImpact = await planZapIn(quoterCtx, stateMid, [100n, 99n], -60, 60, 50, 10)
  assert.equal(resImpact.routes.length, 0)
  assert(quotedAmounts.every(a => a > 0n))
})

test('uniswap_v4 computes wrapping uint256 fee growth, rejects empty tokenID, and handles proxy errors/self-transfer', async () => {
  const wrapped = computeUnclaimedFeesFromGrowth({
    liquidity: 100n,
    feeGrowthInside0X128: 5n << 128n,
    feeGrowthInside1X128: 2n << 128n,
    feeGrowthInside0LastX128: (1n << 256n) - (10n << 128n),
    feeGrowthInside1LastX128: 2n << 128n,
  })
  assert.equal(wrapped.fees0Raw, 1500n)
  assert.equal(wrapped.fees1Raw, 0n)

  assert.equal(parseTokenIdFromNftTxRow({ tokenID: '' }), null)
  assert.equal(parseTokenIdFromNftTxRow({ tokenID: '   ' }), null)
  assert.equal(parseTokenIdFromNftTxRow({ tokenID: '42' }), 42n)

  const prevFetch = globalThis.fetch
  try {
    // Self-transfer preserves ownership.
    globalThis.fetch = async () => new Response(JSON.stringify({
      status: '1',
      result: [{ from: ADDR_A, to: ADDR_A, tokenID: '7' }],
    }), { status: 200 })
    const owned = await getOwnedErc721TokenIdsViaProxy({
      chainId: 1,
      contractAddress: ADDR_B,
      ownerAddress: ADDR_A,
      bases: ['https://example.test/api/etherscan-v2'],
    })
    assert.deepEqual(owned, [7n])

    // String status "0" rate-limit error retries and throws rather than returning truncated set.
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return new Response(JSON.stringify({
        status: '0',
        message: 'NOTOK',
        result: 'Max rate limit reached',
      }), { status: 200 })
    }
    await assert.rejects(
      getOwnedErc721TokenIdsViaProxy({
        chainId: 1,
        contractAddress: ADDR_B,
        ownerAddress: ADDR_A,
        bases: ['https://example.test/api/etherscan-v2'],
      }),
      /Indexer error/
    )
    assert.equal(calls, 4)

    // Hanging DefiLlama / Alchemy requests respect timeouts.
    globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    })
    const prices = await getTokenUsdPrices(1, [ADDR_A], { timeoutMs: 30 })
    assert.equal(prices.size, 0)
    await assert.rejects(
      getOwnedErc721TokenIdsViaAlchemy({
        chainId: 1,
        contractAddress: ADDR_B,
        ownerAddress: ADDR_A,
        bases: ['https://example.test/api/nfts'],
        timeoutMs: 30,
      }),
      /timed out/i
    )
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('getErc20MetaCached keeps decimals when symbol fails and avoids caching transient RPC errors', async () => {
  const cache = new Map()
  const partialApp = {
    ethcallProvider: {
      tryAll: async (calls) => calls.length === 2 ? [null, 6] : [null],
    },
  }
  const meta = await getErc20MetaCached(partialApp, cache, ADDR_A, 1)
  assert.equal(meta.decimals, 6)
  assert.equal(cache.get(ADDR_A.toLowerCase()).decimals, 6)

  const failingApp = {
    ethcallProvider: {
      tryAll: async () => { throw new Error('RPC down') },
    },
  }
  const fallback = await getErc20MetaCached(failingApp, cache, ADDR_B, 1)
  assert.equal(fallback.decimals, 18)
  assert.equal(cache.has(ADDR_B.toLowerCase()), false)
})

test('sickle_erc20_sweep stale load does not clobber newer Sickle load', async () => {
  const prevWindow = globalThis.window
  let currentSickle = ADDR_A
  const aggregateTargets = []
  let rejectSlow
  const slowPromise = new Promise((_resolve, reject) => { rejectSlow = reject })

  globalThis.window = {
    setTimeout,
    clearTimeout,
    fetch: (url) => {
      if (url.includes(ADDR_A)) return slowPromise
      return Promise.resolve(new Response(JSON.stringify([{ chainId: 4663, address: ADDR_C }]), { status: 200 }))
    },
  }

  try {
    const sweep = createErc20Sweep({
      chainId: 4663,
      sweep: ADDR_C,
      sickle: () => currentSickle,
      account: () => ADDR_C,
      disabled: () => false,
      send: async () => {},
      fail: () => {},
      render: () => {},
      aggregate: async (calls) => {
        aggregateTargets.push(currentSickle)
        return calls.map(() => ({ success: false, returnData: '0x' }))
      },
    })

    const loadA = sweep.load(ADDR_A)
    currentSickle = ADDR_B
    const loadB = sweep.load(ADDR_B)
    await loadB

    rejectSlow(new Error('network error'))
    await loadA

    // Only Sickle B should have queried onchain balances; stale Sickle A aborted cleanly.
    assert.deepEqual(aggregateTargets, [ADDR_B])
  } finally {
    globalThis.window = prevWindow
  }
})

test('sickle utils parseChainId, formatHexQuantity, initializeWalletProvider, and handleTransactionReceipt', async () => {
  assert.equal(parseChainId('0xa4b1'), 42161)
  assert.equal(parseChainId(42161), 42161)
  assert.equal(parseChainId('42161'), 42161)
  assert.throws(() => parseChainId(''), /chain ID/i)

  assert.equal(formatHexQuantity(undefined), '0x0')
  assert.equal(formatHexQuantity(0n), '0x0')
  assert.equal(formatHexQuantity(1000n), '0x3e8')
  assert.equal(formatHexQuantity('0x10'), '0x10')
  assert.throws(() => formatHexQuantity(-1n), /negative/i)

  const prevWindow = globalThis.window
  const prevAlert = globalThis.alert
  const prevSetTimeout = globalThis.setTimeout
  const alerts = []
  globalThis.alert = (msg) => alerts.push(msg)
  globalThis.setTimeout = () => 0
  globalThis.window = {
    appKit: {
      getAddress: () => ADDR_A,
      getWalletProvider: async () => null,
    },
    store: {
      eip155: {
        request: async ({ method }) => {
          assert.equal(method, 'eth_chainId')
          return 42161
        },
      },
    },
  }
  try {
    const wallet = await initializeWalletProvider(false)
    assert.equal(wallet.chainId, 42161)
    assert.equal(wallet.walletAddress, ADDR_A)

    assert.equal(handleTransactionReceipt({ status: 1 }, '0xabc', OperationType.WITHDRAW_TOKEN), true)
    assert.equal(handleTransactionReceipt({ status: '0x1' }, '0xdef', 'unknown_op'), true)
    assert.equal(handleTransactionReceipt({ status: '0x0' }, '0x123', OperationType.HARVEST), false)
    assert(alerts[0].includes('Position withdrawn and swapped'))
    assert(!alerts[1].includes('undefined'))
    assert(alerts[1].includes('Operation completed successfully!'))
  } finally {
    globalThis.window = prevWindow
    globalThis.alert = prevAlert
    globalThis.setTimeout = prevSetTimeout
  }
})

test('uniswap_v4 timeouts stay active while streaming response bodies', async () => {
  const timers = []
  const slowBodyHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.flushHeaders()
    const t = setTimeout(() => {
      if (!res.destroyed) res.end(JSON.stringify({ ids: ['1'], positions: [] }))
    }, 300)
    timers.push(t)
    res.on('close', () => clearTimeout(t))
  }

  try {
    await withServer(slowBodyHandler, async (base) => {
      const started = Date.now()
      await assert.rejects(
        getOwnedErc721TokenIdsViaAlchemy({
          chainId: 8453,
          contractAddress: ADDR_B,
          ownerAddress: ADDR_A,
          bases: [base],
          timeoutMs: 40,
        }),
        /timed out/i
      )
      assert(Date.now() - started < 220, 'timeout must abort stalled body before delayed response completes')

      await assert.rejects(
        fetchPositionsViaProxy({ address: ADDR_A }, { bases: [base], timeoutMs: 40 }),
        /timed out/i
      )
    })
  } finally {
    for (const t of timers) clearTimeout(t)
  }
})

test('uniswap_v4 rejects truncated Etherscan history at the page cap so resolveOwnedErc721TokenIds falls back onchain', async () => {
  const prevFetch = globalThis.fetch
  const prevWindow = globalThis.window
  const transferTopic = ethers.utils.id('Transfer(address,address,uint256)')
  const ownerTopic = ethers.utils.hexZeroPad(ethers.utils.getAddress(ADDR_A), 32)
  const zeroTopic = ethers.utils.hexZeroPad(ethers.constants.AddressZero, 32)
  const fullPage = Array.from({ length: 10000 }, () => ({ from: ADDR_C, to: ADDR_A, tokenID: '1' }))
  let proxyPagesFetched = 0

  try {
    globalThis.window = { customNetworks: [] }
    globalThis.fetch = async (url) => {
      if (String(url).includes('/api/nfts')) {
        return new Response(JSON.stringify({ ids: [] }), { status: 200 })
      }
      proxyPagesFetched++
      const page = Number(new URL(url).searchParams.get('page'))
      if (page <= 20) {
        return new Response(JSON.stringify({ status: '1', result: fullPage }), { status: 200 })
      }
      return new Response(JSON.stringify({
        status: '1',
        result: [
          { from: ADDR_A, to: ADDR_C, tokenID: '1' },
          { from: ADDR_C, to: ADDR_A, tokenID: '2' },
        ],
      }), { status: 200 })
    }

    await assert.rejects(
      getOwnedErc721TokenIdsViaProxy({
        chainId: 1,
        contractAddress: ADDR_B,
        ownerAddress: ADDR_A,
        bases: ['https://example.test/api/etherscan-v2'],
      }),
      /exceeded 20-page limit/i
    )
    assert.equal(proxyPagesFetched, 20)

    const fallbackIds = await resolveOwnedErc721TokenIds({
      App: {
        provider: {
          getLogs: async ({ topics }) => {
            if (topics[2] === ownerTopic) {
              return [{
                blockNumber: 10,
                logIndex: 0,
                topics: [transferTopic, zeroTopic, ownerTopic, ethers.utils.hexZeroPad('0x02', 32)],
              }]
            }
            return []
          },
        },
      },
      chainId: 1,
      contractAddress: ADDR_B,
      ownerAddress: ADDR_A,
      bases: ['https://example.test/api/etherscan-v2'],
    })
    assert.deepEqual(fallbackIds, [2n])
  } finally {
    globalThis.fetch = prevFetch
    globalThis.window = prevWindow
  }
})

test('proxy retains client-disconnect cancellation through body streaming and cancels multi-step followups', async () => {
  let capturedSignal = null
  let resolveBodyWait = null
  let bodyStarted = null
  const bodyStartedPromise = new Promise(resolve => { bodyStarted = resolve })

  const positionsFetch = async (_url, { signal }) => {
    capturedSignal = signal
    return {
      status: 200,
      ok: true,
      text: () => new Promise((resolve) => {
        resolveBodyWait = resolve
        bodyStarted()
      }),
    }
  }

  await withServer(
    createProxyHandler({
      env: { POSITIONS_API_URL: 'https://positions.example/v1' },
      fetch: positionsFetch,
      upstreamTimeoutMs: 5000,
    }),
    async (base) => {
      const req = http.request(`${base}/api/positions?address=${ADDR_A}`)
      req.on('error', () => {})
      req.end()
      await bodyStartedPromise
      assert.equal(capturedSignal.aborted, false)
      req.destroy()
      await new Promise(resolve => setTimeout(resolve, 40))
      assert.equal(capturedSignal.aborted, true, 'upstream signal must abort when downstream disconnects during body read')
      resolveBodyWait('{}')
    }
  )

  // Multi-step swap-quote must not start route/build if client disconnected during routes read.
  const swapUrls = []
  let releaseRoutesBody
  let routesStarted
  const routesStartedPromise = new Promise(resolve => { routesStarted = resolve })
  const swapFetch = async (url, { signal }) => {
    swapUrls.push(String(url))
    return {
      status: 200,
      ok: true,
      text: () => new Promise((resolve) => {
        releaseRoutesBody = () => resolve(JSON.stringify({
          data: {
            routeSummary: {
              tokenIn: ADDR_A,
              tokenOut: ADDR_B,
              amountIn: '1000',
              amountOut: '1000',
              route: [],
            },
          },
        }))
        routesStarted()
        signal.addEventListener('abort', () => {}, { once: true })
      }),
    }
  }

  await withServer(
    createProxyHandler({ env: {}, fetch: swapFetch, upstreamTimeoutMs: 5000 }),
    async (base) => {
      const q = `chainid=42161&tokenIn=${ADDR_A}&tokenOut=${ADDR_B}&amountIn=1000&sender=${ADDR_C}&slippageBps=50`
      const req = http.request(`${base}/api/swap-quote?${q}`)
      req.on('error', () => {})
      req.end()
      await routesStartedPromise
      req.destroy()
      await new Promise(resolve => setTimeout(resolve, 40))
      releaseRoutesBody()
      await new Promise(resolve => setTimeout(resolve, 40))
      assert.equal(swapUrls.length, 1, 'must not issue route/build after client disconnect')
    }
  )
})

test('proxy entrypoint listens unconditionally via symlinked path and dynamic import', async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-smoke-'))
  const linkedRoot = path.join(tmpDir, 'current')
  fs.symlinkSync(repoRoot, linkedRoot)

  const waitListening = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        child.kill('SIGKILL')
        reject(new Error(`proxy did not listen in time; output=${out}`))
      }
    }, 5000)
    const onData = (chunk) => {
      out += chunk.toString()
      if (!settled && /\[proxy\] listening on http:\/\/127\.0\.0\.1:\d+/.test(out)) {
        settled = true
        clearTimeout(timer)
        child.kill('SIGTERM')
        resolve(out)
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('exit', (code) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(new Error(`proxy exited early with code ${code}; output=${out}`))
      }
    })
  })

  try {
    await waitListening([path.join(linkedRoot, 'server', 'proxy.mjs')])
    const entryUrl = pathToFileURL(path.join(repoRoot, 'server', 'proxy.mjs')).href
    await waitListening(['-e', `import(${JSON.stringify(entryUrl)})`])
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('planHarvest keeps zero-output dust claims unswapped instead of failing harvest-to-token', async () => {
  const prevFetch = globalThis.fetch
  const prevWindow = globalThis.window
  globalThis.window = { location: { hostname: 'vfat.tools', protocol: 'https:' } }
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      error: 'Swap route returned zero output amount',
      code: 'ZERO_OUTPUT',
    }), { status: 502 })

    const result = await planHarvest(
      {
        chainId: 42161,
        chain: { wrappedNative: ADDR_B, nonTransferrableTokens: [] },
        tokens: [ADDR_A, ADDR_B],
        nftManager: ARB_UNIV3_MANAGER,
        staking: ADDR_C,
        tokenId: 1n,
        holder: Promise.resolve(ADDR_C),
        profile: {},
        rewardTokens: [],
      },
      [{ token: ADDR_A, amount: 100000000n }],
      ADDR_B,
      50
    )
    assert.equal(result.swaps.length, 0)
    assert.ok(result.outputTokens.includes(ADDR_A))
    assert.ok(result.sweepTokens.includes(ADDR_A))
  } finally {
    globalThis.fetch = prevFetch
    globalThis.window = prevWindow
  }
})

test('isNftStrategyWhitelisted reads the SickleRegistry once per chain and fails open', async () => {
  const calls = []
  const provider = result => ({
    request: async ({ method, params }) => {
      if (method !== 'eth_call') throw new Error(`unexpected ${method}`)
      calls.push(params[0])
      if (result instanceof Error) throw result
      return result
    },
  })
  const yes = '0x' + '0'.repeat(63) + '1'
  const no = '0x' + '0'.repeat(64)
  const arb = SICKLE_CHAINS[42161]

  clearWhitelistCache()
  assert.equal(await isNftStrategyWhitelisted(42161, provider(yes)), true)
  assert.equal(calls[0].to, arb.sickleRegistry)
  assert.ok(calls[0].data.endsWith(arb.nftStrategy.slice(2)))
  // cached: a provider that now says "no" is not asked
  assert.equal(await isNftStrategyWhitelisted('0xa4b1', provider(no)), true)
  assert.equal(calls.length, 1)

  clearWhitelistCache()
  assert.equal(await isNftStrategyWhitelisted(42161, provider(no)), false)

  // an RPC failure counts as whitelisted and is not cached
  clearWhitelistCache()
  assert.equal(await isNftStrategyWhitelisted(42161, provider(new Error('rpc down'))), true)
  assert.equal(await isNftStrategyWhitelisted(42161, provider(no)), false)

  // unknown chain: nothing to check
  assert.equal(await isNftStrategyWhitelisted(999999, provider(no)), true)
  clearWhitelistCache()
})

test('nftWithdrawalMinimum and planRemoval mirror the quote API (applySlippage, default 0.5%, scaled retries)', () => {
  assert.equal(nftWithdrawalMinimum(1_000_000n, 50), 995_000n)
  assert.equal(nftWithdrawalMinimum(1_000_000n, 30), 997_000n)
  assert.equal(nftWithdrawalMinimum(0n, 50), 0n)

  // No slippage of its own (exit to underlying, rebalance, move): the default 0.5% on each token
  const plain = planRemoval([2_000_000n, 0n])
  assert.deepEqual(plain.minimums, [1_990_000n, 0n])
  assert.deepEqual(plain.residuals, [10_000n, 0n])

  // An out-of-range position gets a minimum too (nothing is spent at the exact amount any more)
  assert.equal(planRemoval([0n, 777n], { slippageBps: 100 }).minimums[1], 769n)

  // A retry scales the amounts first, then applies the slippage; the residual is taken from the unscaled amount
  const retry = planRemoval([1_000_000n, 500_000n], { slippageBps: 50, swapInputScaleBps: 9700 })
  assert.deepEqual(retry.minimums, [965_150n, 482_575n])
  assert.deepEqual(retry.residuals, [34_850n, 17_425n])
  assert.equal(planRemoval([1_000_000n, 500_000n], { slippageBps: 50, swapInputScaleBps: 9000 }).minimums[0], 895_500n)
})
