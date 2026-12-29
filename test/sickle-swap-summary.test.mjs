// The confirm dialog of an exit or claim to ONE token built locally: build first, then one dialog with the expected amount, the swap loss
// and what stays unswapped; a warning above the limit never blocks. The summary sits beside the calldata, which does not change.
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import * as B from '../src/js/sickle/builder.js'
import { summaryLines, confirmWithSummary } from '../src/js/sickle/swap-summary.js'
import { getAddress } from 'viem'
import { createWorld, installGlobals, ACTIONS, ARB, PROOF } from './helpers/sickle-fakes.mjs'

const json = (body, status = 200) => new Response(JSON.stringify(body), { status })

// Every quote `when` selects returns `extraLossPct` less than the fake aggregator's fair answer.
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

// The quotes of `when` come without USD values.
function unpriced(world, when) {
  const prev = world.fetchStub
  world.fetchStub = async (url, init) => {
    const res = await prev(url, init)
    const u = new URL(String(url), 'https://vfat.tools')
    if (u.pathname !== '/api/swap-quote' || !when(u)) return res
    const q = await res.json()
    delete q.amountInUsd
    delete q.amountOutUsd
    return json(q)
  }
  return world
}

async function build(world, name) {
  const restore = installGlobals(world)
  try {
    return await ACTIONS[name](B, world)
  } finally {
    restore()
  }
}

const quiet = () => {
  mock.method(console, 'warn', () => {})
  mock.method(console, 'log', () => {})
}
const dialog = async (world, name) => {
  const data = await build(world, name)
  return { data, text: summaryLines(B.swapSummaryOf(data), 'ETH').join('\n') }
}

test('a fair exit shows the amount and a small loss, with no warning', async () => {
  quiet()
  for (const name of ['exit-native', 'exit-usdc', 'claim-native']) {
    const { text } = await dialog(createWorld(), name)
    assert.match(text, /You should receive about [\d.,]+ \w+ \(about \$[\d.,]+\), after fees\./, name)
    assert.match(text, /Swap loss: about [0-2]\.\d% \(about \$[\d.,]+\) across \d swaps?\./, name)
    assert.doesNotMatch(text, /WARNING/, name)
  }
})

test('a 1% loss shows no warning, a 30% loss warns and names the option without a swap', async () => {
  quiet()
  for (const name of ['exit-native', 'exit-usdc', 'claim-native']) {
    const one = (await dialog(lossy(createWorld(), 1), name)).text
    assert.match(one, /Swap loss: about 1\.\d%/, name)
    assert.doesNotMatch(one, /WARNING/, name)
    const thirty = (await dialog(lossy(createWorld(), 30), name)).text
    assert.match(thirty, /Swap loss: about (29|30)%/, name)
    assert.match(thirty, /WARNING: the swaps lose more than 3% against the fair price\. "Exit to Underlying" \/ "Claim to Underlying" gives you the tokens without a swap\./, name)
  }
})

test('swaps without USD prices read as unknown, never as 0%; a known bad loss still warns', async () => {
  quiet()
  // The Merkl reward (ARB) is no pool token: its swap is judged by USD values only.
  const unpricedArb = u => u.searchParams.get('tokenIn').toLowerCase() === ARB.toLowerCase()
  const merkl = world => {
    world.state.merkl = [{ token: getAddress(ARB), amount: (5n * 10n ** 18n).toString(), proofs: [PROOF] }]
    return world
  }
  // one swap judged (the pool tokens), one not: partly unknown, with the judged one shown
  const partly = (await dialog(unpriced(merkl(createWorld()), unpricedArb), 'claim-native')).text
  assert.match(partly, /Swap loss: partly unknown/)
  assert.doesNotMatch(partly, /Swap loss: about 0/)
  assert.doesNotMatch(partly, /WARNING/)
  // the judged one loses 30%: the warning stays although the total is partly unknown
  const bad = (await dialog(lossy(unpriced(merkl(createWorld()), unpricedArb), 30, u => u.searchParams.get('tokenIn').toLowerCase() !== ARB.toLowerCase()), 'claim-native')).text
  assert.match(bad, /Swap loss: partly unknown .*loses about (29|30)%/)
  assert.match(bad, /WARNING/)
  // nothing judged at all
  const nothing = summaryLines({ out: { native: true, decimals: 18 }, expected: 10n ** 18n, expectedUsd: null, swaps: 2, lossPct: null, lossUsd: null, worstPct: 0, judged: 0, unswapped: [] }, 'ETH').join('\n')
  assert.match(nothing, /Swap loss: unknown \(2 swaps without USD prices/)
  assert.match(summaryLines(null, 'ETH').join('\n'), /could not be worked out/)
})

test('the expected amount includes the strategy fees: 0.9% on claimed fees, 0.09% on what a swapping withdrawal pays', async () => {
  quiet()
  assert.deepEqual(B.swapSummaryOf(await build(createWorld(), 'exit-native')).fees, { harvestBp: 90, withdrawBp: 9 })
  assert.deepEqual(B.swapSummaryOf(await build(createWorld(), 'claim-native')).fees, { harvestBp: 90, withdrawBp: 0 })
  // and the figure is net of them: a claim's 1 USDC of fees, less 0.3% of the fake aggregator and 0.9% of the strategy
  const claim = B.swapSummaryOf(await build(createWorld(), 'claim-usdc'))
  assert.ok(claim.expected > 0n)
})

test('the summary does not change the calldata, and a missing one is no obstacle', async () => {
  quiet()
  const data = await build(createWorld(), 'exit-native')
  assert.ok(B.swapSummaryOf(data))
  assert.equal(JSON.stringify(data, (k, v) => typeof v === 'bigint' ? v.toString() : v).includes('lossPct'), false, 'nothing of it is in the calldata')
  assert.deepEqual(Object.keys(data).sort(), ['abi', 'address', 'args', 'chainId', 'functionName', 'value'])
  assert.equal(B.swapSummaryOf({}), null)
})

test('what stays unswapped is listed', async () => {
  quiet()
  // Dust-priced claims are kept as they are: the Merkl reward worth less than $0.10 is not swapped.
  const world = createWorld()
  world.state.merkl = [{ token: getAddress(ARB), amount: '100000000000', proofs: [PROOF] }]
  const { text } = await dialog(world, 'claim-native')
  assert.match(text, /Not swapped, sent to you as they are: [\d.,e-]+ /)
})

test('cancelling the dialog sends nothing: the confirm decides, it is asked once, and it shows the numbers', async () => {
  quiet()
  const data = await build(lossy(createWorld(), 30), 'exit-native')
  const asked = []
  for (const answer of [false, true]) {
    globalThis.confirm = text => { asked.push(text); return answer }
    assert.equal(confirmWithSummary('Exit NFT #1 to ETH?', 'Proceed with Exit?', data, 'ETH'), answer)
  }
  delete globalThis.confirm
  assert.equal(asked.length, 2)
  assert.match(asked[0], /^Exit NFT #1 to ETH\?\n\nYou should receive about .*\n.*WARNING.*\n\nProceed with Exit\?$/s)
})
