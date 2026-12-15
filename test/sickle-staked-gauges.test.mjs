// Positions in Slipstream gauges (Aerodrome on Base) and Shadow's gauge farm (Sonic): the gate, the on-chain checks of what the page says
// (a fake gauge, someone else's Sickle), the gauge's reward in every claim, no LP fees, Shadow's xSHADOW conversion and its gauge lookup
// from the generic page's pool address.
import { test, mock, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { decodeFunctionData, encodeFunctionResult, decodeAbiParameters, encodeAbiParameters, toFunctionSelector } from 'viem'
import * as B from '../src/js/sickle/builder.js'
import { SICKLE_CHAINS } from '../src/js/sickle/chains.js'
import { createWorld, installGlobals, ACTIONS, POOL, SICKLE, WALLET, WETH, USDC } from './helpers/sickle-fakes.mjs'

const ZERO = '0x0000000000000000000000000000000000000000'
const MAX128 = (1n << 128n) - 1n
const E18 = 10n ** 18n
const COLLECT = toFunctionSelector('collect((uint256,address,uint128,uint128))')

// Base: Aerodrome
const BASE = 8453
const AERO_NPM = '0x827922686190790b37229fd06084350e74485b72'
const AERO_VOTER = '0x16613524e02ad97edfef371bc883f2f5d6c480a5'
const AERO = '0x940181a94a35a4569e4529a3cdfb74e38fd98631'
const GAUGE = '0x00000000000000000000000000000000000000e1'
const FAKE_GAUGE = '0x00000000000000000000000000000000000000e9'
const CL_FACTORY = '0x00000000000000000000000000000000000000f1'

// Sonic: Shadow
const SONIC = 146
const SHADOW_NPM = '0x12e66c8f215ddd5d48d150c8f46ad0c6fb0f4406'
const SHADOW_VOTER = '0x9f59398d0a397b2eeb8a6123a6c7295cb0b0062d'
const SHADOW_FACTORY = '0xcd2d0637c94fe77c2896bbcbb174ceffb08de6d7'
const XSHADOW = '0x5050bc082ff4a74fb6b0b04385defddb114b2424'
const X33 = '0x3333111a391cc08fa51353e9195526a70b333333' // never swapped: the Sickle never gets it
const SHADOW = '0x3333b97138d4b086720b5ae8a7844b1345a33333'
const WS = '0x039e2fb66102314ce7b64ce5ce3e5183bc94ad38'
const GEMS = '0x5555b2733602ded58d47b8d3d989e631cbee5555'
const SHADOW_GAUGE = '0x00000000000000000000000000000000000000d1'

const abi = [
  { name: 'ownerOf', type: 'function', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'address' }] },
  { name: 'positions', type: 'function', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: Array.from({ length: 10 }, () => ({ type: 'uint256' })) },
  { name: 'admins', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'address' }] },
  { name: 'sickles', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'address' }] },
  { name: 'factory', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'getPool', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'int24' }], outputs: [{ type: 'address' }] },
  { name: 'isAlive', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'bool' }] },
  { name: 'isGauge', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'bool' }] },
  { name: 'poolForGauge', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'address' }] },
  { name: 'gaugeForPool', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'address' }] },
  { name: 'nft', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'rewardToken', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'stakedContains', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { name: 'earned', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'uint256' }] },
  { name: 'getRewardTokens', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address[]' }] },
  { name: 'tickSpacingToFee', type: 'function', stateMutability: 'view', inputs: [{ type: 'int24' }], outputs: [{ type: 'uint24' }] },
  { name: 'tickSpacingInitialFee', type: 'function', stateMutability: 'view', inputs: [{ type: 'int24' }], outputs: [{ type: 'uint24' }] },
  { name: 'isUnlocked', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { name: 'ratio', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
]

/**
 * The fake chain of fakes.mjs plus a Voter, a gauge and the SickleFactory of a gauge chain.
 * `shadow`: a Shadow world (the NFT stays with the Sickle, the gauge pays per token) instead of a Slipstream one.
 */
function gaugeWorld(shadow, overrides = {}) {
  const world = createWorld()
  const chain = SICKLE_CHAINS[shadow ? SONIC : BASE]
  const state = Object.assign(world.state, shadow ? {
    nftOwner: SICKLE, gauge: SHADOW_GAUGE, voterGauge: SHADOW_GAUGE, voterIsGauge: true, voterPoolOf: POOL, derivedPool: POOL, admin: WALLET, walletSickle: SICKLE,
    listed: [SHADOW, XSHADOW, GEMS, WS], earned: { [XSHADOW]: 1000n * E18, [SHADOW]: 20n * E18, [GEMS]: 5n * E18 }, unlocked: true, x33Ratio: 2973013006635432634n,
  } : {
    nftOwner: GAUGE, gaugeNft: AERO_NPM, gaugeReward: AERO, voterIsGauge: true, voterPoolOf: POOL, derivedPool: POOL, walletSickle: SICKLE, contains: true, earned: 7n * E18,
  }, overrides)
  const inner = world.provider.request
  const gaugeAddress = shadow ? SHADOW_GAUGE : GAUGE
  world.provider.request = async ({ method, params }) => {
    const { to, data } = params[0]
    const target = to.toLowerCase()
    const decoded = (() => { try { return decodeFunctionData({ abi, data }) } catch { return null } })()
    const result = (name, value) => encodeFunctionResult({ abi, functionName: name, result: value })
    const name = decoded?.functionName
    // the strategy of this chain: every simulated action succeeds
    if (target === chain.nftStrategy) return '0x'
    if (name === 'ownerOf') return result(name, state.nftOwner)
    // Shadow's positions(): no nonce/operator words, the tick spacing is the key
    if (name === 'positions' && shadow) return result(name, [BigInt(WETH), BigInt(USDC), 50n, BigInt.asUintN(256, -194500n), BigInt.asUintN(256, -193500n), state.liquidity, 0n, 0n, 0n, 0n])
    if (name === 'factory' && !shadow) return result(name, CL_FACTORY)
    if (name === 'getPool') return result(name, state.derivedPool)
    if (name === 'tickSpacingToFee' || name === 'tickSpacingInitialFee') return result(name, 500)
    if (target === chain.factory) return name === 'admins' ? result(name, state.admin ?? WALLET) : result(name, state.walletSickle)
    if (target === AERO_VOTER || target === SHADOW_VOTER) {
      if (name === 'isGauge') return result(name, state.voterIsGauge)
      if (name === 'isAlive') return result(name, state.alive ?? true)
      if (name === 'poolForGauge') return result(name, state.voterPoolOf)
      if (name === 'gaugeForPool') return result(name, state.voterGauge)
    }
    if (target === gaugeAddress || target === FAKE_GAUGE) {
      if (name === 'nft') return result(name, state.gaugeNft)
      if (name === 'rewardToken') return result(name, state.gaugeReward)
      if (name === 'stakedContains') return result(name, state.contains)
      if (name === 'getRewardTokens') return result(name, state.listed)
      if (name === 'earned') return result(name, shadow ? (state.earned[args(decoded)[0].toLowerCase()] ?? 0n) : state.earned)
    }
    if (target === X33) return name === 'isUnlocked' ? result(name, state.unlocked) : result(name, state.x33Ratio)
    return inner({ method, params })
  }
  world.poolData = {
    stakingAddress: shadow ? SHADOW_GAUGE : GAUGE, poolAddress: POOL, nftManagerAddress: shadow ? SHADOW_NPM : AERO_NPM, poolId: '0',
  }
  world.chainId = shadow ? SONIC : BASE
  return world
}
const args = decoded => decoded.args

async function build(world, name, extra) {
  const restore = installGlobals(world)
  try {
    return await ACTIONS[name](B, world, { chainId: world.chainId, ...extra })
  } finally {
    restore()
  }
}

afterEach(() => B.setAllowUnverifiedProfiles(false))

const harvestOf = data => data.functionName === 'rebalance' || data.functionName === 'move' ? data.args[0].harvest.harvest : data.functionName === 'compound' ? data.args[1].harvest : data.functionName === 'simpleHarvest' || data.functionName === 'simpleExit' ? data.args[1] : (data.args[1].harvest ?? data.args[1])
const positionOf = data => data.args[0].position ?? data.args[0]
const claimTokensOf = extraData => decodeAbiParameters([{ type: 'tuple', components: [{ type: 'address[]' }, { type: 'uint8' }] }], extraData)[0]

test('gauge builds are on where a position of that exact manager was compared; Shadow and the rest are off; a gauge needs a staking address that is not the pool and no pid', () => {
  const gauge = { stakingAddress: GAUGE, poolAddress: POOL, nftManagerAddress: AERO_NPM }
  const shadow = { stakingAddress: POOL, poolAddress: POOL, nftManagerAddress: SHADOW_NPM }
  const AERO_NEW = '0xe1f8cd9ac4e4a65f54f38a5cdafca44f6dd68b53'
  const VELO_A = '0x416b433906b1b72fa758e166e239c43d68dc6f29'
  const VELO_B = '0xf7f8ccce99ca2896ec75d3a399d152db96808399'
  // staked: Aerodrome 0x8279 (6395384...), Velodrome 0x416b (16853920, 3183793) and 0xf7f8 (1833066)
  assert.equal(B.canBuildLocally(BASE, gauge), true)
  assert.equal(B.canSwapLocallyFor(BASE, gauge), true)
  assert.equal(B.canBuildLocally(10, { ...gauge, nftManagerAddress: VELO_A }), true)
  assert.equal(B.canBuildLocally(10, { ...gauge, nftManagerAddress: VELO_B }), true)
  // no position of the new Aerodrome manager was compared: its gauge builds are off
  assert.equal(B.canBuildLocally(BASE, { ...gauge, nftManagerAddress: AERO_NEW }), false)
  // held: Aerodrome 0x8279 and 0xe1f8 and Velodrome 0x416b are on, Velodrome 0xf7f8 is off
  assert.equal(B.canBuildLocally(BASE, { ...gauge, stakingAddress: POOL }), true)
  assert.equal(B.canBuildLocally(BASE, { ...gauge, stakingAddress: POOL, nftManagerAddress: AERO_NEW }), true)
  assert.equal(B.canBuildLocally(10, { ...gauge, stakingAddress: POOL, nftManagerAddress: VELO_A }), true)
  assert.equal(B.canBuildLocally(10, { ...gauge, stakingAddress: POOL, nftManagerAddress: VELO_B }), false)
  assert.equal(B.canBuildLocally(BASE, { ...gauge, pid: 0 }), false, 'a pid means a MasterChef')
  // an NPM without a gauge profile: a staking address that is not the pool is not a held position
  assert.equal(B.canBuildLocally(BASE, { ...gauge, nftManagerAddress: '0xc741beb2156827704a1466575cca1cbf726a1178' }), false)
  // Shadow is off, held or gauge
  assert.equal(B.canBuildLocally(SONIC, shadow), false)
  assert.equal(B.canBuildLocally(SONIC, { ...shadow, stakingAddress: SHADOW_GAUGE }), false)
  B.setAllowUnverifiedProfiles(true)
  assert.equal(B.canBuildLocally(BASE, { ...gauge, nftManagerAddress: AERO_NEW }), true)
  assert.equal(B.canBuildLocally(10, { ...gauge, stakingAddress: POOL, nftManagerAddress: VELO_B }), true)
  // Shadow: the pool or a gauge as the staking address both go through the gauge lookup
  assert.equal(B.canBuildLocally(SONIC, shadow), true)
  assert.equal(B.canBuildLocally(SONIC, { ...shadow, stakingAddress: SHADOW_GAUGE }), true)
})

test('a fake gauge, a gauge of another pool or manager, and someone else\'s Sickle are refused on chain', async () => {
  mock.method(console, 'warn', () => {})
  B.setAllowUnverifiedProfiles(true)
  const refused = [
    ['a gauge the Voter does not know', { voterIsGauge: false }, /not a gauge of the protocol's Voter/],
    ['a gauge of another pool', { voterPoolOf: '0x00000000000000000000000000000000000000a9' }, /is the gauge of .*, not of/],
    ['a gauge of another manager', { gaugeNft: '0xc741beb2156827704a1466575cca1cbf726a1178' }, /not a gauge of this NFT manager/],
    ['a gauge that pays another token', { gaugeReward: '0x4200000000000000000000000000000000000006' }, /not the expected reward/],
    ['a pool the factory does not make of the position\'s tokens', { derivedPool: '0x00000000000000000000000000000000000000a9' }, /the position is in pool/],
    ['an NFT not in the gauge', { nftOwner: SICKLE }, /not staked in the gauge/],
    ['staked by another Sickle', { contains: false }, /not staked by your wallet's Sickle/],
    ['a wallet without a Sickle', { walletSickle: ZERO }, /no Sickle/],
  ]
  for (const [label, override, message] of refused) {
    await assert.rejects(build(gaugeWorld(false, override), 'withdraw', { account: WALLET }), message, label)
  }
  // the page's gauge is a contract the Voter never heard of, whatever it answers about itself
  const fake = gaugeWorld(false, { voterIsGauge: false })
  fake.poolData.stakingAddress = FAKE_GAUGE
  await assert.rejects(build(fake, 'withdraw'), /not a gauge of the protocol's Voter/)
  // a gauge staking needs the wallet: a gauge can't say who staked
  await assert.rejects(build(gaugeWorld(false), 'withdraw', { account: undefined }), /wallet address is needed/)
  const ok = await build(gaugeWorld(false), 'withdraw')
  assert.equal(ok.functionName, 'simpleExit')
})

test('a gauge claims its reward first, no LP fees and no Merkl; adds carry the tick spacing; compound is never in place', async () => {
  mock.method(console, 'warn', () => {})
  B.setAllowUnverifiedProfiles(true)
  for (const name of Object.keys(ACTIONS)) {
    const world = gaugeWorld(false)
    world.state.merkl = [{ token: '0x912ce59144191c1204e64559fe8253a0e49e6548', amount: '5', proofs: ['0x' + 'ab'.repeat(32)] }]
    const data = await build(world, name)
    assert.deepEqual(positionOf(data).farm, { stakingContract: GAUGE, poolIndex: 0n }, `${name} position.farm`)
    assert.equal(positionOf(data).nft, AERO_NPM)
    if (data.functionName === 'move') assert.deepEqual(data.args[0].deposit.farm, { stakingContract: GAUGE, poolIndex: 0n })
    const harvest = harvestOf(data)
    assert.deepEqual(harvest.rewardTokens, [AERO, WETH, USDC], `${name} reward order: the reward, then the pool tokens`)
    assert.equal(harvest.amount0Max, 0n, `${name} amount0Max`)
    assert.equal(harvest.amount1Max, 0n, `${name} amount1Max`)
    assert.equal(harvest.extraData, '0x')
    assert.equal(world.state.requests.filter(r => r.includes('merkl')).length, 0, `${name} asked Merkl`)
    assert.equal(world.state.calls.filter(c => c.data.startsWith(COLLECT)).length, 0, `${name} simulated a fee collect`)
    if (data.functionName === 'compound') assert.equal(data.args[2], false, 'inPlace')
  }
  // the tick spacing rides on every add (a fake `positions` word 4 is the key)
  const compound = await build(gaugeWorld(false), 'compound')
  assert.equal(compound.args[1].zap.addLiquidityParams.extraData, encodeAbiParameters([{ type: 'int24' }], [500]))
  // the pending reward is the only claim: nothing pending means nothing to claim
  await assert.rejects(build(gaugeWorld(false, { earned: 0n }), 'claim-underlying'), /no fees to claim/)
  const swapped = await build(gaugeWorld(false), 'claim-usdc')
  assert.deepEqual(swapped.args[1].swaps.map(s => [s.tokenIn, s.tokenOut, s.amountIn]), [[AERO, USDC, 7n * E18]])
  // the exit sweeps the reward with the pool tokens
  const exit = await build(gaugeWorld(false), 'exit-underlying')
  assert.deepEqual(exit.args[1].outputTokens, [AERO])
  assert.ok(exit.args[1].sweepTokens.includes(AERO) && exit.args[3].includes(AERO))
})

test('Shadow: the gauge farm, xSHADOW first then the gauge\'s rewards by address, zero fee maxima, the claim list in the extraData', async () => {
  mock.method(console, 'warn', () => {})
  B.setAllowUnverifiedProfiles(true)
  for (const name of Object.keys(ACTIONS)) {
    const world = gaugeWorld(true)
    const data = await build(world, name)
    assert.deepEqual(positionOf(data).farm, { stakingContract: SHADOW_GAUGE, poolIndex: 0n }, `${name} position.farm`)
    assert.equal(positionOf(data).nft, SHADOW_NPM)
    const harvest = harvestOf(data)
    // [xSHADOW, others ascending], then the pool tokens (xSHADOW is paid as SHADOW, which is already listed)
    assert.deepEqual(harvest.rewardTokens, [XSHADOW, WS, SHADOW, GEMS, WETH, USDC], `${name} rewardTokens`)
    assert.equal(harvest.amount0Max, 0n)
    assert.equal(harvest.amount1Max, 0n)
    const [list, behavior] = claimTokensOf(harvest.extraData)
    assert.deepEqual(list.map(t => t.toLowerCase()), [XSHADOW, WS, SHADOW, GEMS], `${name} claim list`)
    assert.equal(behavior, 0)
    if (data.functionName === 'compound') assert.equal(data.args[2], false)
  }
  // sweeps hold xSHADOW and SHADOW
  const exit = await build(gaugeWorld(true), 'exit-underlying')
  assert.ok([XSHADOW, SHADOW].every(t => exit.args[1].sweepTokens.includes(t) && exit.args[3].includes(t)))
  // a pool token the gauge owes the NFT but no longer lists is claimed too, in the list's address order
  const owed = await build(gaugeWorld(true, { earned: { [XSHADOW]: 0n, [SHADOW]: 1n, [USDC]: 5n } }), 'claim-underlying')
  assert.deepEqual(claimTokensOf(owed.args[1].extraData)[0].map(t => t.toLowerCase()), [XSHADOW, WS, SHADOW, GEMS, USDC])
})

test('Shadow plans pending xSHADOW as SHADOW at half (what the connector pays), merged with the SHADOW reward, whatever x33 says', async () => {
  mock.method(console, 'warn', () => {})
  B.setAllowUnverifiedProfiles(true)
  for (const unlocked of [true, false]) {
    const token = await build(gaugeWorld(true, { unlocked }), 'claim-usdc')
    const shadowSwaps = token.args[1].swaps.filter(s => s.tokenIn === SHADOW)
    assert.equal(shadowSwaps.length, 1)
    assert.equal(shadowSwaps[0].amountIn, 500n * E18 + 20n * E18, `x33 unlocked=${unlocked}: half of the xSHADOW plus the SHADOW reward`)
    assert.deepEqual(token.args[1].swaps.map(s => s.tokenIn), [SHADOW, GEMS], 'SHADOW stays where xSHADOW was claimed')
    assert.ok(token.args[1].swaps.every(s => s.tokenIn !== X33), 'x33 is never swapped: the Sickle never gets it')
  }
  // an odd amount rounds down: never more than the chain pays (which rounds up)
  assert.deepEqual(B.convertShadowRewards({ shadow: SHADOW }, 22945681022825901n), { token: SHADOW, amount: 11472840511412950n })
})

test('a closed gauge refuses compound and rebalance at once, with no quotes; withdraw, exit and claim stay', async () => {
  mock.method(console, 'warn', () => {})
  B.setAllowUnverifiedProfiles(true)
  for (const name of ['compound', 'rebalance', 'move']) {
    const world = gaugeWorld(false, { alive: false })
    await assert.rejects(build(world, name), error => {
      assert.equal(error.message, B.CLOSED_GAUGE_MESSAGE)
      assert.match(error.message, /withdraw or exit the position instead/)
      assert.equal(error.userFacing, true, 'the wrappers show it instead of falling back to the SDK')
      return true
    })
    assert.equal(world.state.requests.filter(r => r.includes('swap-quote')).length, 0, `${name} asked for quotes`)
  }
  for (const name of ['withdraw', 'exit-underlying', 'claim-underlying', 'claim-usdc', 'claim-native', 'exit-native', 'exit-usdc']) {
    assert.ok((await build(gaugeWorld(false, { alive: false }), name)).functionName, name)
  }
  // an open gauge still compounds
  assert.equal((await build(gaugeWorld(false, { alive: true }), 'compound')).functionName, 'compound')
})

test('Shadow looks the gauge up from the pool, so the generic page (pool as the staking address) still claims its rewards', async () => {
  mock.method(console, 'warn', () => {})
  B.setAllowUnverifiedProfiles(true)
  const generic = gaugeWorld(true)
  generic.poolData.stakingAddress = POOL
  for (const name of ['withdraw', 'claim-underlying', 'exit-underlying', 'compound']) {
    const data = await build(generic, name)
    assert.deepEqual(positionOf(data).farm, { stakingContract: SHADOW_GAUGE, poolIndex: 0n }, `${name} uses the gauge, not the NFT manager`)
    assert.notEqual(harvestOf(data).extraData, '0x', `${name} claims the gauge's rewards`)
  }
  // a gauge the page names must be the pool's
  const wrong = gaugeWorld(true)
  wrong.poolData.stakingAddress = FAKE_GAUGE
  await assert.rejects(build(wrong, 'withdraw'), /is not the gauge of/)
  await assert.rejects(build(gaugeWorld(true, { voterIsGauge: false }), 'withdraw'), /not a gauge of the protocol's Voter/)
  await assert.rejects(build(gaugeWorld(true, { derivedPool: '0x00000000000000000000000000000000000000a9' }), 'withdraw'), /the position is in pool/)
  await assert.rejects(build(gaugeWorld(true, { admin: ZERO }), 'withdraw'), /not a Sickle/)
  await assert.rejects(build(gaugeWorld(true, { walletSickle: '0x00000000000000000000000000000000000000d4' }), 'withdraw'), /not your wallet/)

  // a pool without a gauge is a plain held position: the NFT manager is the farm, the LP fees are collected, nothing to claim from a gauge
  const none = gaugeWorld(true, { voterGauge: ZERO })
  none.poolData.stakingAddress = POOL
  const held = await build(none, 'withdraw')
  assert.deepEqual(positionOf(held).farm, { stakingContract: SHADOW_NPM, poolIndex: 0n })
  assert.equal(harvestOf(held).amount0Max, MAX128)
  assert.equal(harvestOf(held).extraData, '0x')
  assert.deepEqual(harvestOf(held).rewardTokens, [WETH, USDC])
  const noneGaugeAddress = gaugeWorld(true, { voterGauge: ZERO })
  noneGaugeAddress.poolData.stakingAddress = SHADOW_GAUGE
  await assert.rejects(build(noneGaugeAddress, 'withdraw'), /is not a gauge of this pool/)
})
