/**
 * Local Sickle calldata builder
 *
 * Builds the same ContractCallData the SDK gets from quote.vfat.io
 * ({ chainId, address, abi, functionName, args, value }), from on-chain reads only.
 * Ported from vfat-api core NftFarmStrategyV5 (simpleExit / exit / simpleHarvest).
 *
 * Covers NFTs held (unstaked) by the Sickle, where the farm is the NFT manager itself
 * (UniswapV3Connector, poolIndex 0). The NFT managers that behave alike form a family (positions()
 * layout, pool state getters, add-liquidity extraData); PROFILES lists the managers per chain.
 * Swaps are routed by an aggregator through our proxy (swap.js), as the quote API's
 * FarmRouteWorkflows plan them.
 */

import { createPublicClient, custom, encodeAbiParameters, encodeFunctionData, zeroAddress } from 'viem'
import { NFT_FARM_STRATEGY_ABI, NFT_SETTINGS_REGISTRY_ABI } from './nft-farm-strategy-abi.js'
import { getSickleChain } from './chains.js'
import { NATIVE_TOKEN, DEFAULT_SLIPPAGE_BPS, canSwapLocally, quoteSwap, dustValueUsd, swapParams } from './swap.js'
import { getSqrtRatioAtTick } from '../uniswap/index.js'

const MAX_UINT128 = (1n << 128n) - 1n

// The quote API skips swapping harvest claims worth less than this (MIN_HARVEST_SWAP_VALUE_USD).
const MIN_HARVEST_SWAP_VALUE_USD = 0.1

// The slippage on a withdrawal's minimums when the action has none of its own: FarmStrategyRouteBuilderV5.removeLiquidity's
// default of 0.5%. Exit-to-underlying, rebalance and move use it whatever slippage the user chose for their swaps.
const DEFAULT_REMOVAL_SLIPPAGE_BPS = 50

// Fee the strategy charges on harvested fees that are compounded or swept (harvestFee 0.9%), in 1/10000.
const HARVEST_FEE_BP = 90n

// Rebalance fee on the withdrawn liquidity, by the pool's fee tier (rebalanceFee: 0.01% / 0.03% / 0.05%), in 1/10000.
const rebalanceFeeBp = fee => fee <= 500 ? 1n : fee <= 3000 ? 3n : 5n

// Dust the liquidity add may leave unspent, in percent of the added value (the quote API's addSlippage default).
const DEFAULT_ADD_SLIPPAGE_PCT = 10

// A zap-in swap worth less than this share of the inputs (1/10000) is skipped, as long as the add stays two-sided.
const MIN_ZAP_SWAP_SHARE_BP = 1n

// A zap-in swap the aggregator can't price sanely (price impact over the limit) is skipped when it is worth less than
// this (USD): the add's dust allowance covers the imbalance. Aggregators return nonsense for such dust.
const MAX_SKIPPED_ZAP_SWAP_USD = 0.1

// The zap-in sizes its swap from the pool price, then re-sizes it from the quoted rate until it changes less than this.
const ZAP_SWAP_TOLERANCE_BP = 10n
const MAX_ZAP_QUOTES = 4

// A zap-in swap that moves the pool's price by more than this (1/10000) is sized against the moved price.
const POOL_IMPACT_THRESHOLD_BP = 1n
const POOL_IMPACT_BISECTIONS = 12
const MAX_IMPACT_QUOTES = 3
const ZAP_IMPACT_TOLERANCE_PER_MILLE = 5n

const Q192 = 1n << 192n

// When an exit's swaps fail, the quote API retries with smaller swap inputs (protectedNftWithdrawalQuote).
const SWAP_INPUT_RETRY_SCALES_BPS = [9700, 9500, 9000]
const ONE_TICK_SWAP_INPUT_SCALE_BPS = 9000

// Word indexes of positions(), which is decoded as raw 32-byte words (as sickle_positions.js does).
// `key` is the pool's fee (Uniswap V3) or tick spacing (Slipstream); Algebra positions have none.
const V3_LAYOUT = { words: 12, token0: 2, token1: 3, key: 4, tickLower: 5, tickUpper: 6, liquidity: 7, owed0: 10, owed1: 11 }
const ALGEBRA_V1_LAYOUT = { words: 11, token0: 2, token1: 3, tickLower: 4, tickUpper: 5, liquidity: 6, owed0: 9, owed1: 10 }
// Ramses V3 / Shadow: positions() has no nonce/operator words; the tick spacing is the key.
const RAMSES_V3_LAYOUT = { words: 10, token0: 0, token1: 1, key: 2, tickLower: 3, tickUpper: 4, liquidity: 5, owed0: 8, owed1: 9 }
const ALGEBRA_INTEGRAL_LAYOUT = { ...V3_LAYOUT, key: undefined, deployer: 4 }

/**
 * What differs between the NFT managers whose held positions the Uniswap V3 farm connector handles.
 *  layout      - where positions() holds the fields
 *  keyType     - 'fee' (uint24) or 'tickSpacing' (int24) when the layout has a key
 *  poolState   - the pool getter for price and tick: Uniswap's slot0, or Algebra's globalState
 *  feeSource   - where the pool fee (pips) comes from: the position key, the factory's tickSpacingToFee for the position's
 *                tick spacing (the fee tier the quote API's farm DB holds; the pool's own fee() is the dynamic fee; the getter is
 *                tickSpacingToFee, or the family's tierFeeGetter), or globalState's fee
 *  addExtraData - the add-liquidity extraData (the poolConnector's liquidityAddExtraData)
 * The claim extraData is '0x' unless a profile sets `claimExtraData`.
 */
const FAMILIES = {
  univ3: {
    layout: V3_LAYOUT, keyType: 'fee', poolState: 'slot0', feeSource: 'key',
    addExtraData: () => '0x',
  },
  slipstream: {
    layout: V3_LAYOUT, keyType: 'tickSpacing', poolState: 'slot0', feeSource: 'tickSpacingFee',
    addExtraData: ctx => encodeAbiParameters([{ type: 'int24' }], [ctx.key]),
  },
  ramsesV3: {
    layout: RAMSES_V3_LAYOUT, keyType: 'tickSpacing', poolState: 'slot0', feeSource: 'tickSpacingFee', tierFeeGetter: 'tickSpacingInitialFee',
    addExtraData: ctx => encodeAbiParameters([{ type: 'int24' }], [ctx.key]),
  },
  algebraV1: {
    layout: ALGEBRA_V1_LAYOUT, poolState: 'globalState', feeSource: 'globalState',
    addExtraData: () => '0x',
  },
  algebraIntegral: {
    layout: ALGEBRA_INTEGRAL_LAYOUT, poolState: 'globalState', feeSource: 'globalState',
    addExtraData: ctx => encodeAbiParameters([{ type: 'address' }], [ctx.deployer]),
  },
}

/**
 * NFT managers whose Sickle-held positions can be built locally, per chain (lowercase address).
 *  family   - key of FAMILIES
 *  verified - the output matched quote.vfat.io for live NFTs; only verified profiles are used (see setAllowUnverifiedProfiles)
 *  inPlaceUpdate - compound's third argument: the farm config's inPlaceUpdate for a held NFT (vfat-api
 *             static/farms; a manager that only has a staked config is read as held: UniswapV3PositionConfig.unstakedConfig,
 *             which sets it true). Camelot and QuickSwap's configs leave it unset, so the quote API sends false.
 *  lpFees   - false when the held config's lpFeesShare is 0: the claim then collects nothing (amount0Max/amount1Max 0)
 *             and no fees are simulated. No profile needs it today (held configs use lpFeesShare >= 0.9).
 *  quoter   - Uniswap QuoterV2: it prices a swap against the position's pool, so a zap-in into a thin pool can
 *             account for the price its own swap moves. Without one, the zap-in is sized from the aggregator's quote only.
 */
