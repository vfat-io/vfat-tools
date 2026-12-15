import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { encodeFunctionData, decodeAbiParameters, getAddress } from 'viem'
import * as B from '../src/js/sickle/builder.js'
import { SICKLE_CHAINS } from '../src/js/sickle/chains.js'
import { createWorld, installGlobals, ACTIONS, ARB, MERKL_DISTRIBUTOR, NFT_MANAGER, PROOF, SICKLE, USDC, WETH } from './helpers/sickle-fakes.mjs'

// Calldata of every action on the fake chain, recorded from the builder before the claims list and Merkl existed.
const BASELINE = JSON.parse(fs.readFileSync(new URL('./fixtures/sickle-local-baseline.json', import.meta.url), 'utf8'))
const NAMES = Object.keys(ACTIONS)
const PROOF_B = '0x' + 'cd'.repeat(32)
const E18 = 10n ** 18n

const MERKL_TUPLE = [{
  type: 'tuple',
  components: [
    { name: 'claimTokens', type: 'address[]' },
    { name: 'amounts', type: 'uint256[]' },
    { name: 'proofs', type: 'bytes32[][]' },
    { name: 'feeClaimExtraData', type: 'bytes' },
  ],
}]

async function build(world, name, extra) {
  const restore = installGlobals(world)
  try {
    return await ACTIONS[name](B, world, extra)
  } finally {
    restore()
  }
}

// Merkl rewards of the Sickle: ARB (outside the pool) 5 cumulative, 2 already claimed; WETH (a pool token) 3 cumulative.
function withMerkl(world, { arb = true, weth = false } = {}) {
  world.state.merkl = [
    ...(arb ? [{ token: getAddress(ARB), amount: (5n * E18).toString(), proofs: [PROOF] }] : []),
    ...(weth ? [{ token: getAddress(WETH), amount: (3n * E18).toString(), proofs: [PROOF_B] }] : []),
  ]
  world.state.claimed = { [ARB]: 2n * E18 }
  return world
}

const positionOf = data => data.args[0].position ?? data.args[0]
const simpleHarvestOf = data => {
  const a = data.args
  return data.functionName === 'simpleHarvest' ? a[1] : data.functionName === 'simpleExit' ? a[1] : (a[0].harvest?.harvest ?? a[1]?.harvest ?? a[1])
}
const swapsIn = data => (data.args[0].harvest ?? data.args[1]).swaps.map(s => [s.tokenIn, s.amountIn.toString()])

test('without pending Merkl rewards every action builds exactly the calldata it built before', async () => {
  mock.method(console, 'warn', () => {})
  const cases = {
    'no rewards': w => { w.state.merkl = [] },
    'proxy answers 502': w => { w.state.merkl = 502 },
    'claimed() reverts': w => { withMerkl(w); w.state.claimedFails = true },
    'everything already claimed': w => { withMerkl(w); w.state.claimed = { [ARB]: 5n * E18 } },
  }
  for (const [label, setup] of Object.entries(cases)) {
    for (const name of NAMES) {
      const world = createWorld()
      setup(world)
      const notices = []
      const data = await build(world, name, { onNotice: m => notices.push(m) })
      assert.equal(encodeFunctionData(data), BASELINE[name].hex, `${name} (${label}) differs from the baseline`)
      // A failed lookup (proxy down, route missing, claimed() reverting) is the console's business: no rewards are known to be left out.
      assert.equal(notices.length, 0, `${name} (${label}) notices: ${notices}`)
    }
  }
})

test('the proxy is asked about the Sickle holding the NFT, once per action, and not on chains without a distributor', async () => {
  mock.method(console, 'warn', () => {})
  const world = createWorld()
  await build(world, 'claim-underlying')
  assert.deepEqual(world.state.requests.filter(r => r.startsWith('/api/merkl-rewards')), [`/api/merkl-rewards?chainid=42161&address=${getAddress(SICKLE)}`])

  assert.equal(SICKLE_CHAINS[42161].merklDistributor, MERKL_DISTRIBUTOR)
  assert.equal(SICKLE_CHAINS[59144].merklDistributor, undefined)
})

