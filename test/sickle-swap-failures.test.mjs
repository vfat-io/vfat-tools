// A failed swap quote: only the aggregator's verdict that a claim can't be swapped keeps it in kind; a service failure (busy, 5xx, timeout,
// network, unparsable answer) builds nothing, and does not make the Merkl claim silently drop either.
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { getAddress } from 'viem'
import * as B from '../src/js/sickle/builder.js'
import { createWorld, installGlobals, ACTIONS, ARB, PROOF, USDC, WETH } from './helpers/sickle-fakes.mjs'

const E18 = 10n ** 18n
// the fake chain's pending USDC fees: the claim's swap (the withdrawal's own swaps have other amounts)
const CLAIM = '5000000'
const json = (body, status = 200) => new Response(JSON.stringify(body), { status })

// The world, with the quote of `tokenIn` answered by `answer(url)` (a Response, or a thrown error) instead of the aggregator.
function failing(tokenIn, answer, extra = {}, amountIn) {
  const world = createWorld()
  Object.assign(world.state, extra)
  const prev = world.fetchStub
  world.fetchStub = async (url, init) => {
    const u = new URL(String(url), 'https://vfat.tools')
    return u.pathname === '/api/swap-quote' && u.searchParams.get('tokenIn').toLowerCase() === tokenIn && (amountIn === undefined || u.searchParams.get('amountIn') === amountIn) ? answer(u) : prev(url, init)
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

const TRANSIENT = {
  'busy (503)': () => json({ error: 'Swap service is busy, please try again', code: 'BUSY' }, 503),
  'busy from an older proxy (no code)': () => json({ error: 'Swap service is busy, please try again' }, 503),
  'a stale build (502)': () => json({ error: 'Swap build failed (route is stale)', code: 'BUILD_FAILED' }, 502),
  'rate limited (429)': () => json({ error: 'Too many requests' }, 429),
  'a gateway error (500, html)': () => new Response('<html>oops</html>', { status: 500 }),
  'an unparsable answer (200)': () => new Response('not json', { status: 200 }),
  'a network error': () => { throw new TypeError('fetch failed') },
  'a timeout': () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }) },
}

test('an exit to a token is not built when a quote fails for a service reason: nothing is kept unswapped', async () => {
  mock.method(console, 'warn', () => {})
  for (const [label, answer] of Object.entries(TRANSIENT)) {
    await assert.rejects(build(failing(USDC, answer, {}, CLAIM), 'exit-native'), /try again|busy/i, label)
    await assert.rejects(build(failing(USDC, answer), 'claim-native'), /try again|busy/i, `claim: ${label}`)
  }
})

test('an exit to a token keeps a claim the aggregator says it can not swap', async () => {
  mock.method(console, 'warn', () => {})
  const verdicts = {
    'no route': () => json({ error: 'No swap route (route not found)', code: 'NO_ROUTE' }, 502),
    'no route from an older proxy': () => json({ error: 'No swap route (route not found)' }, 502),
    'zero output': () => json({ error: 'Swap route returned zero output amount', code: 'ZERO_OUTPUT' }, 502),
    'price impact too high': () => json({
      router: '0x6131b5fae19ea4f9d964eac0408e4408b66337b5', tokenIn: USDC, tokenOut: WETH, amountIn: '5000000', amountOut: '1', minAmountOut: '1',
      amountInUsd: 5, amountOutUsd: 0, data: '0x01', hops: [],
    }),
    'a router the Sickle does not whitelist': () => json({
      router: '0x00000000000000000000000000000000000000aa', tokenIn: USDC, tokenOut: WETH, amountIn: '5000000', amountOut: '1', minAmountOut: '1',
      amountInUsd: 5, amountOutUsd: 5, data: '0x01', hops: [],
    }),
  }
  for (const [label, answer] of Object.entries(verdicts)) {
    const data = await build(failing(USDC, answer, {}, CLAIM), 'exit-native')
    assert.deepEqual(data.args[1].swaps.map(s => s.tokenIn), [], `${label}: nothing to swap`)
    assert.ok(data.args[1].outputTokens.includes(USDC), `${label}: the claim stays as USDC`)
  }
})

test('a reward a transient swap failure hit does not make the Merkl claim drop silently; a verdict still does, with a notice', async () => {
  mock.method(console, 'warn', () => {})
  const withMerkl = world => {
    world.state.merkl = [{ token: getAddress(ARB), amount: (5n * E18).toString(), proofs: [PROOF] }]
    world.state.claimed = { [ARB]: 2n * E18 }
    return world
  }
  for (const [label, answer] of Object.entries(TRANSIENT)) {
    const notices = []
    await assert.rejects(build(withMerkl(failing(ARB, answer)), 'claim-native', { onNotice: m => notices.push(m) }), /try again|busy/i, label)
    assert.deepEqual(notices, [], `${label}: no notice about dropping Merkl`)
  }
  const notices = []
  const data = await build(withMerkl(failing(ARB, () => json({ error: 'Swap build failed (nope)', code: 'ZERO_OUTPUT' }, 502))), 'claim-native', { onNotice: m => notices.push(m) })
  assert.equal(data.functionName, 'harvest')
  assert.equal(notices.length, 0, 'a zero-output verdict keeps the Merkl claim in kind')
})

test('compound and a reward split fail on a service error instead of skipping the reward', async () => {
  mock.method(console, 'warn', () => {})
  const world = failing(ARB, TRANSIENT['busy (503)'], {
    merkl: [{ token: getAddress(ARB), amount: (5n * E18).toString(), proofs: [PROOF] }], claimed: { [ARB]: 2n * E18 },
  })
  await assert.rejects(build(world, 'compound'), /busy/)
  const gone = failing(ARB, () => json({ error: 'No swap route (route not found)', code: 'NO_ROUTE' }, 502), {
    merkl: [{ token: getAddress(ARB), amount: (5n * E18).toString(), proofs: [PROOF] }], claimed: { [ARB]: 2n * E18 },
  })
  assert.equal((await build(gone, 'compound')).functionName, 'compound')
})