const univ3 = { family: 'univ3', verified: false, inPlaceUpdate: true }
const slipstream = { family: 'slipstream', verified: false, inPlaceUpdate: true }
const ramsesV3 = { family: 'ramsesV3', verified: false, inPlaceUpdate: true }
const algebraV1 = { family: 'algebraV1', verified: false, inPlaceUpdate: false }

const PROFILES = {
  1: {
    '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364': univ3, // Pancake
    '0xc36442b4a4522e871399cd717abdd847ab11fe88': univ3, // Uniswap
    '0x290a0376177a172911baba25f6c15e1748f4ae47': univ3, // 9mm
    '0x2214a42d8e2a1d20635c2cb0664422c528b6a432': univ3, // Sushi
  },
  10: {
    '0xc36442b4a4522e871399cd717abdd847ab11fe88': { ...univ3, verified: true }, // Uniswap
    '0xbb5dfe1380333cee4c2eebd7202c80de2256adf4': slipstream, // Velodrome
    '0x416b433906b1b72fa758e166e239c43d68dc6f29': slipstream, // Velodrome
    '0xf7f8ccce99ca2896ec75d3a399d152db96808399': slipstream, // Velodrome
  },
  56: {
    '0x7b8a01b39d58278b5de7e48c8449c9f4f5170613': { ...univ3, verified: true }, // Uniswap
    '0xf8c30c3c362941c23025f2ea30b066a73c982f63': slipstream, // Topaz
  },
  137: {
    '0x8ef88e4c7cfbbac1c163f7eddd4b578792201de6': { ...algebraV1, verified: true }, // QuickSwap
    '0xc36442b4a4522e871399cd717abdd847ab11fe88': { ...univ3, verified: true }, // Uniswap
  },
  143: {
    '0x7197e214c0b767cfb76fb734ab638e2c192f4e53': univ3, // Uniswap
    '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364': univ3, // Pancake
  },
  146: {
    '0x77dcc9b09c6ae94cdc726540735682a38e18d690': univ3, // Wagmi
    '0x61ff993976682601a819a231837dd865382d8e9c': univ3, // 9mm
    '0x743e03cceb4af2efa3cc76838f6e8b50b63f184c': univ3, // Uniswap
    '0x12e66c8f215ddd5d48d150c8f46ad0c6fb0f4406': { ...ramsesV3, verified: true }, // Shadow
  },
  999: {
    '0x6eda206207c09e5428f281761ddc0d300851fbc8': univ3, // Hyperswap
    '0x934c4f47b2d3ffca0156a45deb3a436202af1efa': univ3, // Hybra
    '0xead19ae861c29bbb2101e834922b2feee69b9091': univ3, // ProjectX
    '0xf56b42c7a9809fcfcfbf734a21b6e3f6b32f8077': univ3, // Hypertrade
    '0xcc9e3991360229fd13694022b9456d371f1a2568': slipstream, // Hybra new
  },
  8453: {
    '0x827922686190790b37229fd06084350e74485b72': { ...slipstream, verified: true }, // Aerodrome
    '0xc741beb2156827704a1466575cca1cbf726a1178': slipstream, // Aerodrome
    '0xe1f8cd9ac4e4a65f54f38a5cdafca44f6dd68b53': { ...slipstream, verified: true }, // Aerodrome new
    '0xde151d5c92bfaa288db4b67c21cd55d5826bcc93': univ3, // BaseSwap
    '0x80c7dd17b01855a6d2347444a0fcc36136a314de': univ3, // Sushi
    '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364': univ3, // Pancake
    '0x03a520b32c04bf3beef7beb72e919cf822ed34f1': univ3, // Uniswap
    '0x1409a523f5be27989af9321cc0ec1d441aca6d9b': univ3, // 9mm
    '0x9475d90bcaffdad562c2146fc88cbe39d3aad094': univ3, // Omni
  },
  9745: {
    '0x743e03cceb4af2efa3cc76838f6e8b50b63f184c': univ3, // Uniswap
  },
  42161: {
    '0xc36442b4a4522e871399cd717abdd847ab11fe88': { family: 'univ3', verified: true, inPlaceUpdate: true, quoter: '0x61ffe014ba17989e743c5f6cb21bf9697530b21e' }, // Uniswap
    '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364': { ...univ3, verified: true }, // Pancake
    '0xf0cbce1942a68beb3d1b73f0dd86c8dcc363ef49': { ...univ3, verified: true }, // Sushi
    '0x00c7f3082833e796a5b3e4bd59f6642ff44dcd15': { ...algebraV1, verified: true }, // Camelot
  },
  43114: {
    '0x655c406ebfa14ee2006250925e54ec43ad184f8b': univ3, // Uniswap
    '0xf40937279f38d0c1f97afa5919f1cb3cb7f06a7f': univ3, // Pangolin
  },
  59144: {
    '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364': univ3, // Pancake
    '0x4615c383f85d0a2bbed973d83ccecf5cb7121463': univ3, // Uniswap
  },
}

// Off by default: the comparison harness turns it on to exercise profiles that are not verified yet.
let allowUnverifiedProfiles = false

/**
 * Let canBuildLocally accept profiles that are not verified yet. For the quote API comparison harness only.
 * @param {boolean} allow
 */
export function setAllowUnverifiedProfiles(allow) {
  allowUnverifiedProfiles = !!allow
}

function getProfile(chainId, nftManager) {
  const profile = PROFILES[Number(chainId)]?.[nftManager?.toLowerCase()]
  return profile && (profile.verified || allowUnverifiedProfiles) ? profile : null
}

const QUOTER_ABI = [{
  name: 'quoteExactInputSingle',
  type: 'function',
  stateMutability: 'nonpayable',
  inputs: [{
    name: 'params',
    type: 'tuple',
    components: [
      { name: 'tokenIn', type: 'address' },
      { name: 'tokenOut', type: 'address' },
      { name: 'amountIn', type: 'uint256' },
      { name: 'fee', type: 'uint24' },
      { name: 'sqrtPriceLimitX96', type: 'uint160' },
    ],
  }],
  outputs: [
    { name: 'amountOut', type: 'uint256' },
    { name: 'sqrtPriceX96After', type: 'uint160' },
    { name: 'initializedTicksCrossed', type: 'uint32' },
    { name: 'gasEstimate', type: 'uint256' },
  ],
}]

// positions() as raw words: the layouts differ per family (see FAMILIES).
const positionsAbi = words => [{
  name: 'positions',
  type: 'function',
  stateMutability: 'view',
  inputs: [{ name: 'tokenId', type: 'uint256' }],
  outputs: Array.from({ length: words }, (_, i) => ({ name: `w${i}`, type: 'uint256' })),
}]

const NFT_MANAGER_ABI = [{
  name: 'ownerOf',
  type: 'function',
  stateMutability: 'view',
  inputs: [{ name: 'tokenId', type: 'uint256' }],
  outputs: [{ name: '', type: 'address' }],
}, {
  name: 'collect',
  type: 'function',
  stateMutability: 'payable',
  inputs: [{
    name: 'params',
    type: 'tuple',
    components: [
      { name: 'tokenId', type: 'uint256' },
      { name: 'recipient', type: 'address' },
      { name: 'amount0Max', type: 'uint128' },
      { name: 'amount1Max', type: 'uint128' },
    ],
  }],
  outputs: [{ name: 'amount0', type: 'uint256' }, { name: 'amount1', type: 'uint256' }],
}]

// Only the leading outputs are declared: slot0 / globalState have more, and a different count per fork.
const POOL_ABI = [{
  name: 'tickSpacing',
  type: 'function',
  stateMutability: 'view',
  inputs: [],
  outputs: [{ name: '', type: 'int24' }],
}, {
  name: 'fee',
  type: 'function',
  stateMutability: 'view',
  inputs: [],
  outputs: [{ name: '', type: 'uint24' }],
}, {
  name: 'factory',
  type: 'function',
  stateMutability: 'view',
  inputs: [],
  outputs: [{ name: '', type: 'address' }],
}, {
  name: 'slot0',
  type: 'function',
  stateMutability: 'view',
  inputs: [],
  outputs: [
    { name: 'sqrtPriceX96', type: 'uint160' },
    { name: 'tick', type: 'int24' },
  ],
}, {
  name: 'globalState',
  type: 'function',
  stateMutability: 'view',
  inputs: [],
  outputs: [
    { name: 'price', type: 'uint160' },
    { name: 'tick', type: 'int24' },
    { name: 'fee', type: 'uint256' },
  ],
}]