test('a pending Merkl reward moves the farm to the distributor and claims it with its CUMULATIVE amount', async () => {
  mock.method(console, 'warn', () => {})
  for (const name of NAMES) {
    const data = await build(withMerkl(createWorld(), { weth: true }), name)
    assert.equal(positionOf(data).farm.stakingContract, MERKL_DISTRIBUTOR, `${name} position.farm`)
    assert.equal(positionOf(data).farm.poolIndex, 0n)
    assert.equal(positionOf(data).nft, NFT_MANAGER)
    if (data.functionName === 'move') assert.equal(data.args[0].deposit.farm.stakingContract, MERKL_DISTRIBUTOR, 'move deposit.farm')

    const harvest = simpleHarvestOf(data)
    const [claim] = decodeAbiParameters(MERKL_TUPLE, harvest.extraData)
    // Compound too: its zap-in swaps ARB (outside the pool) into the pool tokens.
    assert.deepEqual(claim.claimTokens.map(t => t.toLowerCase()), [ARB, WETH], `${name} claim tokens (lower-cased)`)
    assert.deepEqual(claim.amounts, [5n * E18, 3n * E18], `${name} cumulative amounts`)
    assert.deepEqual(claim.proofs, [[PROOF], [PROOF_B]])
    assert.equal(claim.feeClaimExtraData, '0x')
    // A Merkl token already in the pool adds nothing to rewardTokens; the other follows the pool tokens.
    assert.deepEqual(harvest.rewardTokens, [WETH, USDC, ARB], `${name} rewardTokens`)
  }
})

test('swapped harvests swap each claim on its own with its PENDING amount; in-kind ones sweep every claim token', async () => {
  mock.method(console, 'warn', () => {})
  const world = withMerkl(createWorld(), { weth: true })
  // fees: 0.001 WETH + 5 USDC; Merkl: 3 ARB pending (5 - 2 claimed) and 3 WETH (never claimed)
  const toUsdc = await build(world, 'claim-usdc')
  assert.deepEqual(swapsIn(toUsdc), [[WETH, (E18 / 1000n).toString()], [ARB, (3n * E18).toString()], [WETH, (3n * E18).toString()]])
  const harvest = toUsdc.args[1]
  assert.deepEqual(harvest.outputTokens, [USDC])
  assert.deepEqual(harvest.sweepTokens, [USDC, WETH, ARB])

  const underlying = await build(world, 'exit-underlying')
  assert.deepEqual(underlying.args[1].outputTokens, [WETH, USDC, ARB])
  assert.deepEqual(underlying.args[1].sweepTokens, [WETH, USDC, ARB])
  assert.deepEqual(underlying.args[3], [WETH, USDC, ARB])
  assert.deepEqual(underlying.args[1].swaps, [])

  const toNative = await build(world, 'exit-native')
  assert.deepEqual(toNative.args[3].slice(0, 1), ['0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'])
  assert.ok(toNative.args[3].includes(ARB) && !toNative.args[3].includes(WETH))
})

