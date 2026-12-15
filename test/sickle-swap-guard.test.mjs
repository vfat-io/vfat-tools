// The balancing swaps of compound and rebalance/move must not lose more than MAX_BALANCING_SWAP_LOSS_PCT against the fair price
// (the pool price for the pool's tokens, the aggregator's USD values for others): a route over it is skipped, the next candidate is
// tried, and with none left the build refuses with an error the page shows (no SDK fallback, Merkl not silently dropped).
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress } from 'viem'
import * as B from '../src/js/sickle/builder.js'
import { createWorld, installGlobals, ACTIONS, ARB, PROOF, USDC, WETH } from './helpers/sickle-fakes.mjs'

const E18 = 10n ** 18n
const json = (body, status = 200) => new Response(JSON.stringify(body), { status })
const LIMIT = B.MAX_BALANCING_SWAP_LOSS_PCT

// Every quote `when` selects returns `extraLossPct` less than the fake aggregator's fair answer (which itself loses its 0.3% fee).
function lossy(world, extraLossPct, when = () => true) {
  const prev = world.fetchStub
  world.fetchStub = async (url, init) => {
    const res = await prev(url, init)
    const u = new URL(String(url), 'https://vfat.tools')
    if (u.pathname !== '/api/swap-quote' || !when(u)) return res
    const q = await res.json()
    const keep = BigInt(Math.round((100 - extraLossPct) * 1000))
    q.amountOut = (BigInt(q.amountOut) * keep / 100000n).toString()
    q.minAmountOut = (BigInt(q.minAmountOut) * keep / 100000n).toString()
    q.amountOutUsd = q.amountOutUsd * (100 - extraLossPct) / 100
    return json(q)
  }
  return world
}

async function build(world, name, extra) {
  const restore = installGlobals(world)
  try {
    return await ACTIONS[name](B, world, extra)
  } finally {
    restore()
  }
}

const swapQuotes = world => world.state.requests.filter(r => r.startsWith('/api/swap-quote'))
const withoutPool = r => r.includes('excludedPools')

test('a balancing swap that loses more than the limit is refused with an error the page shows', async () => {
  mock.method(console, 'warn', () => {})
  mock.method(console, 'log', () => {})
  for (const name of ['compound', 'move']) {
    const world = lossy(createWorld(), 10)
    await assert.rejects(build(world, name), error => {
      assert.match(error.message, /would lose about 10\.\d%/, name)
      assert.match(error.message, /different range, or exit the position instead/, name)
      assert.equal(error.userFacing, true, 'the wrappers show it instead of falling back to the SDK')
      assert.equal(error.code, 'SWAP_LOSS')
      return true
    })
  }
})

test('a candidate over the limit is skipped and the next one is used', async () => {
  mock.method(console, 'warn', () => {})
  mock.method(console, 'log', () => {})
  for (const name of ['move', 'compound']) {
    // The plain route and its smaller retries lose 10%; the route around the position's pool is at a fair price.
    const world = lossy(createWorld(), 10, u => !u.searchParams.has('excludedPools'))
    const data = await build(world, name)
    const quotes = swapQuotes(world)
    const first = quotes.findIndex(withoutPool)
    assert.ok(first > 0, `${name}: the plain candidates are tried first`)
    assert.ok(quotes.slice(first).every(withoutPool), `${name}: then the routes around the pool, which pass`)
    assert.ok(data.functionName, name)
  }
})

test('the limit is measured beyond the pool\'s fee: 1% fee pool passes where a 0.05% one is refused', async () => {
  mock.method(console, 'warn', () => {})
  mock.method(console, 'log', () => {})
  // The fake aggregator loses 0.3% to fees; add 3.0% on top: 3.25% against a 0.05% pool, 2.3% against a 1% pool.
  await assert.rejects(build(lossy(createWorld(), 3.0), 'move'), /would lose about 3\.\d%/)
  const onePct = lossy(createWorld(), 3.0)
  onePct.state.feeTier = 10000
  assert.ok((await build(onePct, 'move')).functionName)
  // just under the limit passes on a plain pool
  const under = lossy(createWorld(), LIMIT - 0.5)
  assert.ok((await build(under, 'move')).functionName)
})

test('dust swaps and swaps that cannot be judged pass; a reward outside the pool is judged by USD', () => {
  const ctx = { tokens: [WETH, USDC] }
  const state = { sqrtPriceX96: 1n << 96n, fee: 500 }
  // equal price: 1 raw in, 0.5 raw out would be a 50% loss
  const pair = { tokenIn: WETH, tokenOut: USDC, amountIn: 1_000_000n, amountOut: 500_000n }
  assert.equal(B.balancingSwapLoss(ctx, state, pair), 50 - 0.05)
  assert.equal(B.balancingSwapLoss(ctx, state, { ...pair, amountInUsd: 0.05, amountOutUsd: 0.01 }), null, 'dust')
  assert.equal(B.balancingSwapLoss(ctx, state, { ...pair, amountOut: 1_000_000n }), -0.05, 'a gain is no loss')
  // a reward in another token: USD values
  const reward = { tokenIn: ARB, tokenOut: USDC, amountIn: 5n * E18, amountOut: 1n, amountInUsd: 100, amountOutUsd: 94 }
  assert.equal(B.balancingSwapLoss(ctx, state, reward), 6)
  assert.equal(B.balancingSwapLoss(ctx, state, { ...reward, amountOutUsd: undefined }), null, 'no USD values: cannot be judged')
})

test('a reward swap that loses too much refuses the compound, and the Merkl claim is not silently dropped', async () => {
  const warn = mock.method(console, 'warn', () => {})
  mock.method(console, 'log', () => {})
  const world = lossy(createWorld(), 10, u => u.searchParams.get('tokenIn').toLowerCase() === ARB)
  world.state.merkl = [{ token: getAddress(ARB), amount: (5n * E18).toString(), proofs: [PROOF] }]
  world.state.claimed = { [ARB]: 2n * E18 }
  const notices = []
  await assert.rejects(build(world, 'compound', { onNotice: m => notices.push(m) }), error => error.code === 'SWAP_LOSS' && error.userFacing === true)
  assert.equal(notices.length, 0, 'no "goes ahead without claiming" notice')
  assert.equal(warn.mock.calls.some(c => String(c.arguments[0]).includes('building it without')), false)
})

test('exits and claims to one token are not held to the limit', async () => {
  mock.method(console, 'warn', () => {})
  for (const name of ['exit-native', 'exit-usdc', 'claim-native', 'claim-usdc']) {
    assert.ok((await build(lossy(createWorld(), 30), name)).functionName, name)
  }
})