const SLIPSTREAM_FACTORY_ABI = ['tickSpacingToFee', 'tickSpacingInitialFee'].map(name => ({
  name,
  type: 'function',
  stateMutability: 'view',
  inputs: [{ name: 'tickSpacing', type: 'int24' }],
  outputs: [{ name: '', type: 'uint24' }],
}))

const SICKLE_APPROVED_ABI = [{
  name: 'approved',
  type: 'function',
  stateMutability: 'view',
  inputs: [],
  outputs: [{ name: '', type: 'address' }],
}]

/**
 * Whether the no-swap actions for this position can be built locally.
 * @param {number} chainId - Chain ID
 * @param {Object} poolData - Pool information (stakingAddress, poolAddress, nftManagerAddress, pid)
 * @returns {boolean}
 */
export function canBuildLocally(chainId, poolData) {
  const id = Number(chainId)
  const pool = poolData?.poolAddress?.toLowerCase()
  const staking = poolData?.stakingAddress?.toLowerCase()
  if (!pool || !staking || !getSickleChain(id) || !getProfile(id, poolData?.nftManagerAddress)) return false
  // Unstaked NFTs: pages pass the pool as the staking address. Gauges and MasterChefs are other families.
  return staking === pool
    && (poolData.pid === undefined || poolData.pid === null)
}

/**
 * Withdraw the NFT to the wallet, collecting its fees: NftFarmStrategy.simpleExit
 * @param {Object} params - { chainId, poolData, nftId, provider } (provider: EIP-1193)
 * @returns {Promise<Object>} ContractCallData
 */
export async function buildWithdrawNft({ chainId, poolData, nftId, provider }) {
  const ctx = await loadPosition(chainId, poolData, nftId, provider)
  return callData(ctx, 'simpleExit', [nftPosition(ctx), simpleHarvest(ctx), '0x'])
}

/**
 * Remove all liquidity and send both tokens plus fees to the wallet: NftFarmStrategy.exit
 * @param {Object} params - { chainId, poolData, nftId, provider } (provider: EIP-1193)
 * @returns {Promise<Object>} ContractCallData
 */
export async function buildExitToUnderlying({ chainId, poolData, nftId, provider }) {
  const ctx = await loadPosition(chainId, poolData, nftId, provider)
  if (ctx.liquidity === 0n) throw new Error(`NFT #${nftId} has no liquidity to exit. Use Withdraw NFT instead.`)

  // As in the quote API, the harvest outputs are the tokens with uncollected fees. The strategy
  // charges its harvest fee on outputTokens, then sweeps them.
  const fees = await uncollectedFees(ctx)
  const feeTokens = transferable(ctx, ctx.tokens.filter((_, i) => fees[i] > 0n))
  const harvestParams = {
    harvest: simpleHarvest(ctx),
    swaps: [],
    outputTokens: feeTokens,
    sweepTokens: feeTokens,
  }
  // The quote API's exit-nft-to-underlying passes no slippage: each token's minimum is the amount less the default 0.5%.
  const { sqrtPriceX96 } = await poolPrice(ctx)
  const { minimums } = planRemoval(positionAmounts(sqrtPriceX96, ctx.tickLower, ctx.tickUpper, ctx.liquidity))
  const withdrawParams = {
    zap: {
      removeLiquidityParams: {
        nft: ctx.nftManager,
        tokenId: ctx.tokenId,
        liquidity: ctx.liquidity,
        amount0Min: minimums[0],
        amount1Min: minimums[1],
        amount0Max: MAX_UINT128,
        amount1Max: MAX_UINT128,
        extraData: '0x',
      },
      swaps: [],
    },
    tokensOut: [],
    extraData: '0x',
  }
  return callData(ctx, 'exit', [nftPosition(ctx), harvestParams, withdrawParams, transferable(ctx, ctx.tokens)])
}

/**
 * Collect the fees as-is (no swap) to the wallet: NftFarmStrategy.simpleHarvest
 * @param {Object} params - { chainId, poolData, nftId, provider } (provider: EIP-1193)
 * @returns {Promise<Object>} ContractCallData
 */
export async function buildClaimToUnderlying({ chainId, poolData, nftId, provider }) {
  const ctx = await loadPosition(chainId, poolData, nftId, provider)
  const fees = await uncollectedFees(ctx)
  if (fees.every(f => f === 0n)) throw new Error(`NFT #${nftId} has no fees to claim.`)
  return callData(ctx, 'simpleHarvest', [nftPosition(ctx), simpleHarvest(ctx)])
}

/**
 * Whether the swap actions (exit/claim to a token) for this position can be built locally.
 * @param {number} chainId - Chain ID
 * @param {Object} poolData - Pool information (stakingAddress, poolAddress, nftManagerAddress, pid)
 * @returns {boolean}
 */
export function canSwapLocallyFor(chainId, poolData) {
  return canBuildLocally(chainId, poolData) && canSwapLocally(chainId)
}

/**
 * Collect the fees and swap them to one token (the native token by default): NftFarmStrategy.harvest
 * @param {Object} params - { chainId, poolData, nftId, provider (EIP-1193), tokenOut, slippageBps }
 * @returns {Promise<Object>} ContractCallData
 */
export async function buildHarvestToToken({ chainId, poolData, nftId, provider, tokenOut = NATIVE_TOKEN, slippageBps = DEFAULT_SLIPPAGE_BPS }) {
  const ctx = await loadPosition(chainId, poolData, nftId, provider)
  const fees = await uncollectedFees(ctx)
  if (fees.every(f => f === 0n)) throw new Error(`NFT #${nftId} has no fees to claim.`)

  const harvestParams = await planHarvest(ctx, fees, tokenOut.toLowerCase(), slippageBps)
  return callData(ctx, 'harvest', [nftPosition(ctx), harvestParams])
}

/**
 * Remove all liquidity, swap it and the fees to one token, and send it to the wallet: NftFarmStrategy.exit
 *
 * With `account` (the wallet), the call is simulated and, if it reverts, rebuilt with smaller swap
 * inputs, as the quote API does.
 * @param {Object} params - { chainId, poolData, nftId, provider (EIP-1193), tokenOut, slippageBps, account }
 * @returns {Promise<Object>} ContractCallData
 */