test('a position with pending Merkl rewards but no fees is still claimed, compounded and exited', async () => {
  mock.method(console, 'warn', () => {})
  const noFees = w => { w.state.fees = [0n, 0n]; return w }
  await assert.rejects(build(noFees(createWorld()), 'claim-underlying'), /no fees to claim/)
  await assert.rejects(build(noFees(createWorld()), 'claim-native'), /no fees to claim/)
  await assert.rejects(build(noFees(createWorld()), 'compound'), /no fees to compound/)

  const claimed = await build(noFees(withMerkl(createWorld())), 'claim-underlying')
  assert.equal(claimed.functionName, 'simpleHarvest')
  assert.equal(positionOf(claimed).farm.stakingContract, MERKL_DISTRIBUTOR)
  const toNative = await build(noFees(withMerkl(createWorld())), 'claim-native')
  assert.deepEqual(swapsIn(toNative), [[ARB, (3n * E18).toString()]])

  // Compound adds what Merkl pays in a pool token (the fees are zero here): 3 WETH less the 0.9% harvest fee.
  const compounded = await build(noFees(withMerkl(createWorld(), { arb: false, weth: true })), 'compound')
  const reference = await build(createWorld(), 'compound')
  assert.equal(positionOf(compounded).farm.stakingContract, MERKL_DISTRIBUTOR)
  assert.ok(compounded.args[1].zap.addLiquidityParams.amount0Min > reference.args[1].zap.addLiquidityParams.amount0Min)
  assert.ok(compounded.args[1].zap.swaps[0].amountIn > 1n * E18 && compounded.args[1].zap.swaps[0].amountIn < 3n * E18)
})

test('compound swaps a Merkl reward that is not a pool token into the pool tokens, split by what the range needs', async () => {
  mock.method(console, 'warn', () => {})
  const data = await build(withMerkl(createWorld()), 'compound')
  const swaps = data.args[1].zap.swaps.filter(s => s.tokenIn === ARB)
  // 3 ARB pending less the 0.9% harvest fee, all of it swapped, into both tokens of an in-range position
  assert.deepEqual(swaps.map(s => s.tokenOut).sort(), [USDC, WETH].sort())
  const spent = swaps.reduce((sum, s) => sum + s.amountIn, 0n)
  assert.ok(spent >= 3n * E18 * 991n / 1000n - 1n && spent <= 3n * E18 * 991n / 1000n, `ARB swapped ${spent}`)
  assert.equal(positionOf(data).farm.stakingContract, MERKL_DISTRIBUTOR)
  assert.ok(data.args[3].includes(ARB))

  // A reward too small to route is still claimed and swept, just not added; any other failure drops the claim (with a notice).
  const failWith = error => {
    const world = withMerkl(createWorld())
    const prev = world.fetchStub
    world.fetchStub = async (url, init) => String(url).includes('tokenIn=' + ARB) ? new Response(JSON.stringify({ error }), { status: 502 }) : prev(url, init)
    return world
  }
  for (const error of ['No swap route', 'Swap quote failed: Swap build failed (output amount is too small to process)']) {
    const notices = []
    const kept = await build(failWith(error), 'compound', { onNotice: m => notices.push(m) })
    assert.equal(positionOf(kept).farm.stakingContract, MERKL_DISTRIBUTOR, error)
    assert.equal(kept.args[1].zap.swaps.filter(s => s.tokenIn === ARB).length, 0)
    assert.ok(kept.args[3].includes(ARB))
    assert.deepEqual(notices, [])
  }
  // A swap service failure is not Merkl's: the build fails (try again) rather than silently dropping the claim.
  const notices = []
  await assert.rejects(build(failWith('Swap service is busy, please try again'), 'compound', { onNotice: m => notices.push(m) }), /busy/)
  assert.deepEqual(notices, [])
  // Any other failure of the reward's swap (here a rejected request) still drops the claim, with a notice.
  const bad = failWith('x')
  const prevFetch = bad.fetchStub
  bad.fetchStub = async (url, init) => String(url).includes('tokenIn=' + ARB) ? new Response(JSON.stringify({ error: 'tokenIn, tokenOut and sender must be distinct' }), { status: 400 }) : prevFetch(url, init)
  const dropped = await build(bad, 'compound', { onNotice: m => notices.push(m) })
  assert.equal(encodeFunctionData(dropped), BASELINE.compound.hex)
  assert.equal(notices.length, 1)
})

