// Positions the Sickle has staked in PancakeSwap V3's MasterChefV3: the held/staked gate, the on-chain checks of what the page says,
// CAKE in every claim, and swapping a reward outside the pool into both pool tokens.
import { test, mock, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { decodeFunctionData, encodeFunctionResult, encodeFunctionData } from 'viem'
import * as B from '../src/js/sickle/builder.js'
import { SICKLE_CHAINS } from '../src/js/sickle/chains.js'
import { createWorld, installGlobals, ACTIONS, CAKE, POOL, SICKLE, WALLET, WETH, USDC, TOKEN_ID } from './helpers/sickle-fakes.mjs'

const PANCAKE_NPM = '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364'
const MASTERCHEF = '0x5e09acf80c0296740ec5d6f643005a4ef8daa694'
const PID = 5
const E18 = 10n ** 18n
const ARB_TOKEN = '0x912ce59144191c1204e64559fe8253a0e49e6548'
const ZERO = '0x0000000000000000000000000000000000000000'
const MAX128 = (1n << 128n) - 1n
const chain = SICKLE_CHAINS[42161]

const abi = [
  { name: 'ownerOf', type: 'function', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'address' }] },
  {
    name: 'userPositionInfos', type: 'function', stateMutability: 'view', inputs: [{ type: 'uint256' }],
    outputs: [{ type: 'uint128' }, { type: 'uint128' }, { type: 'int24' }, { type: 'int24' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }],
  },
  { name: 'nonfungiblePositionManager', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'admins', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'address' }] },
  { name: 'sickles', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'address' }] },
  {
    name: 'getPositionInfo', type: 'function', stateMutability: 'view',
    inputs: [{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'tuple', components: [{ type: 'tuple', components: [{ type: 'address' }, { type: 'uint256' }] }, { type: 'address' }, { type: 'uint256' }] }, { type: 'address[]' }],
    outputs: [
      { type: 'tuple', components: [{ type: 'uint128' }, { type: 'int24' }, { type: 'int24' }, { type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256[]' }] },
      { type: 'tuple', components: [{ type: 'address' }, { type: 'bytes32' }] },
    ],
  },
  { name: 'collect', type: 'function', stateMutability: 'payable', inputs: [{ type: 'tuple', components: [{ type: 'uint256' }, { type: 'address' }, { type: 'uint128' }, { type: 'uint128' }] }], outputs: [{ type: 'uint256' }, { type: 'uint256' }] },
]

// The fake chain of fakes.mjs, with a MasterChefV3 holding the NFT for the Sickle, its lens and the SickleFactory.
function stakedWorld(overrides = {}) {
  const world = createWorld()
  const state = Object.assign(world.state, {
    nftOwner: MASTERCHEF, chefNft: PANCAKE_NPM, user: SICKLE, pid: BigInt(PID), admin: WALLET, walletSickle: SICKLE,
    isStaked: true, lensPool: POOL, cake: 3n * E18, collectFrom: [],
  }, overrides)
  const inner = world.provider.request
  world.provider.request = async ({ method, params }) => {
    const { to, data, from } = params[0]
    const target = to.toLowerCase()
    const decoded = (() => { try { return decodeFunctionData({ abi, data }) } catch { return null } })()
    const result = (name, value) => encodeFunctionResult({ abi, functionName: name, result: value })
    if (decoded?.functionName === 'ownerOf') return result('ownerOf', state.nftOwner)
    if (decoded?.functionName === 'collect') {
      state.collectFrom.push({ from: from?.toLowerCase(), recipient: decoded.args[0][1].toLowerCase() })
      return result('collect', state.fees)
    }
    if (target === MASTERCHEF) {
      if (decoded.functionName === 'nonfungiblePositionManager') return result('nonfungiblePositionManager', state.chefNft)
      return result('userPositionInfos', [1n, 1n, 0, 0, 0n, 0n, state.user, state.pid, 0n])
    }
    if (target === chain.factory) {
      return decoded.functionName === 'admins' ? result('admins', state.admin) : result('sickles', state.walletSickle)
    }
    if (target === chain.connectorLens) {
      state.lensArgs = decoded.args
      return result('getPositionInfo', [[1n, 0, 0, state.isStaked, 7n, 8n, [state.cake]], [state.lensPool, '0x' + '00'.repeat(32)]])
    }
    return inner({ method, params })
  }
  world.poolData = { stakingAddress: MASTERCHEF, poolAddress: POOL, nftManagerAddress: PANCAKE_NPM, pid: PID, poolId: '0' }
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

afterEach(() => B.setAllowUnverifiedProfiles(false))

const harvestOf = data => data.functionName === 'rebalance' || data.functionName === 'move' ? data.args[0].harvest.harvest : data.functionName === 'compound' ? data.args[1].harvest : data.functionName === 'simpleHarvest' || data.functionName === 'simpleExit' ? data.args[1] : (data.args[1].harvest ?? data.args[1])
const positionOf = data => data.args[0].position ?? data.args[0]

test('held and staked positions are gated apart: staked is on where Pancake was compared (42161, 8453, 56), off elsewhere, whatever the pid', () => {
  const staked = { stakingAddress: MASTERCHEF, poolAddress: POOL, nftManagerAddress: PANCAKE_NPM, pid: PID }
  const held = { stakingAddress: POOL, poolAddress: POOL, nftManagerAddress: PANCAKE_NPM }
  assert.equal(B.canBuildLocally(42161, held), true, 'Pancake held on Arbitrum is verified')
  assert.equal(B.canBuildLocally(42161, staked), true, 'staked Pancake on Arbitrum was compared')
  assert.equal(B.canSwapLocallyFor(42161, staked), true)
  // Base and BSC: staked on, held still off
  const BASE_CHEF = '0xc6a2db661d5a5690172d8eb0a7dea2d3008665a3', BSC_CHEF = '0x556b9306565093c855aea9ae92a594704c2cd59e'
  assert.equal(B.canBuildLocally(8453, { ...staked, stakingAddress: BASE_CHEF }), true)
  assert.equal(B.canBuildLocally(56, { ...staked, stakingAddress: BSC_CHEF }), true)
  assert.equal(B.canBuildLocally(8453, { ...held }), false, 'Pancake held on Base is not verified')
  // Ethereum and Linea were not compared
  assert.equal(B.canBuildLocally(1, { ...staked, stakingAddress: '0x556b9306565093c855aea9ae92a594704c2cd59e' }), false)
  assert.equal(B.canBuildLocally(59144, { ...staked, stakingAddress: '0x22e2f236065b780fa33ec8c4e58b99ebc8b55c57' }), false)
  B.setAllowUnverifiedProfiles(true)
  assert.equal(B.canBuildLocally(1, { ...staked, stakingAddress: '0x556b9306565093c855aea9ae92a594704c2cd59e' }), true, 'the harness switch opens them')
  B.setAllowUnverifiedProfiles(false)
  // a MasterChef without a pid is neither held (it is not the pool) nor staked
  assert.equal(B.canBuildLocally(42161, { ...held, stakingAddress: MASTERCHEF }), false)
  assert.equal(B.canBuildLocally(42161, { ...staked, pid: 0 }), true)
  assert.equal(B.canBuildLocally(42161, { ...staked, pid: undefined }), false, 'no pid: the MasterChef is not the pool')
  assert.equal(B.canBuildLocally(42161, { ...staked, stakingAddress: '0x0000000000000000000000000000000000000001' }), false, 'not the known MasterChef')
  assert.equal(B.canBuildLocally(42161, { ...staked, pid: -1 }), false)
  assert.equal(B.canBuildLocally(42161, { ...staked, pid: 'x' }), false)
  // a manager without a staked farm in the table, and a held row used as staked
  assert.equal(B.canBuildLocally(42161, { ...staked, nftManagerAddress: '0xc36442b4a4522e871399cd717abdd847ab11fe88' }), false)
  // Shadow is off (held and gauge alike)
  B.setAllowUnverifiedProfiles(true)
  assert.equal(B.canBuildLocally(146, { stakingAddress: POOL, poolAddress: POOL, nftManagerAddress: '0x12e66c8f215ddd5d48d150c8f46ad0c6fb0f4406' }), true, 'unverified rows open with the harness switch')
  B.setAllowUnverifiedProfiles(false)
  assert.equal(B.canBuildLocally(146, { stakingAddress: POOL, poolAddress: POOL, nftManagerAddress: '0x12e66c8f215ddd5d48d150c8f46ad0c6fb0f4406' }), false, 'Shadow held is off')
})

test('the page\'s MasterChef, pid and pool are checked on chain and refused with a reason', async () => {
  B.setAllowUnverifiedProfiles(true)
  const refused = [
    ['the NFT is not in the MasterChef', { nftOwner: SICKLE }, /not staked in the MasterChef/],
    ['a MasterChef of another manager', { chefNft: '0xc36442b4a4522e871399cd717abdd847ab11fe88' }, /not the MasterChef of this NFT manager/],
    ['another pid', { pid: 6n }, /staked under pool 6, not 5/],
    ['staked by a plain wallet', { admin: ZERO }, /not a Sickle/],
    ['staked by another owner\'s Sickle', { walletSickle: '0x00000000000000000000000000000000000000d4' }, /not your wallet/],
    ['the lens says it is not staked', { isStaked: false }, /not staked in the MasterChef/],
    ['another pool', { lensPool: '0x00000000000000000000000000000000000000a9' }, /its pool is/],
  ]
  for (const [label, override, message] of refused) {
    await assert.rejects(build(stakedWorld(override), 'withdraw'), message, label)
  }
  const ok = await build(stakedWorld(), 'withdraw')
  assert.equal(ok.functionName, 'simpleExit')
})

test('every action claims CAKE with the MasterChef as the farm, and nothing from Merkl', async () => {
  mock.method(console, 'warn', () => {})
  B.setAllowUnverifiedProfiles(true)
  for (const name of Object.keys(ACTIONS)) {
    const world = stakedWorld()
    // a Merkl reward must not be looked at for a staked position
    world.state.merkl = [{ token: ARB_TOKEN, amount: '5', proofs: ['0x' + 'ab'.repeat(32)] }]
    const data = await build(world, name)
    assert.deepEqual(positionOf(data).farm, { stakingContract: MASTERCHEF, poolIndex: BigInt(PID) }, `${name} position.farm`)
    assert.equal(positionOf(data).nft, PANCAKE_NPM)
    if (data.functionName === 'move') assert.deepEqual(data.args[0].deposit.farm, { stakingContract: MASTERCHEF, poolIndex: BigInt(PID) }, 'move deposit.farm')
    const harvest = harvestOf(data)
    assert.deepEqual(harvest.rewardTokens, [CAKE, WETH, USDC], `${name} rewardTokens`)
    assert.equal(harvest.amount0Max, MAX128)
    assert.equal(harvest.amount1Max, MAX128)
    assert.equal(harvest.extraData, '0x')
    assert.equal(world.state.requests.filter(r => r.includes('merkl')).length, 0, `${name} asked Merkl`)
    // the fees are simulated from the MasterChef, which holds the NFT
    assert.ok(world.state.collectFrom.every(c => c.from === MASTERCHEF && c.recipient === MASTERCHEF), `${name} collect from ${JSON.stringify(world.state.collectFrom)}`)
    // the lens is asked about the Sickle, the MasterChef and the pid, for CAKE
    const [, , user, position, rewardTokens] = world.state.lensArgs
    assert.equal(user.toLowerCase(), SICKLE)
    assert.deepEqual([position[0][0].toLowerCase(), position[0][1], rewardTokens.map(t => t.toLowerCase())], [MASTERCHEF, BigInt(PID), [CAKE]])
  }
})


test('CAKE is part of each action\'s harvest, sweeps and swaps; compound is never in place', async () => {
  mock.method(console, 'warn', () => {})
  B.setAllowUnverifiedProfiles(true)

  const exit = await build(stakedWorld(), 'exit-underlying')
  assert.deepEqual(exit.args[1].outputTokens, [CAKE, WETH, USDC])
  assert.ok(exit.args[1].sweepTokens.includes(CAKE) && exit.args[3].includes(CAKE))

  const toToken = await build(stakedWorld(), 'claim-usdc')
  assert.deepEqual(toToken.args[1].swaps.map(s => [s.tokenIn, s.tokenOut]), [[CAKE, USDC], [WETH, USDC]])
  assert.equal(toToken.args[1].swaps[0].amountIn, 3n * E18, 'the pending CAKE is swapped in full')

  const exitToken = await build(stakedWorld(), 'exit-native')
  assert.ok(exitToken.args[1].swaps.some(s => s.tokenIn === CAKE))

  // fees and rewards of a position whose pool holds CAKE merge into one claim
  const nothingPending = await build(stakedWorld({ cake: 0n, fees: [0n, 5_000_000n] }), 'claim-underlying')
  assert.deepEqual(nothingPending.args[1].rewardTokens, [CAKE, WETH, USDC], 'the farm\'s reward is claimed even with none pending')
  await assert.rejects(build(stakedWorld({ cake: 0n, fees: [0n, 0n] }), 'claim-underlying'), /no fees to claim/)
})

test('compound swaps CAKE into both pool tokens in the ratio the range needs, and is not in place', async () => {
  mock.method(console, 'warn', () => {})
  B.setAllowUnverifiedProfiles(true)
  const world = stakedWorld({ fees: [0n, 0n], cake: 3n * E18 })
  const data = await build(world, 'compound')
  assert.equal(data.args[2], false, 'inPlace')
  const swaps = data.args[1].zap.swaps
  assert.deepEqual(swaps.map(s => s.tokenIn), [CAKE, CAKE])
  assert.deepEqual(swaps.map(s => s.tokenOut).sort(), [USDC, WETH].sort())
  const net = 3n * E18 - 3n * E18 * 90n / 10000n
  assert.equal(swaps[0].amountIn + swaps[1].amountIn, net, 'all the net CAKE is swapped')

  // what the swaps return is in the range's token ratio: token1 per token0 = (sc - sa) sc sb / ((sb - sc) 2^192)
  const out = Object.fromEntries(swaps.map(s => [s.tokenOut, s.desiredAmountOut]))
  const { getSqrtRatioAtTick } = await import('../src/js/uniswap/index.js')
  const sa = getSqrtRatioAtTick(-194500), sb = getSqrtRatioAtTick(-193500), sc = getSqrtRatioAtTick(-194000)
  const wanted = Number((sc - sa) * sc * sb) / Number((sb - sc) * (1n << 192n))
  const got = Number(out[USDC]) / Number(out[WETH])
  assert.ok(Math.abs(got / wanted - 1) < 0.01, `ratio ${got} vs ${wanted}`)
  assert.ok(data.args[1].zap.addLiquidityParams.amount0Min > 0n && data.args[1].zap.addLiquidityParams.amount1Min > 0n)

  // below the range only token0 is needed, above it only token1: the whole reward goes there
  const below = await build(stakedWorld({ fees: [0n, 0n], tickLower: -193000, tickUpper: -192000 }), 'compound')
  assert.deepEqual(below.args[1].zap.swaps.map(s => s.tokenOut), [WETH])
  const above = await build(stakedWorld({ fees: [0n, 0n], tickLower: -196000, tickUpper: -195000 }), 'compound')
  assert.deepEqual(above.args[1].zap.swaps.map(s => s.tokenOut), [USDC])
})

test('a reward leg the aggregator cannot price at its size goes the other way; a failed request fails the build', async () => {
  mock.method(console, 'warn', () => {})
  B.setAllowUnverifiedProfiles(true)
  const net = 3n * E18 - 3n * E18 * 90n / 10000n
  const failing = (error) => {
    const world = stakedWorld({ fees: [0n, 0n] })
    const prev = world.fetchStub
    // the CAKE to USDC leg fails once it is a part of the reward (the full-size quote, for its rate, goes through)
    world.fetchStub = async (url, init) => {
      const q = new URL(String(url), 'https://vfat.tools').searchParams
      return q.get('tokenIn') === CAKE && q.get('tokenOut') === USDC && BigInt(q.get('amountIn')) < net
        ? new Response(JSON.stringify({ error }), { status: 502 })
        : prev(url, init)
    }
    return world
  }
  const dust = await build(failing('No swap route'), 'compound')
  assert.deepEqual(dust.args[1].zap.swaps[0].tokenOut, WETH)
  assert.equal(dust.args[1].zap.swaps[0].amountIn, net, 'the whole reward goes to WETH')
  await assert.rejects(build(failing('Swap service is busy, please try again'), 'compound'), /busy/)
})

test('a held position builds as before even when its manager has a staked farm', async () => {
  mock.method(console, 'warn', () => {})
  const world = createWorld()
  world.poolData = { stakingAddress: POOL, poolAddress: POOL, nftManagerAddress: PANCAKE_NPM, poolId: '0' }
  const data = await build(world, 'withdraw')
  assert.deepEqual(positionOf(data).farm, { stakingContract: PANCAKE_NPM, poolIndex: 0n })
  // data is a valid call
  assert.ok(encodeFunctionData(data).startsWith('0x'))
  assert.equal(TOKEN_ID, 4242n)
})