export async function buildExitToToken({ chainId, poolData, nftId, provider, tokenOut = NATIVE_TOKEN, slippageBps = DEFAULT_SLIPPAGE_BPS, account }) {
  const ctx = await loadPosition(chainId, poolData, nftId, provider)
  if (ctx.liquidity === 0n) throw new Error(`NFT #${nftId} has no liquidity to exit. Use Withdraw NFT instead.`)

  const out = tokenOut.toLowerCase()
  const fees = await uncollectedFees(ctx)
  const [harvestParams, { sqrtPriceX96 }] = await Promise.all([
    planHarvest(ctx, fees, out, slippageBps, { keepOnError: true }),
    poolPrice(ctx),
  ])

  const build = async (swapInputScaleBps, avoidPool = false) => {
    const withdraw = await planWithdraw(ctx, sqrtPriceX96, out, slippageBps, swapInputScaleBps, avoidPool)
    const sweepTokens = transferable(ctx, [...withdraw.outTokens, ...ctx.tokens, ...fees.flatMap((f, i) => f > 0n ? [ctx.tokens[i]] : [])])
      .filter((t, _, all) => !(all.includes(NATIVE_TOKEN) && t === ctx.chain.wrappedNative))
    return { withdraw, data: callData(ctx, 'exit', [nftPosition(ctx), harvestParams, withdraw.params, sweepTokens]) }
  }

  if (ctx.tickUpper - ctx.tickLower === 1) {
    const oneTick = await build(ONE_TICK_SWAP_INPUT_SCALE_BPS)
    if (!account || oneTick.withdraw.params.zap.swaps.length === 0 || await succeeds(ctx, account, oneTick.data)) {
      return oneTick.data
    }
    throw new Error('Exit simulation failed for 1-tick position; not sending.')
  }

  const primary = await build()
  if (!account || primary.withdraw.params.zap.swaps.length === 0 || await succeeds(ctx, account, primary.data)) return primary.data

  for (const scale of SWAP_INPUT_RETRY_SCALES_BPS) {
    console.log(`Exit simulation failed; retrying with swap inputs at ${scale / 100}%`)
    const candidate = await build(scale)
    if (await succeeds(ctx, account, candidate.data)) return candidate.data
  }

  // The swaps run after the withdrawal: a route through this position's own pool breaks when the NFT was most of its liquidity.
  for (const scale of [undefined, ...SWAP_INPUT_RETRY_SCALES_BPS]) {
    console.log(`Exit simulation failed; retrying without the position's pool${scale ? ` at ${scale / 100}%` : ''}`)
    let candidate
    try {
      candidate = await build(scale, true)
    } catch (e) {
      console.warn('No route around the position\'s pool:', e.message)
      break
    }
    if (await succeeds(ctx, account, candidate.data)) return candidate.data
  }
  throw new Error('Exit simulation failed at every swap size; not sending.')
}

/**
 * Claim the fees and add them back to the position, swapping to its token ratio: NftFarmStrategy.compound
 * @param {Object} params - { chainId, poolData, nftId, provider (EIP-1193), slippageBps, addSlippagePct }
 * @returns {Promise<Object>} ContractCallData
 */
export async function buildCompound({ chainId, poolData, nftId, provider, slippageBps = DEFAULT_SLIPPAGE_BPS, addSlippagePct = DEFAULT_ADD_SLIPPAGE_PCT }) {
  const ctx = await loadPosition(chainId, poolData, nftId, provider)
  const fees = await uncollectedFees(ctx)
  if (fees.every(f => f === 0n)) throw new Error(`NFT #${nftId} has no fees to compound.`)

  // The harvest fee is charged on the claims; what is left is zapped back into the position's own range.
  const inputs = fees.map(f => f - f * HARVEST_FEE_BP / 10000n)
  const state = await poolState(ctx)
  const zap = await planZapIn(ctx, state, inputs, ctx.tickLower, ctx.tickUpper, slippageBps, addSlippagePct)

  const params = { harvest: simpleHarvest(ctx), zap: zapInParams(ctx, state, zap, ctx.tokenId, ctx.tickLower, ctx.tickUpper) }
  // Whether the position is compounded in place (it stays where it is) follows the farm config; every pool token is swept.
  return callData(ctx, 'compound', [nftPosition(ctx), params, ctx.profile.inPlaceUpdate, transferable(ctx, ctx.tokens)])
}

/**
 * Remove all liquidity, claim the fees and mint a new position around the current price: NftFarmStrategy.rebalance,
 * or .move when the new range has another width or the position's automation must follow it.
 *
 * The range is the pool tick (rounded down to the tick spacing) minus/plus the min/max percent margins, as the
 * quote API computes it (newNftPositionInfo): the upper tick sits one spacing above the current one.
 * @param {Object} params - { chainId, poolData, nftId, provider (EIP-1193), minPricePercentage, maxPricePercentage, slippageBps, addSlippagePct, account (wallet address, to simulate and shrink the swaps) }
 * @returns {Promise<Object>} ContractCallData
 */
export async function buildRebalance({ chainId, poolData, nftId, provider, minPricePercentage, maxPricePercentage, slippageBps = DEFAULT_SLIPPAGE_BPS, addSlippagePct = DEFAULT_ADD_SLIPPAGE_PCT, account }) {
  const ctx = await loadPosition(chainId, poolData, nftId, provider)
  if (ctx.liquidity === 0n) throw new Error(`NFT #${nftId} has no liquidity to rebalance.`)

  const [fees, state] = await Promise.all([uncollectedFees(ctx), poolState(ctx)])
  const target = targetRange(state, minPricePercentage, maxPricePercentage)

  // Fees are claimed and sent to the wallet as-is (outstandingRewards 'harvest'); the liquidity is zapped in.
  const feeTokens = transferable(ctx, ctx.tokens.filter((_, i) => fees[i] > 0n))
  const harvestParams = { harvest: simpleHarvest(ctx), swaps: [], outputTokens: feeTokens, sweepTokens: feeTokens }

  // The quote API's rebalance passes no slippage to the removal: each token's minimum is the amount less the default 0.5%.
  // Only that minimum enters the zap (less the rebalance fee, charged on it); the rest stays with the Sickle.
  const base = positionAmounts(state.sqrtPriceX96, ctx.tickLower, ctx.tickUpper, ctx.liquidity)
  const { minimums } = planRemoval(base)
  const rebalanceFee = rebalanceFeeBp(state.fee)
  const withdrawOut = minimums.map(amount => amount - amount * rebalanceFee / 10000n)
  const withdraw = {
    zap: {
      removeLiquidityParams: {
        nft: ctx.nftManager,
        tokenId: ctx.tokenId,
        liquidity: ctx.liquidity,
        amount0Min: minimums[0],
        amount1Min: minimums[1],
        amount0Max: MAX_UINT128,
        amount1Max: MAX_UINT128,
        extraData: '0x',
      },
      swaps: [],
    },
    tokensOut: transferable(ctx, ctx.tokens),
    extraData: '0x',
  }

  const settings = await resolveRebalanceSettings(ctx, state, target)
  const sweepTokens = transferable(ctx, ctx.tokens)
  const common = { pool: ctx.pool, position: nftPosition(ctx), harvest: harvestParams, withdraw }

  const build = async (swapInputScaleBps, baseSwapAmount, avoidPool = false) => {
    const zap = await planZapIn(ctx, state, withdrawOut, target.tickLower, target.tickUpper, slippageBps, addSlippagePct, swapInputScaleBps, baseSwapAmount, avoidPool)
    const increase = { tokensIn: [], amountsIn: [], zap: zapInParams(ctx, state, zap, 0n, target.tickLower, target.tickUpper), extraData: '0x' }
    const data = !settings.useMove
      ? callData(ctx, 'rebalance', [{ ...common, increase }, sweepTokens])
      : callData(ctx, 'move', [{ ...common, deposit: { farm: nftPosition(ctx).farm, nft: ctx.nftManager, increase } }, settings.nftSettings, sweepTokens])
    return { zap, data }
  }

  // The zap-in swaps are quoted against the pool before this NFT's liquidity is removed: simulate, and shrink them if it reverts.
  const primary = await build()
  if (!account || primary.zap.routes.length === 0 || await succeeds(ctx, account, primary.data)) return primary.data

  const baseSwapAmount = primary.zap.routes[0]?.amountIn
  for (const scale of SWAP_INPUT_RETRY_SCALES_BPS) {
    console.log(`Rebalance simulation failed; retrying with swap inputs at ${scale / 100}%`)
    const candidate = await build(scale, baseSwapAmount)
    if (await succeeds(ctx, account, candidate.data)) return candidate.data
  }

  // The swaps run after the withdrawal, so a route through this position's own pool breaks when the NFT was most of
  // that pool's liquidity (the quote API prices the zap-in without the liquidity being removed): route around the pool.
  for (const scale of [undefined, ...SWAP_INPUT_RETRY_SCALES_BPS]) {
    console.log(`Rebalance simulation failed; retrying without the position's pool${scale ? ` at ${scale / 100}%` : ''}`)
    const candidate = await build(scale, undefined, true)
    if (await succeeds(ctx, account, candidate.data)) return candidate.data
  }
  throw new Error('Rebalance simulation failed at every swap size; not sending.')
}