test('a Merkl claim too small to swap is kept in kind by swapped harvests, as the quote API does', async () => {
  mock.method(console, 'warn', () => {})
  const world = withMerkl(createWorld())
  const prev = world.fetchStub
  world.fetchStub = async (url, init) => String(url).includes('tokenIn=' + ARB) ? new Response(JSON.stringify({ error: 'Swap build failed (output amount is too small to process)' }), { status: 502 }) : prev(url, init)
  const notices = []
  for (const name of ['claim-usdc', 'claim-native', 'exit-usdc']) {
    const data = await build(world, name, { onNotice: m => notices.push(m) })
    assert.equal(positionOf(data).farm.stakingContract, MERKL_DISTRIBUTOR, `${name} keeps the claim`)
    const harvest = data.args[1].harvest ? data.args[1] : data.args[1]
    assert.ok(harvest.outputTokens.includes(ARB) && harvest.sweepTokens.includes(ARB), `${name} ARB kept in kind`)
    assert.equal(harvest.swaps.filter(s => s.tokenIn === ARB).length, 0)
  }
  assert.deepEqual(notices, [])
})

test('a stale Merkl proof is dropped when the simulation reverts, and the action goes ahead without it', async () => {
  mock.method(console, 'warn', () => {})
  for (const name of NAMES) {
    const world = withMerkl(createWorld(), { weth: true })
    // The strategy reverts whenever the calldata carries the proof.
    world.state.txReverts = (to, data) => data.includes(PROOF.slice(2))
    const notices = []
    const data = await build(world, name, { onNotice: m => notices.push(m) })
    assert.equal(encodeFunctionData(data), BASELINE[name].hex, `${name} without Merkl`)
    assert.equal(notices.length, 1, `${name} notices`)
    assert.match(notices[0], /Merkl/)
  }
})

test('a revert that is not Merkl\'s keeps the claim; a build that fails because of Merkl is retried without it', async () => {
  mock.method(console, 'warn', () => {})
  const world = withMerkl(createWorld())
  world.state.txReverts = () => true
  const data = await build(world, 'withdraw')
  assert.equal(positionOf(data).farm.stakingContract, MERKL_DISTRIBUTOR)

  // ARB has no route: the exit does not fail because of it
  const w2 = withMerkl(createWorld())
  const prev = w2.fetchStub
  w2.fetchStub = async (url, init) => String(url).includes('tokenIn=' + ARB) ? new Response(JSON.stringify({ error: 'No swap route' }), { status: 502 }) : prev(url, init)
  const notices = []
  const exit = await build(w2, 'exit-usdc', { onNotice: m => notices.push(m) })
  // exits keep an unroutable claim in kind (swept), so the claim stays
  assert.equal(positionOf(exit).farm.stakingContract, MERKL_DISTRIBUTOR)
  assert.deepEqual(notices, [])
  const w3 = withMerkl(createWorld())
  const prev3 = w3.fetchStub
  w3.fetchStub = async (url, init) => String(url).includes('tokenIn=' + ARB) ? new Response(JSON.stringify({ error: 'No swap route' }), { status: 502 }) : prev3(url, init)
  const claim = await build(w3, 'claim-usdc', { onNotice: m => notices.push(m) })
  assert.equal(encodeFunctionData(claim), BASELINE['claim-usdc'].hex)
  assert.equal(notices.length, 1)
})

test('a compound whose simulation reverts is retried with smaller swaps, and not returned when nothing works', async () => {
  mock.method(console, 'warn', () => {})
  mock.method(console, 'log', () => {})
  const world = createWorld()
  // (the client retries a reverting call, so the first calldata is what reverts)
  const seen = []
  world.state.txReverts = (to, data) => { if (!seen.length) seen.push(data); return data === seen[0] }
  const data = await build(world, 'compound')
  assert.notEqual(encodeFunctionData(data), seen[0], 'rebuilt')
  const reference = await build(createWorld(), 'compound')
  assert.ok(data.args[1].zap.swaps[0].amountIn < reference.args[1].zap.swaps[0].amountIn, 'smaller swap')

  const never = createWorld()
  never.state.txReverts = () => true
  await assert.rejects(build(never, 'compound'), /simulation failed at every swap size/)
})