// NftHarvest for a claim to `out`: claims in `out`, non-transferrable or worth < $0.10 are kept
// as-is, the rest are swapped. Ported from the quote API's planHarvest / buildHarvestRoute.
export async function planHarvest(ctx, fees, out, slippageBps, { keepOnError = false } = {}) {
  const wrappedOut = wrapped(ctx, out)
  const sickle = await holder(ctx)
  const blocked = (ctx.chain.nonTransferrableTokens || []).map(t => t.toLowerCase())
  const claims = ctx.tokens.map((token, i) => ({ token, amount: fees[i] })).filter(c => c.amount > 0n)

  const planned = await Promise.all(claims.map(async claim => {
    if (sameToken(ctx, claim.token, wrappedOut) || blocked.includes(claim.token)) return { keep: claim }
    const request = { chainId: ctx.chainId, tokenIn: claim.token, tokenOut: wrappedOut, amountIn: claim.amount, sender: sickle, slippageBps }
    try {
      const route = await quoteSwap(request)
      // Priced $0 counts as dust too; only an unpriced route (null) is swapped regardless.
      const tiny = typeof route.amountInUsd === 'number' && Number.isFinite(route.amountInUsd) && route.amountInUsd < MIN_HARVEST_SWAP_VALUE_USD
      return tiny ? { keep: claim } : { route }
    } catch (error) {
      const message = error?.message || ''
      // One rule for dust: a claim the aggregator can't route (no route, or a zero output) and that is worth less than
      // the minimum is kept, as the quote API does; a zero output is kept whatever it is worth.
      if (/No swap route/.test(message)) {
        const usd = await dustValueUsd(request)
        if (usd !== null && usd < MIN_HARVEST_SWAP_VALUE_USD) return { keep: claim }
      }
      const zeroOutput = error?.code === 'ZERO_OUTPUT' || /zero output amount/i.test(message)
      // Exits must not fail on a claim that can't be swapped: it is swept as-is.
      if (!keepOnError && !zeroOutput) throw error
      console.warn(`Keeping unswapped harvest token ${claim.token} after quote failure:`, message || error)
      return { keep: claim }
    }
  }))
  const routes = planned.filter(p => p.route).map(p => p.route)

  const outTokens = mergeTokens([...planned.filter(p => p.keep).map(p => p.keep), ...routes.map(r => ({ token: r.tokenOut, amount: r.amountOut }))])
    .filter(t => t.amount !== 0n)
    .map(t => t.token)
  const unwrap = out === NATIVE_TOKEN && outTokens.includes(wrappedOut)
  const outputTokens = outTokens.map(t => unwrap && t === wrappedOut ? NATIVE_TOKEN : t)

  return {
    harvest: simpleHarvest(ctx),
    swaps: routes.map(swapParams),
    // The quote API lists the native token first here (but not in sweepTokens).
    outputTokens: transferable(ctx, unwrap ? [NATIVE_TOKEN, ...outputTokens] : outputTokens),
    sweepTokens: transferable(ctx, [...outputTokens, ...claims.map(c => c.token)]),
  }
}

// NftWithdraw removing all liquidity and swapping both tokens to `out`. Ported from the quote API's
// planLiquidityRemoval / planOptimalWithdraw / buildWithdrawRoute.
async function planWithdraw(ctx, sqrtPriceX96, out, slippageBps, swapInputScaleBps, avoidPool = false) {
  const sickle = await holder(ctx)
  const wrappedOut = wrapped(ctx, out)
  const base = positionAmounts(sqrtPriceX96, ctx.tickLower, ctx.tickUpper, ctx.liquidity)
  // Each token's minimum (amount0Min/amount1Min) is what the swap spends; the rest of the removal stays unswapped.
  const { minimums: amounts } = planRemoval(base, { slippageBps, swapInputScaleBps })

  const routes = (await Promise.all(ctx.tokens.map((token, i) =>
    sameToken(ctx, token, wrappedOut) || amounts[i] <= 0n
      ? null
      : quoteSwap({ chainId: ctx.chainId, tokenIn: token, tokenOut: wrappedOut, amountIn: amounts[i], sender: sickle, slippageBps, excludedPools: avoidPool ? [ctx.pool] : [] }),
  ))).filter(Boolean)

  // What the withdrawal leaves: `out`, plus each pool token's unswapped remainder.
  const direct = ctx.tokens.reduce((sum, token, i) => sameToken(ctx, token, out) ? sum + base[i] : sum, 0n)
  const outAmounts = [
    { token: out, amount: direct + routes.reduce((sum, r) => sum + r.amountOut, 0n) },
    ...ctx.tokens.map((token, i) => ({ token, amount: sameToken(ctx, token, out) ? 0n : base[i] - amounts[i] })),
  ].filter(t => t.amount > 0n)
  const outTokens = outAmounts.map(t => t.token)

  return {
    outTokens,
    params: {
      zap: {
        removeLiquidityParams: {
          nft: ctx.nftManager,
          tokenId: ctx.tokenId,
          liquidity: ctx.liquidity,
          amount0Min: amounts[0],
          amount1Min: amounts[1],
          amount0Max: MAX_UINT128,
          amount1Max: MAX_UINT128,
          extraData: '0x',
        },
        swaps: routes.map(swapParams),
      },
      // As in the quote API, tokensOut (the fee basis) is only set when the withdrawal swaps.
      tokensOut: routes.length > 0 ? transferable(ctx, outTokens) : [],
      extraData: '0x',
    },
  }
}

// The pool's price and tick, and its fee in pips (the position's key, the pool's fee() or the Algebra pool's current fee).
async function poolPrice(ctx) {
  const read = functionName => ctx.client.readContract({ address: ctx.pool, abi: POOL_ABI, functionName })
  const { poolState, feeSource } = ctx.family
  const [state, tierFee] = await Promise.all([read(poolState), feeSource === 'tickSpacingFee' ? slipstreamFee(ctx, read) : null])
  const fee = feeSource === 'key' ? ctx.key : feeSource === 'tickSpacingFee' ? tierFee : state[2]
  return { sqrtPriceX96: state[0], tick: state[1], fee: Number(fee) }
}

// A Slipstream / Ramses pool's fee tier: the factory's fee for the position's tick spacing (500 / 3000 ...), not the pool's dynamic fee().
async function slipstreamFee(ctx, read) {
  const factory = await read('factory')
  return ctx.client.readContract({ address: factory, abi: SLIPSTREAM_FACTORY_ABI, functionName: ctx.family.tierFeeGetter || 'tickSpacingToFee', args: [ctx.key] })
}

// Pool price, fee and tick spacing, the inputs of every range computation.
async function poolState(ctx) {
  const [price, tickSpacing] = await Promise.all([
    poolPrice(ctx),
    ctx.client.readContract({ address: ctx.pool, abi: POOL_ABI, functionName: 'tickSpacing' }),
  ])
  return { ...price, tickSpacing: Number(tickSpacing) }
}

// The range the quote API mints on a rebalance (FarmStrategy.newNftPositionInfo): the margins in percent
// (0.01% per tick of spacing 1) are rounded up to whole tick spacings around the current tick rounded
// down to the spacing, with the upper tick one extra spacing above it.
export function targetRange(state, minPricePercentage, maxPricePercentage) {
  const tick = Number(state?.tick)
  const tickSpacing = Number(state?.tickSpacing)
  const minPct = Number(minPricePercentage)
  const maxPct = Number(maxPricePercentage)
  if (!Number.isFinite(tick) || !Number.isInteger(tickSpacing) || tickSpacing <= 0 || !Number.isFinite(minPct) || !Number.isFinite(maxPct)) {
    throw new Error('Invalid rebalance range parameters')
  }
  const priceDiffPerTick = 0.01 * tickSpacing
  const current = Math.floor(tick / tickSpacing) * tickSpacing
  const tickLower = current - ceilTickSpaces(minPct, priceDiffPerTick) * tickSpacing
  const tickUpper = current + tickSpacing + ceilTickSpaces(maxPct, priceDiffPerTick) * tickSpacing

  const usableMin = Math.ceil(MIN_TICK / tickSpacing) * tickSpacing
  const usableMax = Math.floor(MAX_TICK / tickSpacing) * tickSpacing
  if (!(tickLower >= usableMin && tickUpper <= usableMax && tickLower < tickUpper)) {
    throw new Error('Cannot build the requested NFT target range inside the pool tick bounds')
  }
  return { tickLower, tickUpper, current }
}

const MIN_TICK = -887272
const MAX_TICK = 887272

// Whole tick spacings covering a price margin, tolerating float noise (ceilTickSpaces).
function ceilTickSpaces(pricePercentage, priceDiffPerTick) {
  const tickSpaces = pricePercentage / priceDiffPerTick
  const nearest = Math.round(tickSpaces)
  return Math.abs(tickSpaces - nearest) <= 1e-9 ? nearest : Math.ceil(tickSpaces)
}

// Whether the rebalance can use NftFarmStrategy.rebalance, or needs .move, and the settings that go with it
// (resolveRebalanceSettings): the position's automation settings move with it, and a width change or
// a changed auto-rebalance shape can only be expressed by move.
async function resolveRebalanceSettings(ctx, state, target) {
  const nftSettings = cloneSettings(await readNftSettings(ctx))
  const { tickSpacing, tick } = state
  const width = (lower, upper) => (upper - lower) / tickSpacing - 1
  const current = Math.floor(tick / tickSpacing) * tickSpacing
  const newWidth = width(target.tickLower, target.tickUpper)

  const before = { below: nftSettings.rebalanceConfig.tickSpacesBelow, above: nftSettings.rebalanceConfig.tickSpacesAbove }
  if (nftSettings.autoRebalance) {
    let below = (current - target.tickLower) / tickSpacing
    let above = (target.tickUpper - (current + tickSpacing)) / tickSpacing
    if (below < 0 || above < 0) {
      below = Math.ceil(newWidth / 2)
      above = Math.floor(newWidth / 2)
    }
    nftSettings.rebalanceConfig.tickSpacesBelow = below
    nftSettings.rebalanceConfig.tickSpacesAbove = above
  }
  const sameShape = !nftSettings.autoRebalance
    || (before.below === nftSettings.rebalanceConfig.tickSpacesBelow && before.above === nftSettings.rebalanceConfig.tickSpacesAbove)
  return {
    nftSettings,
    useMove: width(ctx.tickLower, ctx.tickUpper) !== newWidth || !sameShape,
  }
}

function cloneSettings(settings) {
  return {
    ...settings,
    autoDeposit: settings.autoDeposit ?? false,
    rebalanceConfig: { ...settings.rebalanceConfig, rewardConfig: { ...settings.rebalanceConfig.rewardConfig } },
    rewardConfig: { ...settings.rewardConfig },
    exitConfig: { ...settings.exitConfig },
  }
}

// The position's automation settings. Like the quote API (hasCurrentSickleAutomationApproval), they only exist while the
// Sickle has approved the chain's current automation strategy; a Sickle that approved an older one, or none, gets the defaults.
export async function readNftSettings(ctx) {
  const { nftSettingsRegistry, automationStrategy } = ctx.chain
  const sickle = await holder(ctx)
  const approved = await ctx.client.readContract({ address: sickle, abi: SICKLE_APPROVED_ABI, functionName: 'approved' })
  if (approved === zeroAddress) return DEFAULT_NFT_SETTINGS
  // A Sickle that approved an older strategy than the chain's current one gets the defaults.
  if (automationStrategy && approved.toLowerCase() !== automationStrategy.toLowerCase()) return DEFAULT_NFT_SETTINGS

  if (!nftSettingsRegistry) {
    throw new Error(`Cannot preserve active automation settings on chain ${ctx.chainId}: nftSettingsRegistry is not configured`)
  }

  return ctx.client.readContract({
    address: nftSettingsRegistry,
    abi: NFT_SETTINGS_REGISTRY_ABI,
    functionName: 'getNftSettings',
    args: [{ sickle, nftManager: ctx.nftManager, tokenId: ctx.tokenId }],
  })
}

const DEFAULT_NFT_SETTINGS = {
  pool: zeroAddress,
  poolId: '0x0000000000000000000000000000000000000000000000000000000000000000',
  autoRebalance: false,
  rebalanceConfig: {
    tickSpacesBelow: 0,
    tickSpacesAbove: 0,
    bufferTicksBelow: 0,
    bufferTicksAbove: 0,
    dustBP: 0n,
    priceImpactBP: 0n,
    slippageBP: 0n,
    cutoffTickLow: 0,
    cutoffTickHigh: 0,
    delayMin: 0,
    rewardConfig: { rewardBehavior: 0, harvestTokenOut: zeroAddress },
  },
  automateRewards: false,
  rewardConfig: { rewardBehavior: 0, harvestTokenOut: zeroAddress },
  autoExit: false,
  exitConfig: {
    triggerTickLow: 0,
    triggerTickHigh: 0,
    exitTokenOutLow: zeroAddress,
    exitTokenOutHigh: zeroAddress,
    priceImpactBP: 0n,
    slippageBP: 0n,
  },
  extraData: '0x',
  autoDeposit: false,
}

// NftZapIn: the zap-in's swaps, then a mint/increase at the Sickle's balances (amountDesired 0 = all of it).
function zapInParams(ctx, state, zap, tokenId, tickLower, tickUpper) {
  return {
    swaps: zap.routes.map(swapParams),
    addLiquidityParams: {
      nft: ctx.nftManager,
      tokenId,
      pool: { token0: ctx.tokens[0], token1: ctx.tokens[1], fee: state.fee },
      tickLower,
      tickUpper,
      amount0Desired: 0n,
      amount1Desired: 0n,
      amount0Min: zap.minAmounts[0],
      amount1Min: zap.minAmounts[1],
      extraData: ctx.family.addExtraData(ctx),
    },
  }
}

// Swap part of the two pool-token inputs so they match the token ratio of [tickLower, tickUpper] at the pool
// price, and size the add's minimums. The quote API gets this from vfat's own router (/v4/zap-in), which we
// can't use, so the ratio is solved here (pool-liquidity-math: univ3UnitAmountsRatio / splitAmountByRatio) and the
// swap is re-sized from the aggregator's real rate. The minimums follow RouterZapInRouteFinalizer.
export async function planZapIn(ctx, state, inputs, tickLower, tickUpper, slippageBps, addSlippagePct, swapInputScaleBps, baseSwapAmount, avoidPool = false) {
  const sender = await holder(ctx)
  const sa = getSqrtRatioAtTick(tickLower)
  const sb = getSqrtRatioAtTick(tickUpper)
  const sc = state.sqrtPriceX96
  const [a0, a1] = inputs

  // Amounts of token1 per token0 the range needs is R = rn/rd; sell the surplus token.
  const rn = (sc - sa) * sc * sb
  const rd = (sb - sc) * Q192
  let sellIndex, sizeFor
  if (sc <= sa) {
    sellIndex = 1
    sizeFor = () => a1
  } else if (sc >= sb) {
    sellIndex = 0
    sizeFor = () => a0
  } else if (a1 * rd > rn * a0) {
    sellIndex = 1
    // Selling token1 at rate q' (token0 per token1) = qn/qd: s = (a1 rd - rn a0) qd / (rd qd + rn qn)
    sizeFor = (qn, qd) => (a1 * rd - rn * a0) * qd / (rd * qd + rn * qn)
  } else {
    sellIndex = 0
    // Selling token0 at rate q (token1 per token0) = qn/qd: s = (rn a0 - a1 rd) qd / (qn rd + rn qd)
    sizeFor = (qn, qd) => (rn * a0 - a1 * rd) * qd / (qn * rd + rn * qd)
  }
  const available = inputs[sellIndex]
  const tokenIn = ctx.tokens[sellIndex]
  const tokenOut = ctx.tokens[1 - sellIndex]
  // The pool price as the swap rate to start from.
  const rate = sellIndex === 0 ? [sc * sc, Q192] : [Q192, sc * sc]

  const inRange = sc > sa && sc < sb
  let amount = inRange ? sizeFor(...rate) : available
  if (amount > available) amount = available

  const other = inputs[1 - sellIndex]
  const total = a0 * sc * sc / Q192 + a1
  const valueOf = x => sellIndex === 0 ? x * sc * sc / Q192 : x
  const isTiny = x => x <= 0n || (other > 0n && valueOf(x) * 10000n < total * MIN_ZAP_SWAP_SHARE_BP)
  const quoteFn = ctx.quoteSwap || quoteSwap
  const excludedPools = avoidPool ? [ctx.pool] : []
  const quote = amountIn => quoteFn({ chainId: ctx.chainId, tokenIn, tokenOut, amountIn, sender, slippageBps, excludedPools })
  const dust = e => e.priceImpactTooHigh && e.amountInUsd < MAX_SKIPPED_ZAP_SWAP_USD

  const routes = []
  try {
    if (swapInputScaleBps !== undefined && baseSwapAmount !== undefined) {
      // A retry of a simulated-and-failed primary sells a smaller share of the primary's swap.
      const scaled = baseSwapAmount * BigInt(swapInputScaleBps) / 10000n
      if (scaled > 0n) routes.push(await quote(scaled))
    } else if (!isTiny(amount)) {
      // Selling into the position's own pool moves the price the add is made at; thin pools need a smaller swap.
      // (Skipped when the route avoids the pool: its price no longer moves.)
      const impacted = inRange && !avoidPool ? await quoteWithPoolImpact(ctx, state, { sellIndex, inputs, sa, sb, amount, quote, isTiny }) : null
      let route = impacted ? impacted.route : null
      if (!impacted) {
        for (let i = 0; i < MAX_ZAP_QUOTES; i++) {
          route = await quote(amount)
          if (amount === available) break
          let next = sizeFor(route.amountOut, route.amountIn)
          if (next > available) next = available
          if (next <= 0n || isTiny(next)) {
            route = null
            break
          }
          const diff = next > amount ? next - amount : amount - next
          if (diff * 10000n <= amount * ZAP_SWAP_TOLERANCE_BP) break
          amount = next
        }
      }
      // A retry sells a smaller share of the planned amount, as planWithdraw does.
      if (route && swapInputScaleBps !== undefined) {
        const scaled = route.amountIn * BigInt(swapInputScaleBps) / 10000n
        route = scaled > 0n ? await quote(scaled) : null
      }
      if (route) routes.push(route)
    }
  } catch (e) {
    if (!dust(e)) throw e
    console.warn(`Skipping a dust zap-in swap the aggregator can't price: ${e.message}`)
  }

  // The inventory each leg is minted from: what is kept, plus the swap's guaranteed minimum output.
  const basis = [...inputs]
  for (const r of routes) {
    basis[sellIndex] -= r.amountIn
    basis[1 - sellIndex] += r.minAmountOut
  }
  if (basis[0] <= 0n && basis[1] <= 0n) throw new Error('Nothing to add to the position after swapping')
  if ((basis[0] <= 0n) !== (basis[1] <= 0n)) {
    const wanted = sc <= sa ? 0 : sc >= sb ? 1 : undefined
    if (wanted === undefined || basis[wanted] <= 0n) throw new Error('The swap would leave one token that the target range cannot take')
  }
  return { routes, minAmounts: minAddAmounts(basis, sc, slippageBps, addSlippagePct) }
}

// Size and quote a zap-in swap whose own price impact on the position's pool matters: the ratio the range needs
// is taken at the price after the swap, which the aggregator's route moves through the volume it sends to this
// pool (QuoterV2 prices that). Returns `{ route }` (or `{ route: null }` when impact shrinks the swap to zero),
// or null when the swap barely moves the pool (or it can't be priced), so the plain rate-based sizing applies.
async function quoteWithPoolImpact(ctx, state, { sellIndex, inputs, sa, sb, amount, quote, isTiny }) {
  const quoter = ctx.profile?.quoter
  if (!quoter) return null
  const sc = state.sqrtPriceX96
  const tokenIn = ctx.tokens[sellIndex]
  const priced = async volume => {
    if (volume <= 0n) return { out: 0n, sqrtAfter: sc }
    try {
      const { result } = await ctx.client.simulateContract({
        address: quoter,
        abi: QUOTER_ABI,
        functionName: 'quoteExactInputSingle',
        args: [{ tokenIn, tokenOut: ctx.tokens[1 - sellIndex], amountIn: volume, fee: state.fee, sqrtPriceLimitX96: 0n }],
      })
      return { out: result[0], sqrtAfter: result[1] }
    } catch (e) {
      throw Object.assign(e, { pricingFailed: true })
    }
  }

  try {
    const atFull = await priced(amount)
    const moved = atFull.sqrtAfter > sc ? atFull.sqrtAfter - sc : sc - atFull.sqrtAfter
    if (moved * 10000n <= sc * POOL_IMPACT_THRESHOLD_BP) return null

    // The swap's model: all of it through this pool until a real route says otherwise.
    let share = [1n, 1n]
    let rate
    // > 0: too much token1 for the price after selling `s`; < 0: too little.
    const surplus1 = async s => {
      const q = await priced(s * share[0] / share[1])
      const out = rate ? s * rate[0] / rate[1] : q.out
      if (q.sqrtAfter >= sb) return -1n
      if (q.sqrtAfter <= sa) return 1n
      const h = [...inputs]
      h[sellIndex] -= s
      h[1 - sellIndex] += out
      return h[1] * (sb - q.sqrtAfter) * Q192 - (q.sqrtAfter - sa) * q.sqrtAfter * sb * h[0]
    }
    // Selling token0 adds token1, so more of it raises the surplus; selling token1 lowers it.
    const oversold = d => sellIndex === 0 ? d > 0n : d < 0n
    // The balanced size is at most `amount` (the size that ignores the swap's own impact).
    const balanced = async () => {
      if (!oversold(await surplus1(amount))) return amount
      let lo = 0n
      let hi = amount
      for (let i = 0; i < POOL_IMPACT_BISECTIONS; i++) {
        const mid = (lo + hi) / 2n
        if (oversold(await surplus1(mid))) hi = mid
        else lo = mid
      }
      return (lo + hi) / 2n
    }

    let size = await balanced()
    if (size <= 0n || isTiny(size)) return { route: null }
    let route
    for (let i = 0; i < MAX_IMPACT_QUOTES; i++) {
      route = await quote(size)
      // Re-size with this route's real rate and the share of it that runs through the position's pool.
      const poolVolume = route.hops.filter(h => h.pool === ctx.pool && h.tokenIn === tokenIn).reduce((sum, h) => sum + h.swapAmount, 0n)
      share = [route.hops.length > 0 ? poolVolume : route.amountIn, route.amountIn]
      rate = [route.amountOut, route.amountIn]
      if (i === MAX_IMPACT_QUOTES - 1) break
      const next = await balanced()
      if (next <= 0n || isTiny(next)) return { route: null }
      const diff = next > size ? next - size : size - next
      if (diff * 1000n <= size * ZAP_IMPACT_TOLERANCE_PER_MILLE) break
      size = next
    }
    return { route }
  } catch (e) {
    if (!e.pricingFailed) throw e
    console.warn('Could not model the swap price impact, sizing at the pool price:', e.shortMessage || e.message)
    return null
  }
}

// The add's minimum per token: the inventory less the swap slippage, then less a dust allowance spread over the
// two tokens by value (RouterZapInRouteFinalizer.addWithFinalMinAmounts / minAddAmountsByTotalDust). Values use
// the pool price, which only matters relative to each other.
function minAddAmounts(basis, sqrtPriceX96, slippageBps, addSlippagePct) {
  const clampedBps = Math.max(0, Math.min(10000, Number.isFinite(Number(slippageBps)) ? Math.round(Number(slippageBps)) : 0))
  const afterSlippage = basis.map(b => b * BigInt(10000 - clampedBps) / 10000n)
  const price = (Number(sqrtPriceX96) / 2 ** 96) ** 2
  const value0 = Number(afterSlippage[0]) * price
  const value1 = Number(afterSlippage[1])
  if (!Number.isFinite(value0) || !Number.isFinite(value1) || value0 <= 0 || value1 <= 0) {
    return afterSlippage.map(m => applySlippagePct(m, addSlippagePct))
  }
  const totalValue = value0 + value1
  return [value0, value1].map((value, i) => applySlippagePct(afterSlippage[i], Math.min(100, addSlippagePct * totalValue / value)))
}

/**
 * The least a withdrawal must return of one token (nftWithdrawalMinimum, NftWithdrawalSwapProtection.ts): applySlippage,
 * floored as the quote API computes it from the slippage in percent (10000 - bps for whole bps).
 */
export function nftWithdrawalMinimum(amount, slippageBps) {
  return amount * BigInt(Math.floor(10000 - (slippageBps / 100) * 100)) / 10000n
}

/**
 * Plan the removal of a position's liquidity (planLiquidityRemoval). `base` is what the position holds at the pool price.
 * A retry (`swapInputScaleBps`) first scales the amounts down (protectedNftWithdrawalSwapAmounts). The minimum of each
 * token (amount0Min/amount1Min) is that scaled amount less the slippage; the swap spends exactly the minimum, and
 * what the removal returns above it stays unswapped.
 * @returns {{ minimums: bigint[], residuals: bigint[] }} residuals: base minus the minimum, per token
 */
export function planRemoval(base, { slippageBps = DEFAULT_REMOVAL_SLIPPAGE_BPS, swapInputScaleBps } = {}) {
  const minimums = base.map(amount => nftWithdrawalMinimum(swapInputScaleBps === undefined ? amount : amount * BigInt(swapInputScaleBps) / 10000n, slippageBps))
  return { minimums, residuals: base.map((amount, i) => amount - minimums[i]) }
}

function applySlippagePct(amount, pct) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0))
  return amount * BigInt(Math.floor(10000 - clamped * 100)) / 10000n
}

async function succeeds(ctx, account, data) {
  try {
    await ctx.client.call({ account, to: data.address, data: encodeFunctionData(data), value: data.value })
    return true
  } catch (e) {
    console.warn('Simulation reverted:', e.shortMessage || e.message)
    return false
  }
}

async function loadPosition(chainId, poolData, nftId, provider) {
  if (!canBuildLocally(chainId, poolData)) throw new Error('Local Sickle builder does not support this pool')
  const chain = getSickleChain(chainId)
  const nftManager = poolData.nftManagerAddress.toLowerCase()
  const profile = getProfile(chainId, nftManager)
  const family = FAMILIES[profile.family]
  const { layout } = family
  const tokenId = BigInt(nftId)

  const client = createPublicClient({ transport: custom(provider) })
  const words = await client.readContract({ address: nftManager, abi: positionsAbi(layout.words), functionName: 'positions', args: [tokenId] })
  const address = word => `0x${(word & ((1n << 160n) - 1n)).toString(16).padStart(40, '0')}`
  const int24 = word => Number(BigInt.asIntN(24, word))

  return {
    chainId: Number(chainId), chain, client, nftManager, tokenId, profile, family,
    // The pool's fee (Uniswap V3) or tick spacing (Slipstream) the position is keyed by.
    key: layout.key === undefined ? undefined : family.keyType === 'fee' ? Number(words[layout.key]) : int24(words[layout.key]),
    deployer: layout.deployer === undefined ? undefined : address(words[layout.deployer]),
    liquidity: words[layout.liquidity], tickLower: int24(words[layout.tickLower]), tickUpper: int24(words[layout.tickUpper]),
    pool: poolData.poolAddress.toLowerCase(),
    tokensOwed: [words[layout.owed0], words[layout.owed1]],
    tokens: [address(words[layout.token0]), address(words[layout.token1])],
  }
}

// The NFT's holder: the Sickle, which collects the fees and runs the swaps.
async function holder(ctx) {
  if (!ctx.holder) ctx.holder = ctx.client.readContract({ address: ctx.nftManager, abi: NFT_MANAGER_ABI, functionName: 'ownerOf', args: [ctx.tokenId] })
  return ctx.holder
}

// Fees a collect() from the NFT's holder (the Sickle) would return, including fees not yet
// credited to tokensOwed.
async function uncollectedFees(ctx) {
  // A farm that takes no LP fees claims none (the quote API reports 0 and doesn't simulate the collect).
  if (!lpFees(ctx)) return [0n, 0n]
  try {
    const owner = await holder(ctx)
    const { result } = await ctx.client.simulateContract({
      address: ctx.nftManager,
      abi: NFT_MANAGER_ABI,
      functionName: 'collect',
      args: [{ tokenId: ctx.tokenId, recipient: owner, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }],
      account: owner,
    })
    return result
  } catch (e) {
    console.warn('Could not simulate fee collection, using tokensOwed:', e)
    return ctx.tokensOwed
  }
}

// Whether the held position's claim collects the LP fees (lpFeesShare > 0 in the quote API's farm config).
function lpFees(ctx) {
  return ctx.profile.lpFees !== false
}

function nftPosition(ctx) {
  return { farm: { stakingContract: ctx.nftManager, poolIndex: 0n }, nft: ctx.nftManager, tokenId: ctx.tokenId }
}

// Fees are claimed for both pool tokens; non-transferrable ones are dropped, as the quote API does.
function simpleHarvest(ctx) {
  return { rewardTokens: transferable(ctx, ctx.tokens), amount0Max: lpFees(ctx) ? MAX_UINT128 : 0n, amount1Max: lpFees(ctx) ? MAX_UINT128 : 0n, extraData: ctx.profile.claimExtraData?.(ctx) ?? '0x' }
}

function transferable(ctx, tokens) {
  const blocked = (ctx.chain.nonTransferrableTokens || []).map(t => t.toLowerCase())
  return [...new Set(tokens)].filter(t => t !== zeroAddress && !blocked.includes(t))
}

// Swaps to the native token go to the wrapped native token (UniV3 pools never hold native ETH).
function wrapped(ctx, token) {
  return token === NATIVE_TOKEN ? ctx.chain.wrappedNative.toLowerCase() : token
}

function sameToken(ctx, a, b) {
  const wrappedNative = ctx.chain.wrappedNative.toLowerCase()
  return a === b || (a === wrappedNative && b === NATIVE_TOKEN) || (b === wrappedNative && a === NATIVE_TOKEN)
}

// Sum amounts per token, keeping first-seen order.
function mergeTokens(amounts) {
  const merged = new Map()
  for (const { token, amount } of amounts) merged.set(token, (merged.get(token) || 0n) + amount)
  return [...merged].map(([token, amount]) => ({ token, amount }))
}

// Token amounts of a position at the pool price, rounded as the quote API's calculateUserLiquidity.
function positionAmounts(sqrtPriceX96, tickLower, tickUpper, liquidity) {
  const minSqrtPrice = getSqrtRatioAtTick(Math.min(tickLower, tickUpper))
  const maxSqrtPrice = getSqrtRatioAtTick(Math.max(tickLower, tickUpper))
  const price = sqrtPriceX96 < minSqrtPrice ? minSqrtPrice : sqrtPriceX96 > maxSqrtPrice ? maxSqrtPrice : sqrtPriceX96
  const scaledLiquidity = liquidity << 96n
  return [
    (scaledLiquidity * (maxSqrtPrice - price)) / (maxSqrtPrice * price),
    (scaledLiquidity * (price - minSqrtPrice)) >> 192n,
  ]
}

function callData(ctx, functionName, args) {
  return {
    chainId: ctx.chainId,
    address: ctx.chain.nftStrategy,
    abi: NFT_FARM_STRATEGY_ABI,
    functionName,
    args,
    value: 0n,
  }
}
