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

import { createPublicClient, custom, encodeAbiParameters, encodeFunctionData, formatEther, zeroAddress } from 'viem'
import { NFT_FARM_STRATEGY_ABI, NFT_SETTINGS_REGISTRY_ABI } from './nft-farm-strategy-abi.js'
import { getSickleChain } from './chains.js'
import { NATIVE_TOKEN, DEFAULT_SLIPPAGE_BPS, canSwapLocally, quoteSwap, dustValueUsd, swapParams, isUnswappable, isTransientSwapError } from './swap.js'
import { getSqrtRatioAtTick } from '../uniswap/index.js'
import { pendingMerklRewards } from './merkl.js'

const MAX_UINT128 = (1n << 128n) - 1n

// Sonic's xAQUA is left out of the claims altogether (buildRewardClaims), though it is a locked reward that is claimed in kind elsewhere.
const SONIC_XAQUA = '0x4e0bd8bd175bd3ba4d20e068a56ea213289c4e84'

const MERKL_CLAIM_EXTRA_DATA_ABI = [{
  type: 'tuple',
  components: [
    { name: 'claimTokens', type: 'address[]' },
    { name: 'amounts', type: 'uint256[]' },
    { name: 'proofs', type: 'bytes32[][]' },
    { name: 'feeClaimExtraData', type: 'bytes' },
  ],
}]

// The quote API skips swapping harvest claims worth less than this (MIN_HARVEST_SWAP_VALUE_USD).
const MIN_HARVEST_SWAP_VALUE_USD = 0.1

// The slippage on a withdrawal's minimums when the action has none of its own: FarmStrategyRouteBuilderV5.removeLiquidity's
// default of 0.5%. Exit-to-underlying, rebalance and move use it whatever slippage the user chose for their swaps.
const DEFAULT_REMOVAL_SLIPPAGE_BPS = 50

// Fee the strategy charges on harvested fees that are compounded or swept (harvestFee 0.9%), in 1/10000.
const HARVEST_FEE_BP = 90n

// Fee the strategy charges on what a withdrawal that swaps pays out (tokensOut is its basis: 0.09%, seen in eth_simulateV1), in 1/10000.
const WITHDRAW_SWAP_FEE_BP = 9n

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

// The most a balancing swap (a zap-in's or a reward swap into the pool tokens) may lose against the fair price, in percent: the pool
// price for a pool-token pair (beyond the position's pool fee), the aggregator's USD values for any other token. A route over it is
// skipped; with none left the build refuses. Exits and claims to one token are not held to it.
export const MAX_BALANCING_SWAP_LOSS_PCT = 3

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
 *  verified - { held, staked }: whether the output matched quote.vfat.io for live NFTs held by the Sickle / staked in the manager's
 *             farm; only verified profiles are used, each mode on its own (see setAllowUnverifiedProfiles)
 *  staked   - the manager's staked farm, when the builders cover it, one of:
 *             { masterChef, rewardToken, poolFactory }: a MasterChefV3 with a pid (vfat-api static/farms/pancakeSwap.ts); the farm's
 *               lens is the chain's connectorLens
 *             { gauge: { voter, rewardToken } }: Slipstream gauges, one per pool, that take the NFT in custody. The pages pass
 *               the gauge as the staking address and no pid. `voter` is the Voter of the manager's pool factory (read from the CLFactory
 *               that vfat-api's config names), the root of trust for a gauge: the page's own gauge is never taken at its word
 *             { shadow: { voter, poolFactory, rewardToken, x33, shadow } }: Shadow (Ramses V3): the NFT stays with the Sickle while
 *               the pool's gauge pays its holder, so the gauge is the farm whenever the pool has one (the page's staking address, the pool
 *               or the gauge, is not trusted). Held and staked are not told apart: a held build would skip the gauge's rewards
 *  inPlaceUpdate - compound's third argument: the farm config's inPlaceUpdate for a held NFT (vfat-api
 *             static/farms; a manager that only has a staked config is read as held: UniswapV3PositionConfig.unstakedConfig,
 *             which sets it true). Camelot and QuickSwap's configs leave it unset, so the quote API sends false.
 *  lpFees   - false when the held config's lpFeesShare is 0: the claim then collects nothing (amount0Max/amount1Max 0)
 *             and no fees are simulated. No profile needs it today (held configs use lpFeesShare >= 0.9).
 *  quoter   - Uniswap QuoterV2: it prices a swap against the position's pool, so a zap-in into a thin pool can
 *             account for the price its own swap moves. Without one, the zap-in is sized from the aggregator's quote only.
 *  quoterKey - 'tickSpacing' when the quoter selects the pool by tick spacing instead of fee (Ramses / Shadow). Default: fee.
 */
const UNVERIFIED = { held: false, staked: false }
const HELD = { held: true, staked: false }
const STAKED = { held: false, staked: true }
const HELD_AND_STAKED = { held: true, staked: true }
const univ3 = { family: 'univ3', verified: UNVERIFIED, inPlaceUpdate: true }
const slipstream = { family: 'slipstream', verified: UNVERIFIED, inPlaceUpdate: true }
const ramsesV3 = { family: 'ramsesV3', verified: UNVERIFIED, inPlaceUpdate: true }
const algebraV1 = { family: 'algebraV1', verified: UNVERIFIED, inPlaceUpdate: false }

// PancakeSwap V3: the NFT manager is the same on every chain; staked NFTs sit in a MasterChefV3 (the pool is its pid).
const PANCAKE_FACTORY = '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865'
const pancake = (masterChef, rewardToken) => ({ ...univ3, staked: { masterChef, rewardToken, poolFactory: PANCAKE_FACTORY } })

// Slipstream (Aerodrome, Velodrome): NFTs staked in a pool's gauge; the Voter and the reward come from the farm configs (vfat-api static/farms).
const AERODROME_VOTER = '0x16613524e02ad97edfef371bc883f2f5d6c480a5'
const AERO = '0x940181a94a35a4569e4529a3cdfb74e38fd98631'
const VELODROME_VOTER = '0x41c914ee0c7e1a5edcd0295623e6dc557b5abf3c'
const VELO = '0x9560e827af36c94d2ac33a39bce1fe78631088db'
const slipstreamGauge = (voter, rewardToken, profile = slipstream) => ({ ...profile, staked: { gauge: { voter, rewardToken } } })

// Shadow's gauge rewards: xSHADOW (the config's rewardToken) is claimed as x33 while x33 is unlocked (claim behavior 1), else as SHADOW at half (behavior 0), see convertShadowRewards.
const SHADOW_STAKED = {
  shadow: {
    voter: '0x9f59398d0a397b2eeb8a6123a6c7295cb0b0062d',
    poolFactory: '0xcd2d0637c94fe77c2896bbcbb174ceffb08de6d7',
    rewardToken: '0x5050bc082ff4a74fb6b0b04385defddb114b2424',
    x33: '0x3333111a391cc08fa51353e9195526a70b333333',
    shadow: '0x3333b97138d4b086720b5ae8a7844b1345a33333',
  },
}

const PROFILES = {
  1: {
    '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364': pancake('0x556b9306565093c855aea9ae92a594704c2cd59e', '0x152649ea73beab28c5b49b26eb48f7ead6d4c898'), // Pancake
    '0xc36442b4a4522e871399cd717abdd847ab11fe88': univ3, // Uniswap
    '0x290a0376177a172911baba25f6c15e1748f4ae47': univ3, // 9mm
    '0x2214a42d8e2a1d20635c2cb0664422c528b6a432': univ3, // Sushi
  },
  10: {
    '0xc36442b4a4522e871399cd717abdd847ab11fe88': { ...univ3, verified: HELD }, // Uniswap
    '0xbb5dfe1380333cee4c2eebd7202c80de2256adf4': slipstream, // Velodrome
    '0x416b433906b1b72fa758e166e239c43d68dc6f29': slipstreamGauge(VELODROME_VOTER, VELO, { ...slipstream, verified: HELD_AND_STAKED }), // Velodrome
    '0xf7f8ccce99ca2896ec75d3a399d152db96808399': slipstreamGauge(VELODROME_VOTER, VELO, { ...slipstream, verified: STAKED }), // Velodrome
  },
  56: {
    '0x7b8a01b39d58278b5de7e48c8449c9f4f5170613': { ...univ3, verified: HELD }, // Uniswap
    '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364': { ...pancake('0x556b9306565093c855aea9ae92a594704c2cd59e', '0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82'), verified: STAKED }, // Pancake
    '0xf8c30c3c362941c23025f2ea30b066a73c982f63': slipstream, // Topaz
  },
  137: {
    '0x8ef88e4c7cfbbac1c163f7eddd4b578792201de6': { ...algebraV1, verified: HELD }, // QuickSwap
    '0xc36442b4a4522e871399cd717abdd847ab11fe88': { ...univ3, verified: HELD }, // Uniswap
  },
  143: {
    '0x7197e214c0b767cfb76fb734ab638e2c192f4e53': univ3, // Uniswap
    '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364': univ3, // Pancake
  },
  146: {
    '0x77dcc9b09c6ae94cdc726540735682a38e18d690': univ3, // Wagmi
    '0x61ff993976682601a819a231837dd865382d8e9c': univ3, // 9mm
    '0x743e03cceb4af2efa3cc76838f6e8b50b63f184c': univ3, // Uniswap
    // Shadow: its gauge rewards accrue while the Sickle holds the NFT and only the holder can claim them, so every Shadow build goes
    // through the pool's gauge when there is one (kind 'shadow'); there is no held build without it.
    // The quoter matters: Shadow's pools can be thin enough for a zap-in swap to move the price out of the new range.
    '0x12e66c8f215ddd5d48d150c8f46ad0c6fb0f4406': { ...ramsesV3, quoter: '0x219b7adebc0935a3ec889a148c6924d51a07535a', quoterKey: 'tickSpacing', staked: SHADOW_STAKED, verified: STAKED }, // Shadow
  },
  999: {
    '0x6eda206207c09e5428f281761ddc0d300851fbc8': univ3, // Hyperswap
    '0x934c4f47b2d3ffca0156a45deb3a436202af1efa': univ3, // Hybra
    '0xead19ae861c29bbb2101e834922b2feee69b9091': univ3, // ProjectX
    '0xf56b42c7a9809fcfcfbf734a21b6e3f6b32f8077': univ3, // Hypertrade
    '0xcc9e3991360229fd13694022b9456d371f1a2568': slipstream, // Hybra new
  },
  8453: {
    '0x827922686190790b37229fd06084350e74485b72': slipstreamGauge(AERODROME_VOTER, AERO, { ...slipstream, verified: HELD_AND_STAKED }), // Aerodrome
    '0xc741beb2156827704a1466575cca1cbf726a1178': slipstream, // Aerodrome
    '0xe1f8cd9ac4e4a65f54f38a5cdafca44f6dd68b53': slipstreamGauge(AERODROME_VOTER, AERO, { ...slipstream, verified: HELD }), // Aerodrome new
    '0xde151d5c92bfaa288db4b67c21cd55d5826bcc93': univ3, // BaseSwap
    '0x80c7dd17b01855a6d2347444a0fcc36136a314de': univ3, // Sushi
    '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364': { ...pancake('0xc6a2db661d5a5690172d8eb0a7dea2d3008665a3', '0x3055913c90fcc1a6ce9a358911721eeb942013a1'), verified: STAKED }, // Pancake
    '0x03a520b32c04bf3beef7beb72e919cf822ed34f1': univ3, // Uniswap
    '0x1409a523f5be27989af9321cc0ec1d441aca6d9b': univ3, // 9mm
    '0x9475d90bcaffdad562c2146fc88cbe39d3aad094': univ3, // Omni
  },
  9745: {
    '0x743e03cceb4af2efa3cc76838f6e8b50b63f184c': univ3, // Uniswap
  },
  42161: {
    '0xc36442b4a4522e871399cd717abdd847ab11fe88': { family: 'univ3', verified: HELD, inPlaceUpdate: true, quoter: '0x61ffe014ba17989e743c5f6cb21bf9697530b21e' }, // Uniswap
    '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364': { ...pancake('0x5e09acf80c0296740ec5d6f643005a4ef8daa694', '0x1b896893dfc86bb67cf57767298b9073d2c1ba2c'), verified: HELD_AND_STAKED }, // Pancake
    '0xf0cbce1942a68beb3d1b73f0dd86c8dcc363ef49': { ...univ3, verified: HELD }, // Sushi
    '0x00c7f3082833e796a5b3e4bd59f6642ff44dcd15': { ...algebraV1, verified: HELD }, // Camelot
  },
  43114: {
    '0x655c406ebfa14ee2006250925e54ec43ad184f8b': univ3, // Uniswap
    '0xf40937279f38d0c1f97afa5919f1cb3cb7f06a7f': univ3, // Pangolin
  },
  59144: {
    '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364': pancake('0x22e2f236065b780fa33ec8c4e58b99ebc8b55c57', '0x0d1e753a25ebda689453309112904807625befbe'), // Pancake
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

// Whether the page means a staked position: a pool index goes with a farm (MasterChef), whatever its value (0 is a pid too).
const isStakedPool = poolData => poolData?.pid !== undefined && poolData?.pid !== null

/**
 * What the page's poolData asks for, by the manager's profile: the profile and a kind.
 *  held       - the NFT sits with the Sickle and the farm is the manager (the pages pass the pool as the staking address)
 *  masterChef - staked in a MasterChefV3 under a pid
 *  gauge      - staked in a Slipstream gauge (the staking address is not the pool, and there is no pid)
 *  shadow     - Shadow: the gauge of the pool decides on chain (see loadShadow), whatever the staking address says
 * Null when the manager's mode is not enabled (verified) or the page's shape fits none.
 */
function positionKind(chainId, poolData) {
  const pool = poolData?.poolAddress?.toLowerCase()
  const staking = poolData?.stakingAddress?.toLowerCase()
  const nftManager = poolData?.nftManagerAddress?.toLowerCase()
  if (!pool || !staking || !nftManager) return null
  const profile = PROFILES[Number(chainId)]?.[nftManager]
  if (!profile) return null
  const farm = profile.staked
  const enabled = staked => (profile.verified[staked ? 'staked' : 'held'] || allowUnverifiedProfiles) ? profile : null
  if (farm?.shadow) return enabled(true) && { profile, kind: 'shadow' }
  if (isStakedPool(poolData)) {
    // Staked: the page's farm must be the manager's known MasterChef (the chain confirms it, and the pid, when the position is loaded).
    const pid = Number(poolData.pid)
    return farm?.masterChef && enabled(true) && staking === farm.masterChef && Number.isInteger(pid) && pid >= 0 ? { profile, kind: 'masterChef' } : null
  }
  if (staking !== pool && farm?.gauge) return enabled(true) && { profile, kind: 'gauge' }
  // Held (unstaked) NFTs: pages pass the pool as the staking address. Other farms are other families.
  return staking === pool && enabled(false) ? { profile, kind: 'held' } : null
}

// Ramses / Shadow's QuoterV2 selects the pool by tick spacing.
const TICK_SPACING_QUOTER_ABI = [{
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
      { name: 'tickSpacing', type: 'int24' },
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

// MasterChefV3 (PancakeSwap V3): the staked position's owner (the Sickle) and pool index.
const MASTERCHEF_ABI = [
  {
    name: 'userPositionInfos',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [
      { name: 'liquidity', type: 'uint128' }, { name: 'boostLiquidity', type: 'uint128' }, { name: 'tickLower', type: 'int24' }, { name: 'tickUpper', type: 'int24' },
      { name: 'rewardGrowthInside', type: 'uint256' }, { name: 'reward', type: 'uint256' }, { name: 'user', type: 'address' }, { name: 'pid', type: 'uint256' }, { name: 'boostMultiplier', type: 'uint256' },
    ],
  },
  { name: 'nonfungiblePositionManager', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address' }] },
]

// SickleFactory: admins(sickle) is the owner of a Sickle (zero for any other address); sickles(owner) is the owner's Sickle.
const SICKLE_FACTORY_ABI = ['admins', 'sickles'].map(name => ({
  name,
  type: 'function',
  stateMutability: 'view',
  inputs: [{ name: '', type: 'address' }],
  outputs: [{ name: '', type: 'address' }],
}))

// vfat's connector lens: a staked position's pending rewards (and fees), as the quote API reads them.
const CONNECTOR_LENS_ABI = [{
  name: 'getPositionInfo',
  type: 'function',
  stateMutability: 'view',
  inputs: [
    { name: 'registry', type: 'address' },
    { name: 'poolFactory', type: 'address' },
    { name: 'user', type: 'address' },
    {
      name: 'position',
      type: 'tuple',
      components: [
        { name: 'farm', type: 'tuple', components: [{ name: 'stakingContract', type: 'address' }, { name: 'poolIndex', type: 'uint256' }] },
        { name: 'nft', type: 'address' },
        { name: 'tokenId', type: 'uint256' },
      ],
    },
    { name: 'rewardTokens', type: 'address[]' },
  ],
  outputs: [
    {
      name: 'info',
      type: 'tuple',
      components: [
        { name: 'liquidity', type: 'uint128' }, { name: 'tickLower', type: 'int24' }, { name: 'tickUpper', type: 'int24' }, { name: 'isStaked', type: 'bool' },
        { name: 'fees0', type: 'uint256' }, { name: 'fees1', type: 'uint256' }, { name: 'tokenRewards', type: 'uint256[]' },
      ],
    },
    { name: 'poolKey', type: 'tuple', components: [{ name: 'poolAddress', type: 'address' }, { name: 'poolId', type: 'bytes32' }] },
  ],
}]

// Slipstream (Aerodrome, Velodrome): a pool's Voter knows its gauges; a gauge knows its NFT manager, its reward and the NFTs staked by an account.
const VOTER_ABI = [
  { name: 'isGauge', type: 'function', stateMutability: 'view', inputs: [{ name: '', type: 'address' }], outputs: [{ name: '', type: 'bool' }] },
  { name: 'isAlive', type: 'function', stateMutability: 'view', inputs: [{ name: '', type: 'address' }], outputs: [{ name: '', type: 'bool' }] },
  { name: 'poolForGauge', type: 'function', stateMutability: 'view', inputs: [{ name: '', type: 'address' }], outputs: [{ name: '', type: 'address' }] },
  // Shadow's Voter: the gauge of a pool, zero when it has none
  { name: 'gaugeForPool', type: 'function', stateMutability: 'view', inputs: [{ name: '', type: 'address' }], outputs: [{ name: '', type: 'address' }] },
]

const SLIPSTREAM_GAUGE_ABI = [
  { name: 'nft', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address' }] },
  { name: 'rewardToken', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address' }] },
  { name: 'stakedContains', type: 'function', stateMutability: 'view', inputs: [{ name: 'depositor', type: 'address' }, { name: 'tokenId', type: 'uint256' }], outputs: [{ name: '', type: 'bool' }] },
  { name: 'earned', type: 'function', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }, { name: 'tokenId', type: 'uint256' }], outputs: [{ name: '', type: 'uint256' }] },
]

// Shadow's gauge (Ramses V3): rewards accrue to the NFT, by token.
const SHADOW_GAUGE_ABI = [
  { name: 'getRewardTokens', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address[]' }] },
  { name: 'earned', type: 'function', stateMutability: 'view', inputs: [{ name: 'token', type: 'address' }, { name: 'tokenId', type: 'uint256' }], outputs: [{ name: '', type: 'uint256' }] },
  { name: 'getReward', type: 'function', stateMutability: 'nonpayable', inputs: [{ name: 'tokenId', type: 'uint256' }, { name: 'tokens', type: 'address[]' }], outputs: [] },
]

const CL_FACTORY_ABI = [
  { name: 'getPool', type: 'function', stateMutability: 'view', inputs: [{ name: 'tokenA', type: 'address' }, { name: 'tokenB', type: 'address' }, { name: 'tickSpacing', type: 'int24' }], outputs: [{ name: '', type: 'address' }] },
]

// x33, the wrapper xSHADOW is claimed as while isUnlocked(): ratio() is the xSHADOW one x33 is worth (1e18 = 1).
const X33_ABI = [
  { name: 'isUnlocked', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'bool' }] },
  { name: 'ratio', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint256' }] },
]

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
  return !!getSickleChain(Number(chainId)) && !!positionKind(chainId, poolData)
}

/**
 * Withdraw the NFT to the wallet, collecting its fees: NftFarmStrategy.simpleExit
 *
 * Every builder below takes the same optional `account` (the wallet: the transaction is then simulated, and a pending Merkl
 * claim whose proof went stale is left out) and `onNotice` (called with a message for the user when Merkl rewards had to be
 * left out; they stay claimable later).
 * @param {Object} params - { chainId, poolData, nftId, provider (EIP-1193), account, onNotice }
 * @returns {Promise<Object>} ContractCallData
 */
export async function buildWithdrawNft(params) {
  return buildWithMerkl(params, async ctx => {
    await noticeGaugeLeftBehind(ctx)
    const make = async () => {
      const claims = await loadClaims(ctx)
      return callData(ctx, 'simpleExit', [nftPosition(ctx, claims), simpleHarvest(ctx, claims), '0x'])
    }
    const data = await make()
    // Skipping a closed gauge: if collecting the LP fees reverts in the pool (it does for some), the NFT still moves with zero maxima.
    if (ctx.gaugeRefuses && params.account && await revertsOrStop(ctx, params.account, data)) {
      ctx.lpFees = false
      ctx.fees = undefined
      return make()
    }
    return data
  })
}

/**
 * Remove all liquidity and send both tokens plus fees to the wallet: NftFarmStrategy.exit
 * @param {Object} params - { chainId, poolData, nftId, provider (EIP-1193), account, onNotice }
 * @returns {Promise<Object>} ContractCallData
 */
export async function buildExitToUnderlying(params) {
  return buildWithMerkl(params, async ctx => {
    if (ctx.liquidity === 0n) throw new Error(`NFT #${params.nftId} has no liquidity to exit. Use Withdraw NFT instead.`)
    await noticeGaugeLeftBehind(ctx)

    // As in the quote API, the harvest outputs are the tokens claimed (merged by token). The strategy
    // charges its harvest fee on outputTokens, then sweeps them.
    const claims = await loadClaims(ctx)
    const claimTokens = transferable(ctx, mergeTokens(claims).map(c => c.token))
    const harvestParams = {
      harvest: simpleHarvest(ctx, claims),
      swaps: [],
      outputTokens: claimTokens,
      sweepTokens: harvestSweepTokens(ctx, claimTokens, claims),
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
    const data = callData(ctx, 'exit', [nftPosition(ctx, claims), harvestParams, withdrawParams, finalSweep(ctx, [...ctx.tokens, ...claimableTokens(ctx), ...claims.map(c => c.token)])])
    // A position skipping a closed gauge is checked by simulation: some pools refuse to remove its liquidity, and only Withdraw works.
    if (ctx.gaugeRefuses && params.account && await revertsOrStop(ctx, params.account, data)) throw Object.assign(new Error(EXIT_BLOCKED_MESSAGE), { userFacing: true })
    return data
  })
}

/**
 * Collect the fees as-is (no swap) to the wallet: NftFarmStrategy.simpleHarvest
 * @param {Object} params - { chainId, poolData, nftId, provider (EIP-1193), account, onNotice }
 * @returns {Promise<Object>} ContractCallData
 */
export async function buildClaimToUnderlying(params) {
  return buildWithMerkl(params, async ctx => {
    assertGaugePays(ctx)
    const claims = await loadClaims(ctx)
    if (claims.length === 0) throw new Error(`NFT #${params.nftId} has no fees to claim.`)
    return callData(ctx, 'simpleHarvest', [nftPosition(ctx, claims), simpleHarvest(ctx, claims)])
  })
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
 * @param {Object} params - { chainId, poolData, nftId, provider (EIP-1193), tokenOut, slippageBps, account, onNotice }
 * @returns {Promise<Object>} ContractCallData
 */
export async function buildHarvestToToken({ tokenOut = NATIVE_TOKEN, slippageBps = DEFAULT_SLIPPAGE_BPS, ...params }) {
  return buildWithMerkl(params, async ctx => {
    assertGaugePays(ctx)
    const claims = await loadClaims(ctx)
    if (claims.length === 0) throw new Error(`NFT #${params.nftId} has no fees to claim.`)

    const harvestParams = await planHarvest(ctx, claims, tokenOut.toLowerCase(), slippageBps)
    const data = callData(ctx, 'harvest', [nftPosition(ctx, claims), harvestParams])
    await noteSummary(ctx, data, tokenOut.toLowerCase(), harvestParams)
    return data
  })
}

/**
 * Remove all liquidity, swap it and the fees to one token, and send it to the wallet: NftFarmStrategy.exit
 *
 * With `account` (the wallet), the call is simulated and, if it reverts, rebuilt with smaller swap
 * inputs, as the quote API does.
 * @param {Object} params - { chainId, poolData, nftId, provider (EIP-1193), tokenOut, slippageBps, account, onNotice }
 * @returns {Promise<Object>} ContractCallData
 */
export async function buildExitToToken({ tokenOut = NATIVE_TOKEN, slippageBps = DEFAULT_SLIPPAGE_BPS, ...params }) {
  const { account } = params
  const exit = async ctx => {
    if (ctx.liquidity === 0n) throw new Error(`NFT #${params.nftId} has no liquidity to exit. Use Withdraw NFT instead.`)
    await noticeGaugeLeftBehind(ctx)

    const out = tokenOut.toLowerCase()
    // The claims and the swaps that turn them into `out`; planned again when the Merkl claim has to be left out.
    const plan = async () => {
      const claims = await loadClaims(ctx)
      const [harvestParams, { sqrtPriceX96 }] = await Promise.all([
        planHarvest(ctx, claims, out, slippageBps, { keepOnError: true }),
        poolPrice(ctx),
      ])
      return { claims, harvestParams, sqrtPriceX96 }
    }

    const make = async ({ claims, harvestParams, sqrtPriceX96 }, swapInputScaleBps, avoidPool = false) => {
      const withdraw = await planWithdraw(ctx, sqrtPriceX96, out, slippageBps, swapInputScaleBps, avoidPool)
      const sweep = finalSweep(ctx, [...withdraw.outTokens, ...claimableTokens(ctx), ...claims.map(c => c.token)])
      const data = callData(ctx, 'exit', [nftPosition(ctx, claims), harvestParams, withdraw.params, sweep])
      await noteSummary(ctx, data, out, harvestParams, withdraw)
      return { withdraw, data }
    }

    let planned = await plan()
    const build = (swapInputScaleBps, avoidPool) => make(planned, swapInputScaleBps, avoidPool)

    // A stale Merkl proof reverts the whole exit whatever the swaps: settle that before the swap-shrinking retries.
    const first = await build(ctx.tickUpper - ctx.tickLower === 1 ? ONE_TICK_SWAP_INPUT_SCALE_BPS : undefined)
    const bare = await withoutStaleMerkl(ctx, account, first.data, async () => (await make(await plan(), ctx.tickUpper - ctx.tickLower === 1 ? ONE_TICK_SWAP_INPUT_SCALE_BPS : undefined)).data)
    if (bare !== first.data) return bare

    if (ctx.tickUpper - ctx.tickLower === 1) {
      if (!account || first.withdraw.params.zap.swaps.length === 0 || await succeeds(ctx, account, first.data)) {
        return first.data
      }
      throw new Error('Exit simulation failed for 1-tick position; not sending.')
    }

    if (!account || first.withdraw.params.zap.swaps.length === 0 || await succeeds(ctx, account, first.data)) return first.data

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
        if (isTransientSwapError(e)) throw e
        console.warn('No route around the position\'s pool:', e.message)
        break
      }
      if (await succeeds(ctx, account, candidate.data)) return candidate.data
    }
    throw new Error('Exit simulation failed at every swap size; not sending.')
  }
  return buildWithMerkl(params, async ctx => {
    try {
      return await exit(ctx)
    } catch (e) {
      // A position skipping a closed gauge whose pool refuses to remove liquidity: only Withdraw works.
      if (ctx.gaugeRefuses && ctx.simulationFault && !e.userFacing) throw Object.assign(new Error(SIMULATION_FAILED_MESSAGE), { userFacing: true })
      if (ctx.gaugeRefuses && !e.userFacing && !isTransientSwapError(e) && /simulation failed/.test(e.message)) throw Object.assign(new Error(EXIT_BLOCKED_MESSAGE), { userFacing: true })
      throw e
    }
  }, { simulates: true })
}

/**
 * Claim the fees and add them back to the position, swapping to its token ratio: NftFarmStrategy.compound
 * @param {Object} params - { chainId, poolData, nftId, provider (EIP-1193), slippageBps, addSlippagePct, account, onNotice }
 * @returns {Promise<Object>} ContractCallData
 */
export async function buildCompound({ slippageBps = DEFAULT_SLIPPAGE_BPS, addSlippagePct = DEFAULT_ADD_SLIPPAGE_PCT, ...params }) {
  const { account } = params
  return buildWithMerkl(params, async ctx => {
    assertGaugeOpen(ctx)
    const make = async (swapInputScaleBps, baseSwapAmount, avoidPool = false) => {
      const claims = await loadClaims(ctx)
      if (claims.length === 0) throw new Error(`NFT #${params.nftId} has no fees to compound.`)

      // The harvest fee is charged on the claims merged by token; what is left is zapped back into the position's own range.
      // A reward in a token that is not in the pool (CAKE of a MasterChef, a Merkl token) is swapped into the pool tokens first.
      const net = mergeTokens(claims).map(({ token, amount }) => ({ token, amount: amount - amount * HARVEST_FEE_BP / 10000n }))
      const inputs = ctx.tokens.map(token => net.find(c => c.token === token)?.amount ?? 0n)
      const rewards = net.filter(c => c.amount > 0n && !ctx.tokens.includes(c.token) && !isBlocked(ctx, c.token))
      const state = await poolState(ctx)
      const zap = await planZapInWithRewards(ctx, state, inputs, rewards, ctx.tickLower, ctx.tickUpper, slippageBps, addSlippagePct, swapInputScaleBps, baseSwapAmount, avoidPool)

      const compoundParams = { harvest: simpleHarvest(ctx, claims), zap: zapInParams(ctx, state, zap, ctx.tokenId, ctx.tickLower, ctx.tickUpper) }
      // Whether the position is compounded in place (it stays where it is) follows the farm config (never for a staked one); every pool token is swept.
      return { zap, data: callData(ctx, 'compound', [nftPosition(ctx, claims), compoundParams, ctx.staked ? false : ctx.profile.inPlaceUpdate, finalSweep(ctx, [...claimableTokens(ctx), ...claims.map(c => c.token)])]) }
    }

    // Candidates in order: the plain build, smaller balancing swaps, then routes around the position's pool. One that loses too much
    // on its swaps (balancingSwapLoss) is skipped like one whose simulation reverts.
    const skipped = new Skipped()
    const primary = await skipped.try(() => make())
    // A stale Merkl proof reverts the whole compound whatever the swaps: settle that before the swap-shrinking retries.
    if (primary) {
      const bare = await withoutStaleMerkl(ctx, account, primary.data, async () => (await make()).data)
      if (bare !== primary.data) return bare
      if (!account || primary.zap.routes.length === 0 || await succeeds(ctx, account, primary.data)) return primary.data
    }

    // As exits and rebalances: the add's minimums can miss when the price moves under the swaps. Retry with smaller balancing swaps.
    const baseSwapAmount = primary ? primary.zap.ownRoutes[0]?.amountIn : skipped.route?.amountIn
    for (const scale of SWAP_INPUT_RETRY_SCALES_BPS) {
      console.log(`Compound ${primary ? 'simulation failed' : 'swap loses too much'}; retrying with swap inputs at ${scale / 100}%`)
      const candidate = await skipped.try(() => make(scale, baseSwapAmount))
      if (candidate && (!account || await succeeds(ctx, account, candidate.data))) return candidate.data
    }
    // The swaps run after the claim: a route through this position's own pool moves the price the add is made at.
    for (const scale of [undefined, ...SWAP_INPUT_RETRY_SCALES_BPS]) {
      console.log(`Compound simulation failed; retrying without the position's pool${scale ? ` at ${scale / 100}%` : ''}`)
      const candidate = await skipped.try(() => make(scale, undefined, true))
      if (candidate && (!account || await succeeds(ctx, account, candidate.data))) return candidate.data
    }
    throw skipped.error ?? new Error('Compound simulation failed at every swap size; not sending.')
  }, { simulates: true })
}

/**
 * Remove all liquidity, claim the fees and mint a new position around the current price: NftFarmStrategy.rebalance,
 * or .move when the new range has another width or the position's automation must follow it.
 *
 * The range is the pool tick (rounded down to the tick spacing) minus/plus the min/max percent margins, as the
 * quote API computes it (newNftPositionInfo): the upper tick sits one spacing above the current one.
 * @param {Object} params - { chainId, poolData, nftId, provider (EIP-1193), minPricePercentage, maxPricePercentage, slippageBps, addSlippagePct, account (wallet address, to simulate and shrink the swaps), onNotice }
 * @returns {Promise<Object>} ContractCallData
 */
export async function buildRebalance({ minPricePercentage, maxPricePercentage, slippageBps = DEFAULT_SLIPPAGE_BPS, addSlippagePct = DEFAULT_ADD_SLIPPAGE_PCT, ...params }) {
  const { account } = params
  return buildWithMerkl(params, async ctx => {
    assertGaugeOpen(ctx)
    if (ctx.liquidity === 0n) throw new Error(`NFT #${params.nftId} has no liquidity to rebalance.`)

    const state = await poolState(ctx)
    const target = targetRange(state, minPricePercentage, maxPricePercentage)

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

    // Claims are sent to the wallet as-is (outstandingRewards 'harvest'); the liquidity is zapped in.
    const plan = async () => {
      const claims = await loadClaims(ctx)
      const claimTokens = transferable(ctx, mergeTokens(claims).map(c => c.token))
      return {
        claims,
        harvestParams: { harvest: simpleHarvest(ctx, claims), swaps: [], outputTokens: claimTokens, sweepTokens: harvestSweepTokens(ctx, claimTokens, claims) },
        sweep: finalSweep(ctx, [...claimableTokens(ctx), ...claims.map(c => c.token)]),
      }
    }

    const make = async ({ claims, harvestParams, sweep }, swapInputScaleBps, baseSwapAmount, avoidPool = false) => {
      const common = { pool: ctx.pool, position: nftPosition(ctx, claims), harvest: harvestParams, withdraw }
      const zap = await planZapIn(ctx, state, withdrawOut, target.tickLower, target.tickUpper, slippageBps, addSlippagePct, swapInputScaleBps, baseSwapAmount, avoidPool)
      const increase = { tokensIn: [], amountsIn: [], zap: zapInParams(ctx, state, zap, 0n, target.tickLower, target.tickUpper), extraData: '0x' }
      const data = !settings.useMove
        ? callData(ctx, 'rebalance', [{ ...common, increase }, sweep])
        : callData(ctx, 'move', [{ ...common, deposit: { farm: common.position.farm, nft: ctx.nftManager, increase } }, settings.nftSettings, sweep])
      return { zap, data }
    }

    const planned = await plan()
    const build = (swapInputScaleBps, baseSwapAmount, avoidPool) => make(planned, swapInputScaleBps, baseSwapAmount, avoidPool)

    // The zap-in swaps are quoted against the pool before this NFT's liquidity is removed: simulate, and shrink them if it reverts.
    // A candidate that loses too much on its swaps (balancingSwapLoss) is skipped like one whose simulation reverts.
    const skipped = new Skipped()
    const primary = await skipped.try(() => build())
    // A stale Merkl proof reverts the whole rebalance whatever the swaps: settle that before the swap-shrinking retries.
    if (primary) {
      const bare = await withoutStaleMerkl(ctx, account, primary.data, async () => (await make(await plan())).data)
      if (bare !== primary.data) return bare
      if (!account || primary.zap.routes.length === 0 || await succeeds(ctx, account, primary.data)) return primary.data
    }

    const baseSwapAmount = primary ? primary.zap.routes[0]?.amountIn : skipped.route?.amountIn
    for (const scale of SWAP_INPUT_RETRY_SCALES_BPS) {
      console.log(`Rebalance ${primary ? 'simulation failed' : 'swap loses too much'}; retrying with swap inputs at ${scale / 100}%`)
      const candidate = await skipped.try(() => build(scale, baseSwapAmount))
      if (candidate && (!account || await succeeds(ctx, account, candidate.data))) return candidate.data
    }

    // The swaps run after the withdrawal, so a route through this position's own pool breaks when the NFT was most of
    // that pool's liquidity (the quote API prices the zap-in without the liquidity being removed): route around the pool.
    for (const scale of [undefined, ...SWAP_INPUT_RETRY_SCALES_BPS]) {
      console.log(`Rebalance simulation failed; retrying without the position's pool${scale ? ` at ${scale / 100}%` : ''}`)
      const candidate = await skipped.try(() => build(scale, undefined, true))
      if (candidate && (!account || await succeeds(ctx, account, candidate.data))) return candidate.data
    }
    throw skipped.error ?? new Error('Rebalance simulation failed at every swap size; not sending.')
  }, { simulates: true })
}

// What an exit or claim to one token is expected to do, for the confirm dialog (see swap-summary.js). Kept beside the calldata, never in it:
// planNotes holds each plan's swaps and what it leaves unswapped, summaries the finished summary per calldata object.
const planNotes = new WeakMap()
const summaries = new WeakMap()
export const swapSummaryOf = data => summaries.get(data) ?? null

const ERC20_META_ABI = [
  { name: 'symbol', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'string' }] },
  { name: 'decimals', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint8' }] },
]

async function tokenMeta(ctx, token) {
  if (token === NATIVE_TOKEN) return { token, native: true, symbol: null, decimals: 18 }
  const read = functionName => ctx.client.readContract({ address: token, abi: ERC20_META_ABI, functionName })
  // No decimals, no amount: a guess would show a wrong figure (the summary is then left out)
  const [symbol, decimals] = await Promise.all([read('symbol').catch(() => null), read('decimals')])
  return { token, native: false, symbol: symbol ?? `${token.slice(0, 8)}...`, decimals: Number(decimals) }
}

// The summary of the finished calldata: what arrives (after the strategy's fee on the claimed fees), the swap loss and what stays unswapped.
// A summary is a convenience for the dialog: if it can't be made the build still stands (null; the dialog then says it knows nothing).
async function noteSummary(ctx, data, out, harvestParams, withdraw) {
  try {
    const harvestNotes = planNotes.get(harvestParams)
    const withdrawNotes = withdraw && planNotes.get(withdraw)
    const wrappedOut = wrapped(ctx, out)
    const sum = list => list.reduce((total, amount) => total + amount, 0n)
    const routes = [...harvestNotes.routes, ...(withdrawNotes?.routes ?? [])]

    const claimedOut = sum(harvestNotes.routes.map(r => r.amountOut)) + sum(harvestNotes.kept.filter(c => sameToken(ctx, c.token, wrappedOut)).map(c => c.amount))
    // A withdrawal that swaps pays its fee on everything it leaves (the swapped token and the unswapped remainders).
    const withdrawFee = amount => withdrawNotes?.routes.length > 0 ? amount - amount * WITHDRAW_SWAP_FEE_BP / 10000n : amount
    const expected = claimedOut - claimedOut * HARVEST_FEE_BP / 10000n + (withdrawNotes ? withdrawFee(withdrawNotes.direct + sum(withdrawNotes.routes.map(r => r.amountOut))) : 0n)

    // The claimed fees pay the strategy's fee whether they are swapped or kept.
    const afterFee = harvestNotes.kept.map(c => ({ token: c.token, amount: c.amount - c.amount * HARVEST_FEE_BP / 10000n }))
    const unswapped = mergeTokens([...afterFee, ...(withdrawNotes?.kept ?? []).map(c => ({ token: c.token, amount: withdrawFee(c.amount) }))].filter(c => !sameToken(ctx, c.token, wrappedOut) && c.amount > 0n))

    // The loss of each swap, judged as the balancing swaps are: pool price for two pool tokens, else the aggregator's USD values.
    const state = routes.length > 0 ? await poolPrice(ctx) : null
    let unknown = false
    let worstPct = 0
    let judged = 0
    let lossUsd = 0
    let usdKnown = true
    let weighted = 0
    let weight = 0
    for (const route of routes) {
      const inUsd = typeof route.amountInUsd === 'number' && Number.isFinite(route.amountInUsd) ? route.amountInUsd : null
      if (inUsd !== null && inUsd < MAX_SKIPPED_ZAP_SWAP_USD) continue
      const pct = balancingSwapLoss(ctx, state, route)
      if (pct === null) { unknown = true; continue }
      judged++
      worstPct = Math.max(worstPct, pct)
      const usd = typeof route.amountOutUsd === 'number' && inUsd !== null && !(ctx.tokens.includes(route.tokenIn) && ctx.tokens.includes(route.tokenOut)) ? inUsd - route.amountOutUsd
        : inUsd !== null ? pct / 100 * inUsd : null
      if (usd === null || inUsd === null) { usdKnown = false } else { lossUsd += usd; weighted += pct * inUsd; weight += inUsd }
    }
    const lossPct = unknown ? null : usdKnown && weight > 0 ? weighted / weight : routes.length === 0 ? 0 : worstPct

    // What the out token is worth, from the swaps' own prices.
    const priced = routes.filter(r => typeof r.amountOutUsd === 'number' && Number.isFinite(r.amountOutUsd) && r.amountOut > 0n)
    const outUnit = sum(priced.map(r => r.amountOut))
    const expectedUsd = outUnit > 0n ? Number(expected) / Number(outUnit) * priced.reduce((total, r) => total + r.amountOutUsd, 0) : null

    const metas = await Promise.all([out, ...unswapped.map(u => u.token)].map(token => tokenMeta(ctx, token)))
    summaries.set(data, {
      out: metas[0],
      expected,
      expectedUsd,
      swaps: routes.length,
      lossPct,
      lossUsd: unknown || !usdKnown ? null : lossUsd,
      worstPct,
      judged,
      fees: { harvestBp: Number(HARVEST_FEE_BP), withdrawBp: withdrawNotes?.routes.length > 0 ? Number(WITHDRAW_SWAP_FEE_BP) : 0 },
      unswapped: unswapped.map((u, i) => ({ ...u, ...metas[i + 1] })),
    })
  } catch (e) {
    console.warn('Could not summarize the swaps:', e)
  }
}

// NftHarvest for a claim to `out`: claims in `out`, non-transferrable or worth < $0.10 are kept
// as-is, the rest are swapped, one swap per claim entry (a Merkl reward in the token of a fee is swapped on its own).
// Ported from the quote API's planHarvest / buildHarvestRoute.
export async function planHarvest(ctx, claims, out, slippageBps, { keepOnError = false } = {}) {
  const wrappedOut = wrapped(ctx, out)
  const sickle = await holder(ctx)
  const blocked = (ctx.chain.nonTransferrableTokens || []).map(t => t.toLowerCase())

  const planned = await Promise.all(claims.map(async claim => {
    if (sameToken(ctx, claim.token, wrappedOut) || blocked.includes(claim.token)) return { keep: claim }
    const request = { chainId: ctx.chainId, tokenIn: claim.token, tokenOut: wrappedOut, amountIn: claim.amount, sender: sickle, slippageBps }
    try {
      const route = await quoteSwap(request)
      // Priced $0 counts as dust too; only an unpriced route (null) is swapped regardless.
      const tiny = typeof route.amountInUsd === 'number' && Number.isFinite(route.amountInUsd) && route.amountInUsd < MIN_HARVEST_SWAP_VALUE_USD
      return tiny ? { keep: claim } : { route }
    } catch (error) {
      // A service failure says nothing about the swap: the claim is not kept unswapped, the action is not built.
      if (isTransientSwapError(error)) throw error
      // One rule for dust: a claim the aggregator can't route and that is worth less than the minimum is kept, as the quote API does;
      // a zero output is kept whatever it is worth.
      if (error?.code === 'NO_ROUTE') {
        const usd = await dustValueUsd(request)
        if (usd !== null && usd < MIN_HARVEST_SWAP_VALUE_USD) return { keep: claim }
      }
      if (error?.code === 'ZERO_OUTPUT') return { keep: claim }
      // Exits must not fail on a claim the aggregator says can't be swapped: it is swept as-is. Any other failure is the build's.
      if (!keepOnError || !isUnswappable(error)) throw error
      console.warn(`Keeping unswapped harvest token ${claim.token} after quote failure:`, error?.message || error)
      return { keep: claim }
    }
  }))
  const routes = planned.filter(p => p.route).map(p => p.route)

  const outTokens = mergeTokens([...planned.filter(p => p.keep).map(p => p.keep), ...routes.map(r => ({ token: r.tokenOut, amount: r.amountOut }))])
    .filter(t => t.amount !== 0n)
    .map(t => t.token)
  const unwrap = out === NATIVE_TOKEN && outTokens.includes(wrappedOut)
  const outputTokens = outTokens.map(t => unwrap && t === wrappedOut ? NATIVE_TOKEN : t)

  const params = {
    harvest: simpleHarvest(ctx, claims),
    swaps: routes.map(swapParams),
    // The quote API lists the native token first here (but not in sweepTokens).
    outputTokens: transferable(ctx, unwrap ? [NATIVE_TOKEN, ...outputTokens] : outputTokens),
    sweepTokens: harvestSweepTokens(ctx, outputTokens, claims),
  }
  planNotes.set(params, { routes, kept: planned.filter(p => p.keep).map(p => p.keep) })
  return params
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

  const plan = {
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
  planNotes.set(plan, { routes, direct, kept: ctx.tokens.map((token, i) => ({ token, amount: sameToken(ctx, token, out) ? 0n : base[i] - amounts[i] })) })
  return plan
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

// How much a balancing swap loses against the fair price, in percent beyond the fees: against the pool price when both tokens are the
// pool's (no USD feed needed, the pool's fee is not a loss), else against the aggregator's USD values. null: it can't be judged
// (a dust swap, or no USD values), which passes.
export function balancingSwapLoss(ctx, state, route) {
  if (typeof route.amountInUsd === 'number' && route.amountInUsd < MAX_SKIPPED_ZAP_SWAP_USD) return null
  const [token0, token1] = ctx.tokens
  const poolPair = [token0, token1].includes(route.tokenIn) && [token0, token1].includes(route.tokenOut) && route.tokenIn !== route.tokenOut
  let lossPct
  if (poolPair) {
    const sc = state.sqrtPriceX96
    const fair = route.tokenIn === token0 ? route.amountIn * sc * sc / Q192 : route.amountIn * Q192 / (sc * sc)
    if (fair <= 0n) return null
    // The pool's fee, in percent (fee 3000 is 0.3%), is what a normal swap pays.
    lossPct = Number((fair - route.amountOut) * 1000000n / fair) / 10000 - Number(state.fee ?? 0) / 10000
  } else {
    const { amountInUsd, amountOutUsd } = route
    if (!(typeof amountInUsd === 'number' && amountInUsd > 0 && typeof amountOutUsd === 'number' && Number.isFinite(amountOutUsd))) return null
    lossPct = (amountInUsd - amountOutUsd) / amountInUsd * 100
  }
  return lossPct
}

// Refuses (an error the page shows, which must not fall back to the SDK) a balancing swap that loses more than the limit.
// The build's candidate loops catch it by its code, skip that candidate and try the next.
function assertFairSwap(ctx, state, route) {
  const lossPct = balancingSwapLoss(ctx, state, route)
  if (lossPct === null || lossPct <= MAX_BALANCING_SWAP_LOSS_PCT) return
  const usd = typeof route.amountInUsd === 'number' && typeof route.amountOutUsd === 'number' ? ` ($${route.amountInUsd.toFixed(2)} in, $${route.amountOutUsd.toFixed(2)} out)` : ''
  throw Object.assign(
    new Error(`The swap this needs would lose about ${lossPct.toFixed(1)}% against the fair price${usd}. Try a different range, or exit the position instead.`),
    { code: 'SWAP_LOSS', userFacing: true, lossPct, route },
  )
}

// Swap part of the two pool-token inputs so they match the token ratio of [tickLower, tickUpper] at the pool
// price, and size the add's minimums. The quote API gets this from vfat's own router (/v4/zap-in), which we
// can't use, so the ratio is solved here (pool-liquidity-math: univ3UnitAmountsRatio / splitAmountByRatio) and the
// swap is re-sized from the aggregator's real rate. The minimums follow RouterZapInRouteFinalizer.
export async function planZapIn(ctx, state, inputs, tickLower, tickUpper, slippageBps, addSlippagePct, swapInputScaleBps, baseSwapAmount, avoidPool = false, rewardRoutes = []) {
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

  for (const r of routes) assertFairSwap(ctx, state, r)

  // The inventory each leg is minted from: what is kept, plus the swap's guaranteed minimum output.
  // (`inputs` already hold what the reward swaps return; only their guaranteed minimum is spent on the add.)
  const basis = [...inputs]
  for (const r of rewardRoutes) basis[ctx.tokens.indexOf(r.tokenOut)] += r.minAmountOut - r.amountOut
  for (const r of routes) {
    basis[sellIndex] -= r.amountIn
    basis[1 - sellIndex] += r.minAmountOut
  }
  if (basis[0] <= 0n && basis[1] <= 0n) throw new Error('Nothing to add to the position after swapping')
  if ((basis[0] <= 0n) !== (basis[1] <= 0n)) {
    const wanted = sc <= sa ? 0 : sc >= sb ? 1 : undefined
    if (wanted === undefined || basis[wanted] <= 0n) throw new Error('The swap would leave one token that the target range cannot take')
  }
  return { routes: [...rewardRoutes, ...routes], ownRoutes: routes, minAmounts: minAddAmounts(basis, sc, slippageBps, addSlippagePct) }
}

// The zap-in for pool-token inputs plus rewards in other tokens (`rewards`: [{ token, amount }], net of the harvest fee). Each reward is
// swapped into the pool tokens in the proportion the range needs (the quote API's router splits one reward over both tokens), then
// planZapIn balances whatever pool-token surplus is left.
export async function planZapInWithRewards(ctx, state, inputs, rewards, tickLower, tickUpper, slippageBps, addSlippagePct, swapInputScaleBps, baseSwapAmount, avoidPool = false) {
  if (rewards.length === 0) return planZapIn(ctx, state, inputs, tickLower, tickUpper, slippageBps, addSlippagePct, swapInputScaleBps, baseSwapAmount, avoidPool)
  const { routes, inventory } = await planRewardSwaps(ctx, state, inputs, rewards, tickLower, tickUpper, slippageBps, avoidPool)
  return planZapIn(ctx, state, inventory, tickLower, tickUpper, slippageBps, addSlippagePct, swapInputScaleBps, baseSwapAmount, avoidPool, routes)
}

// Swap each reward into the two pool tokens so that the inventory has the token ratio of [tickLower, tickUpper] at the pool price.
// A reward x is split in s0 -> token0 and x - s0 -> token1 so that, with the pool tokens held, the inventory has the ratio R = rn/rd of
// token1 per token0 (see sizeSplit); a price out of range takes the whole reward in the one token the range needs. The rates come from
// the aggregator, re-quoted at the sizes it is to swap until the split stops moving. Any imbalance left is fixed afterwards (planZapIn).
async function planRewardSwaps(ctx, state, inputs, rewards, tickLower, tickUpper, slippageBps, avoidPool) {
  const sender = await holder(ctx)
  const sa = getSqrtRatioAtTick(tickLower)
  const sb = getSqrtRatioAtTick(tickUpper)
  const sc = state.sqrtPriceX96
  const rn = (sc - sa) * sc * sb
  const rd = (sb - sc) * Q192
  const quoteFn = ctx.quoteSwap || quoteSwap
  const excludedPools = avoidPool ? [ctx.pool] : []
  const inventory = [...inputs]
  const routes = []

  for (const { token, amount: x } of rewards) {
    const quote = (i, amountIn) => quoteFn({ chainId: ctx.chainId, tokenIn: token, tokenOut: ctx.tokens[i], amountIn, sender, slippageBps, excludedPools })
    const used = []
    if (sc <= sa || sc >= sb) {
      const i = sc <= sa ? 0 : 1
      try {
        used.push({ i, route: await quote(i, x) })
      } catch (e) {
        if (!isDustFailure(e)) throw e
        console.warn(`Not adding reward ${token} to the position: too small to swap`)
        continue
      }
    } else {
      // The rates at the full amount first; a leg the aggregator can't price (no route, dust) is left out.
      const full = await Promise.allSettled([quote(0, x), quote(1, x)])
      const live = full.map((r, i) => r.status === 'fulfilled' ? { i, route: r.value } : null).filter(Boolean)
      if (live.length === 0) {
        // Too small for any route: the reward stays what it was claimed as, swept to the wallet with the rest (not added).
        if (full.every(r => isDustFailure(r.reason))) {
          console.warn(`Not adding reward ${token} to the position: too small to swap`)
          continue
        }
        throw full.find(r => !isDustFailure(r.reason)).reason
      }
      const lost = full.find(r => r.status === 'rejected')
      if (lost && !isDustFailure(lost.reason)) throw lost.reason
      let legs = live
      if (live.length === 2) {
        let split = sizeSplit(inventory, x, live[0].route, live[1].route, rn, rd)
        for (let attempt = 0; attempt < MAX_ZAP_QUOTES && split > 0n && split < x; attempt++) {
          const settled = await Promise.allSettled([quote(0, split), quote(1, x - split)])
          const failed = settled.find(r => r.status === 'rejected')
          if (failed) {
            // A leg the aggregator can't price at its size (dust): the whole reward goes the other way. Any other failure is the build's.
            const ok = settled.findIndex(r => r.status === 'fulfilled')
            if (ok < 0 || !isDustFailure(failed.reason)) throw failed.reason
            legs = [live[ok]]
            break
          }
          legs = settled.map((r, i) => ({ i, route: r.value }))
          const next = sizeSplit(inventory, x, legs[0].route, legs[1].route, rn, rd)
          const diff = next > split ? next - split : split - next
          if (diff * 10000n <= x * ZAP_SWAP_TOLERANCE_BP) break
          split = next
        }
        if (split <= 0n) legs = [live[1]]
        else if (split >= x) legs = [live[0]]
      }
      used.push(...legs)
    }
    for (const { i, route } of used) {
      assertFairSwap(ctx, state, route)
      routes.push(route)
      inventory[i] += route.amountOut
    }
  }
  return { routes, inventory }
}

// A quote the aggregator refuses for being too small to price (no route, a zero output, an absurd price impact on dust), not a failed request.
const isDustFailure = e => !!e && (e.code === 'ZERO_OUTPUT' || e.code === 'NO_ROUTE' || (e.priceImpactTooHigh && e.amountInUsd < MAX_SKIPPED_ZAP_SWAP_USD))

// The part of reward `x` to swap into token0, for the quoted rates o0/i0 (token0 per reward) and o1/i1, given the pool tokens held (a0, a1):
// the inventory is in the range's ratio R = rn/rd of token1 per token0 when a1 + (x - s0) o1/i1 = R (a0 + s0 o0/i0), so
// s0 = i0 (a1 rd i1 + x o1 rd - rn a0 i1) / (rn o0 i1 + rd o1 i0), within [0, x]. A token the pool tokens already over-supply gets none of it.
function sizeSplit(held, x, route0, route1, rn, rd) {
  const [a0, a1] = held
  const { amountIn: i0, amountOut: o0 } = route0
  const { amountIn: i1, amountOut: o1 } = route1
  const split = i0 * (a1 * rd * i1 + x * o1 * rd - rn * a0 * i1) / (rn * o0 * i1 + rd * o1 * i0)
  return split < 0n ? 0n : split > x ? x : split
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
  const byTickSpacing = ctx.profile.quoterKey === 'tickSpacing'
  const priced = async volume => {
    if (volume <= 0n) return { out: 0n, sqrtAfter: sc }
    try {
      const { result } = await ctx.client.simulateContract({
        address: quoter,
        abi: byTickSpacing ? TICK_SPACING_QUOTER_ABI : QUOTER_ABI,
        functionName: 'quoteExactInputSingle',
        args: [{ tokenIn, tokenOut: ctx.tokens[1 - sellIndex], amountIn: volume, ...(byTickSpacing ? { tickSpacing: state.tickSpacing } : { fee: state.fee }), sqrtPriceLimitX96: 0n }],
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

// The candidates of a build that were skipped for losing too much on their balancing swaps (assertFairSwap): the least bad one's error
// is what the build throws when no candidate is left.
class Skipped {
  async try(build) {
    try {
      return await build()
    } catch (e) {
      if (e.code !== 'SWAP_LOSS') throw e
      console.warn('Skipping a candidate:', e.message)
      if (!this.error || e.lossPct < this.error.lossPct) this.error = e
      this.route = this.route ?? e.route
      return null
    }
  }
}

export const GAUGE_CHECK_FAILED_MESSAGE = 'Could not check this pool\'s gauge right now (network problem), please try again'
export const SIMULATION_FAILED_MESSAGE = 'Could not simulate this action right now (network problem), please try again'

// Whether a failed eth_call is the contract reverting, as opposed to the node or the network failing (timeout, rate limit, 5xx, internal error).
// What the providers give: a revert with data (code 3) is a ContractFunctionRevertedError carrying the revert data; a plain "execution reverted"
// (-32000) is an ExecutionRevertedError; an internal error (-32603) also becomes a ContractFunctionRevertedError, but has no data and a
// different reason. Anything not clearly a revert is not one.
export function isContractRevert(error) {
  const found = error?.walk ? error.walk(e => e?.name === 'ExecutionRevertedError' || e?.name === 'ContractFunctionRevertedError') : null
  if (!found) return false
  if (found.name === 'ExecutionRevertedError') return true
  return (typeof found.raw === 'string' && found.raw.length > 2) || !!found.data || /^execution reverted/i.test(found.reason ?? '')
}

// succeeds() for the checks that must tell a revert from a failure to ask: true when it reverted, false when it passed; anything else stops the build.
async function revertsOrStop(ctx, account, data) {
  try {
    await ctx.client.call({ account, to: data.address, data: encodeFunctionData(data), value: data.value })
    return false
  } catch (e) {
    if (isContractRevert(e)) {
      console.warn('Simulation reverted:', e.shortMessage || e.message)
      return true
    }
    console.warn('Could not simulate:', e)
    throw Object.assign(new Error(SIMULATION_FAILED_MESSAGE), { userFacing: true })
  }
}

// A simulation that failed for another reason than a revert is remembered on the build (ctx.simulationFault), whatever the caller does with
// the false: the checks that follow can then tell "the pool refuses" from "could not ask". The result is unchanged.
async function succeeds(ctx, account, data) {
  try {
    await ctx.client.call({ account, to: data.address, data: encodeFunctionData(data), value: data.value })
    return true
  } catch (e) {
    if (!isContractRevert(e)) ctx.simulationFault = e
    console.warn('Simulation reverted:', e.shortMessage || e.message)
    return false
  }
}

async function loadPosition(chainId, poolData, nftId, provider, account) {
  const chain = getSickleChain(chainId)
  const resolved = chain && positionKind(chainId, poolData)
  if (!resolved) throw new Error('Local Sickle builder does not support this pool')
  const { profile, kind } = resolved
  const nftManager = poolData.nftManagerAddress.toLowerCase()
  const family = FAMILIES[profile.family]
  const { layout } = family
  const tokenId = BigInt(nftId)

  const client = createPublicClient({ transport: custom(provider) })
  const words = await client.readContract({ address: nftManager, abi: positionsAbi(layout.words), functionName: 'positions', args: [tokenId] })
  const address = word => `0x${(word & ((1n << 160n) - 1n)).toString(16).padStart(40, '0')}`
  const int24 = word => Number(BigInt.asIntN(24, word))

  const ctx = {
    chainId: Number(chainId), chain, client, nftManager, tokenId, profile, family,
    // The pool's fee (Uniswap V3) or tick spacing (Slipstream) the position is keyed by.
    key: layout.key === undefined ? undefined : family.keyType === 'fee' ? Number(words[layout.key]) : int24(words[layout.key]),
    deployer: layout.deployer === undefined ? undefined : address(words[layout.deployer]),
    liquidity: words[layout.liquidity], tickLower: int24(words[layout.tickLower]), tickUpper: int24(words[layout.tickUpper]),
    pool: poolData.poolAddress.toLowerCase(),
    tokensOwed: [words[layout.owed0], words[layout.owed1]],
    tokens: [address(words[layout.token0]), address(words[layout.token1])],
    // The farm a claim is made on (NftPosition.farm), before any off-chain claim moves it: a held NFT's farm is its manager.
    farm: { stakingContract: nftManager, poolIndex: 0n },
    // Staked in a gauge / MasterChef (or Shadow's gauge farm): the farm stays there and no Merkl claim is added (only held NFTs take one).
    staked: kind !== 'held',
    // The strategy's own reward tokens, in the order the farm lists them, and what is pending of them ([{ token, amount }], as claimed).
    // None for a held NFT; a gauge or MasterChef fills them in. `lpFees` (whether the claim collects the LP fees) and `claimData` (the farm's
    // claim extraData) override the profile's for the same reason.
    rewardTokens: [],
    rewards: [],
    // The Merkl claims this action makes ([{ token, amount (pending), total (cumulative), proofs }]), see loadMerkl.
    merkl: [],
  }
  if (kind === 'masterChef') await loadMasterChef(ctx, poolData, account)
  else if (kind === 'gauge') await loadSlipstreamGauge(ctx, poolData, account)
  else if (kind === 'shadow') await loadShadow(ctx, poolData, account)
  return ctx
}

// A position staked in a PancakeSwap V3 MasterChefV3: the page's word is not taken for it. The chain must say the NFT sits in the
// known MasterChef of this manager, that a Sickle staked it there (and, when the wallet is known, that it is the wallet's own) and
// under the pool index the page gave, in the pool the page gave. Then the farm, the reward and its pending amount follow the chain.
async function loadMasterChef(ctx, poolData, account) {
  const { masterChef, rewardToken, poolFactory } = ctx.profile.staked
  const { client, tokenId, nftManager, chain } = ctx
  const refuse = refuser(ctx)
  if (!chain.connectorLens || !chain.connectorRegistry || !chain.factory) refuse(`no staked-position lens known on chain ${ctx.chainId}`)

  const [owner, info, chefNft] = await Promise.all([
    client.readContract({ address: nftManager, abi: NFT_MANAGER_ABI, functionName: 'ownerOf', args: [tokenId] }),
    client.readContract({ address: masterChef, abi: MASTERCHEF_ABI, functionName: 'userPositionInfos', args: [tokenId] }),
    client.readContract({ address: masterChef, abi: MASTERCHEF_ABI, functionName: 'nonfungiblePositionManager' }),
  ])
  const [, , , , , , sickle, pid] = info
  if (chefNft.toLowerCase() !== nftManager) refuse(`${masterChef} is not the MasterChef of this NFT manager`)
  if (owner.toLowerCase() !== masterChef) refuse('it is not staked in the MasterChef')
  if (pid !== BigInt(poolData.pid)) refuse(`it is staked under pool ${pid}, not ${poolData.pid}`)
  const [admin, accountSickle] = await Promise.all([
    client.readContract({ address: chain.factory, abi: SICKLE_FACTORY_ABI, functionName: 'admins', args: [sickle] }),
    account ? client.readContract({ address: chain.factory, abi: SICKLE_FACTORY_ABI, functionName: 'sickles', args: [account] }) : null,
  ])
  if (admin === zeroAddress) refuse(`${sickle} that staked it is not a Sickle`)
  if (accountSickle && accountSickle.toLowerCase() !== sickle.toLowerCase()) refuse('it was staked by a Sickle that is not your wallet\'s')

  // Pending rewards and the pool, from vfat's lens (the quote API's source: it counts a little more than MasterChef.pendingCake).
  const [position, poolKey] = await client.readContract({
    address: chain.connectorLens,
    abi: CONNECTOR_LENS_ABI,
    functionName: 'getPositionInfo',
    args: [chain.connectorRegistry, poolFactory, sickle, { farm: { stakingContract: masterChef, poolIndex: pid }, nft: nftManager, tokenId }, [rewardToken]],
  })
  if (!position.isStaked) refuse('it is not staked in the MasterChef')
  if (poolKey.poolAddress.toLowerCase() !== ctx.pool) refuse(`its pool is ${poolKey.poolAddress}, not ${poolData.poolAddress}`)

  ctx.holder = sickle
  // Staked NFTs are in the MasterChef's custody: it is the one that collects their fees.
  ctx.custodian = masterChef
  ctx.lensFees = [position.fees0, position.fees1]
  ctx.farm = { stakingContract: masterChef, poolIndex: pid }
  ctx.rewardTokens = [rewardToken]
  ctx.rewards = [{ token: rewardToken, amount: position.tokenRewards[0] ?? 0n }].filter(r => r.amount > 0n)
}

// Claims on a position whose closed gauge refuses to pay: nothing to claim.
function assertGaugePays(ctx) {
  if (ctx.gaugeRefuses) throw Object.assign(new Error(CLOSED_GAUGE_CLAIM_MESSAGE), { userFacing: true })
}

// Withdraw and Exit of such a position skip the gauge: say, before anything is sent, which rewards it leaves behind (what earned() reads).
async function noticeGaugeLeftBehind(ctx) {
  if (!ctx.gaugeRefuses || ctx.gaugeNoticed) return
  ctx.gaugeNoticed = true
  let amounts = ''
  try {
    const metas = await Promise.all(ctx.gaugeRefuses.earned.map(r => tokenMeta(ctx, r.token)))
    amounts = ctx.gaugeRefuses.earned.map((r, i) => `${Number(r.amount) / 10 ** metas[i].decimals} ${metas[i].symbol}`).join(', ')
  } catch (e) {
    console.warn('Could not read the gauge rewards left behind:', e)
  }
  notice(ctx, `This pool's gauge is closed and refuses to pay this position's rewards, so this action skips it${amounts ? `: ${amounts} of unpaid gauge rewards are left behind` : ': its unpaid gauge rewards are left behind'}.`)
}

// The message for compound and rebalance on a closed gauge. `userFacing`: the wrappers show it instead of falling back to the SDK.
export const CLOSED_GAUGE_CLAIM_MESSAGE = 'This pool\'s gauge is closed and refuses to pay this position\'s rewards, so there is nothing to claim here: withdraw or exit the position instead'
export const CLOSED_GAUGE_COMPOUND_MESSAGE = 'This pool\'s gauge is closed and refuses to pay this position\'s rewards: compound and rebalance are not available here, withdraw or exit the position instead'
export const EXIT_BLOCKED_MESSAGE = 'This pool refuses to take liquidity out of this position, so it cannot be exited here: use Withdraw NFT to move the NFT to your wallet'
export const CLOSED_GAUGE_MESSAGE = 'This gauge is closed: withdraw or exit the position instead'
function assertGaugeOpen(ctx) {
  if (ctx.gaugeRefuses) throw Object.assign(new Error(CLOSED_GAUGE_COMPOUND_MESSAGE), { userFacing: true })
  if (ctx.gaugeClosed) throw Object.assign(new Error(CLOSED_GAUGE_MESSAGE), { userFacing: true })
}

const refuser = ctx => why => { throw new Error(`Cannot build for NFT #${ctx.tokenId}: ${why}`) }

// A position staked in a Slipstream gauge (Aerodrome, Velodrome). Nothing the page says is taken at its word: its gauge must be one of the
// profile's Voter, for the pool the position is in (derived from the manager's own factory, not from the page), of this manager and
// paying the expected reward; the NFT must sit in it, staked by the Sickle of the wallet. Killed gauges pass (they pay out and give the NFT back).
async function loadSlipstreamGauge(ctx, poolData, account) {
  const { voter, rewardToken } = ctx.profile.staked.gauge
  const { client, tokenId, nftManager, chain } = ctx
  const refuse = refuser(ctx)
  const gauge = poolData.stakingAddress.toLowerCase()
  if (!chain.factory) refuse(`no SickleFactory known on chain ${ctx.chainId}`)
  // A gauge has no getter for who staked an NFT, only stakedContains(depositor, id): the depositor has to be the wallet's Sickle.
  if (!account) refuse('the wallet address is needed to find its Sickle')

  const read = (address, abi, functionName, args = []) => client.readContract({ address, abi, functionName, args })
  const [sickle, owner, isGauge, gaugePool, gaugeNft, gaugeReward, factory, alive] = await Promise.all([
    read(chain.factory, SICKLE_FACTORY_ABI, 'sickles', [account]),
    read(nftManager, NFT_MANAGER_ABI, 'ownerOf', [tokenId]),
    read(voter, VOTER_ABI, 'isGauge', [gauge]),
    read(voter, VOTER_ABI, 'poolForGauge', [gauge]),
    read(gauge, SLIPSTREAM_GAUGE_ABI, 'nft'),
    read(gauge, SLIPSTREAM_GAUGE_ABI, 'rewardToken'),
    read(nftManager, POOL_ABI, 'factory'),
    read(voter, VOTER_ABI, 'isAlive', [gauge]),
  ])
  if (sickle === zeroAddress) refuse('your wallet has no Sickle')
  if (!isGauge) refuse(`${gauge} is not a gauge of the protocol's Voter`)
  if (gaugePool.toLowerCase() !== ctx.pool) refuse(`${gauge} is the gauge of ${gaugePool}, not of ${poolData.poolAddress}`)
  if (gaugeNft.toLowerCase() !== nftManager) refuse(`${gauge} is not a gauge of this NFT manager`)
  if (gaugeReward.toLowerCase() !== rewardToken) refuse(`${gauge} pays ${gaugeReward}, not the expected reward`)
  const pool = await read(factory, CL_FACTORY_ABI, 'getPool', [ctx.tokens[0], ctx.tokens[1], ctx.key])
  if (pool.toLowerCase() !== ctx.pool) refuse(`the position is in pool ${pool}, not ${poolData.poolAddress}`)
  if (owner.toLowerCase() !== gauge) refuse('it is not staked in the gauge')
  const [contains, earned] = await Promise.all([
    read(gauge, SLIPSTREAM_GAUGE_ABI, 'stakedContains', [sickle, tokenId]),
    read(gauge, SLIPSTREAM_GAUGE_ABI, 'earned', [sickle, tokenId]),
  ])
  if (!contains) refuse('it was not staked by your wallet\'s Sickle')

  ctx.holder = sickle
  // A closed (killed) gauge pays out and gives the NFT back, but takes no deposit: compound and rebalance revert (GK).
  ctx.gaugeClosed = !alive
  // The gauge keeps the LP fees (lpFeesShare 0): nothing to collect.
  ctx.lpFees = false
  ctx.farm = { stakingContract: gauge, poolIndex: 0n }
  ctx.rewardTokens = [rewardToken]
  ctx.rewards = [{ token: rewardToken, amount: earned }].filter(r => r.amount > 0n)
}

// Shadow (Ramses V3): the NFT stays with the Sickle, and the pool's gauge pays rewards to whoever holds it, so a claim has to name the gauge as
// the farm (a held build, with the manager as the farm, would leave them unclaimed). The gauge is looked up from the pool in Shadow's Voter,
// whatever staking address the page gave (the pool, or the gauge); a pool without a gauge is a plain held position.
async function loadShadow(ctx, poolData, account) {
  const { voter, poolFactory, rewardToken } = ctx.profile.staked.shadow
  const { client, tokenId, nftManager, chain } = ctx
  const refuse = refuser(ctx)
  const staking = poolData.stakingAddress.toLowerCase()
  const read = (address, abi, functionName, args = []) => client.readContract({ address, abi, functionName, args })

  const [pool, gaugeOfPool, holderAddress] = await Promise.all([
    read(poolFactory, CL_FACTORY_ABI, 'getPool', [ctx.tokens[0], ctx.tokens[1], ctx.key]),
    read(voter, VOTER_ABI, 'gaugeForPool', [ctx.pool]),
    holder(ctx),
  ])
  if (pool.toLowerCase() !== ctx.pool) refuse(`the position is in pool ${pool}, not ${poolData.poolAddress}`)
  const gauge = gaugeOfPool.toLowerCase()
  if (gauge === zeroAddress) {
    if (staking !== ctx.pool && staking !== zeroAddress) refuse(`${poolData.stakingAddress} is not a gauge of this pool`)
    ctx.staked = false
    return
  }
  if (staking !== ctx.pool && staking !== gauge) refuse(`${poolData.stakingAddress} is not the gauge of ${poolData.poolAddress}`)
  const [isGauge, gaugePool] = await Promise.all([
    read(voter, VOTER_ABI, 'isGauge', [gauge]),
    read(voter, VOTER_ABI, 'poolForGauge', [gauge]),
  ])
  if (!isGauge || gaugePool.toLowerCase() !== ctx.pool) refuse(`${gauge} is not a gauge of the protocol's Voter for this pool`)
  if (!chain.factory) refuse(`no SickleFactory known on chain ${ctx.chainId}`)
  // The gauge pays the holder: it has to be a Sickle, the wallet's own when the wallet is known.
  const [admin, accountSickle] = await Promise.all([
    read(chain.factory, SICKLE_FACTORY_ABI, 'admins', [holderAddress]),
    account ? read(chain.factory, SICKLE_FACTORY_ABI, 'sickles', [account]) : null,
  ])
  if (admin === zeroAddress) refuse(`${holderAddress} that holds it is not a Sickle`)
  if (accountSickle && accountSickle.toLowerCase() !== holderAddress.toLowerCase()) refuse('it is held by a Sickle that is not your wallet\'s')

  // The strategy's rewards (ShadowV3Connector claim list): xSHADOW, then the gauge's reward tokens in ascending address order. The quote API
  // takes them from its index; here, from the gauge's list, plus a pool token it is known to owe the NFT. What the index holds of tokens
  // the gauge no longer lists (no pending reward) is left out.
  const listed = (await read(gauge, SHADOW_GAUGE_ABI, 'getRewardTokens')).map(t => t.toLowerCase())
  const candidates = [...new Set([rewardToken, ...listed, ...ctx.tokens])]
  const pending = await Promise.all(candidates.map(token => read(gauge, SHADOW_GAUGE_ABI, 'earned', [token, tokenId])))
  const earned = new Map(candidates.map((token, i) => [token, pending[i]]))
  // Read once: the claim's behavior and the plan of what it pays must agree.
  const conversion = await shadowConversion(client, ctx.profile.staked.shadow)
  const others = candidates.filter(t => t !== rewardToken && (listed.includes(t) || earned.get(t) > 0n)).sort()
  const rewardTokens = [rewardToken, ...others]

  // xSHADOW is claimed converted (to SHADOW), in first place; the other rewards follow in the list's order.
  const rewards = []
  if (earned.get(rewardToken) > 0n) rewards.push(convertShadowRewards(ctx.profile.staked.shadow, earned.get(rewardToken), conversion))
  for (const token of others) rewards.push({ token, amount: earned.get(token) })

  // Every Shadow action through the gauge claims it first. Some closed gauges (isAlive false) revert that claim for the NFT (seen live
  // 2026-12; the quote API reverts too). The NFT stays with the Sickle, so Withdraw and Exit are built as for a held position, never touching
  // the gauge (its unpaid rewards stay behind, which the action says before anything is sent); claim, compound and rebalance are refused.
  if (!(await read(voter, VOTER_ABI, 'isAlive', [gauge]))) {
    // Only a contract revert says the gauge refuses; a timeout or rate limit says nothing, and the rewards must not be skipped on it.
    const claimable = await client.simulateContract({ address: gauge, abi: SHADOW_GAUGE_ABI, functionName: 'getReward', args: [tokenId, rewardTokens], account: holderAddress })
      .then(() => true, error => {
        if (isContractRevert(error)) return false
        console.warn('Could not check the gauge:', error)
        throw Object.assign(new Error(GAUGE_CHECK_FAILED_MESSAGE), { userFacing: true })
      })
    if (!claimable) {
      ctx.staked = false
      ctx.gaugeRefuses = { gauge, earned: rewardTokens.map(token => ({ token, amount: earned.get(token) ?? 0n })).filter(r => r.amount > 0n) }
      return
    }
  }

  ctx.farm = { stakingContract: gauge, poolIndex: 0n }
  ctx.lpFees = false
  ctx.rewardTokens = rewardTokens
  ctx.rewards = rewards.filter(r => r.amount > 0n)
  ctx.claimData = encodeAbiParameters(
    [{ type: 'tuple', components: [{ name: 'rewardTokens', type: 'address[]' }, { name: 'behavior', type: 'uint8' }] }],
    [{ rewardTokens, behavior: conversion.unlocked ? 1 : 0 }],
  )
}

/**
 * How the connector pays a claimed xSHADOW (seen in eth_simulateV1, 2026-12): with claim behavior 1 and x33 unlocked, as x33 at 1/ratio()
 * with no penalty; with behavior 0, as SHADOW at 50% (the quote API plans x33 but sends behavior 0, so its x33 swaps revert).
 * We send behavior 1 exactly when x33 is unlocked. @returns {Promise<{ unlocked: boolean, ratio?: bigint }>}
 */
export async function shadowConversion(client, { x33 }) {
  const unlocked = await client.readContract({ address: x33, abi: X33_ABI, functionName: 'isUnlocked' })
  return unlocked ? { unlocked, ratio: await client.readContract({ address: x33, abi: X33_ABI, functionName: 'ratio' }) } : { unlocked }
}

/**
 * What a pending xSHADOW amount is paid as, for a conversion read by shadowConversion. Planned amounts never exceed what is received:
 * x33 uses the quote API's arithmetic (the rate rounded down to 3 decimals), SHADOW at half rounds down.
 * @returns {{ token: string, amount: bigint }}
 */
export function convertShadowRewards({ x33, shadow }, amount, { unlocked, ratio }) {
  if (!unlocked) return { token: shadow, amount: amount / 2n }
  const thousandths = BigInt(Math.floor(Math.floor(1 / Number(formatEther(ratio)) * 1000) / 1000 * 1000))
  return { token: x33, amount: amount * thousandths / 1000n }
}

// The NFT's holder: the Sickle, which collects the fees and runs the swaps.
async function holder(ctx) {
  if (!ctx.holder) ctx.holder = ctx.client.readContract({ address: ctx.nftManager, abi: NFT_MANAGER_ABI, functionName: 'ownerOf', args: [ctx.tokenId] })
  return ctx.holder
}

// Fees a collect() from the NFT's holder (the Sickle) would return, including fees not yet
// credited to tokensOwed.
function uncollectedFees(ctx) {
  ctx.fees ??= collectedFees(ctx)
  return ctx.fees
}

async function collectedFees(ctx) {
  // A farm that takes no LP fees claims none (the quote API reports 0 and doesn't simulate the collect).
  if (!lpFees(ctx)) return [0n, 0n]
  try {
    const owner = ctx.custodian ?? await holder(ctx)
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
    return ctx.lensFees ?? ctx.tokensOwed
  }
}

// Whether the held position's claim collects the LP fees (lpFeesShare > 0 in the quote API's farm config).
function lpFees(ctx) {
  return ctx.lpFees ?? ctx.profile.lpFees !== false
}

// The claims of an action in the quote API's order (buildRewardClaims): the strategy's rewards and the LP fees, merged by
// token, then each off-chain (Merkl) claim as an entry of its own. Amounts above zero only.
async function loadClaims(ctx) {
  const fees = await uncollectedFees(ctx)
  const onchain = mergeTokens([...ctx.rewards, ...ctx.tokens.map((token, i) => ({ token, amount: fees[i] }))]).filter(c => c.amount > 0n)
  const offchain = ctx.merkl.map(m => ({ token: m.token, amount: m.amount, merkl: { total: m.total, proofs: m.proofs } }))
  return [...onchain, ...offchain].filter(c => !(ctx.chainId === 146 && c.token === SONIC_XAQUA))
}

// The pending Merkl rewards of the Sickle, as claims the action adds to its own (MerklRewards.merklRewards). A reward
// needs proofs (our proxy) and the distributor's `claimed`; when either is unavailable the action goes ahead without
// Merkl rather than fail (quietly: only rewards known to be pending are worth a notice): they stay claimable by any later action.
async function loadMerkl(ctx) {
  ctx.merkl = []
  const distributor = ctx.chain.merklDistributor
  if (!distributor || ctx.staked) return
  try {
    ctx.merkl = await pendingMerklRewards({ client: ctx.client, chainId: ctx.chainId, distributor, sickle: await holder(ctx) })
  } catch (e) {
    // Not even known to be there: nothing to tell the user (the proxy route may simply not exist yet).
    console.warn('Could not read the Merkl rewards, continuing without them:', e)
  }
}

function notice(ctx, message) {
  try {
    ctx.onNotice?.(message)
  } catch (e) {
    console.warn('Notice handler failed:', e)
  }
}

// Build an action on a loaded position, with the Merkl claim the Sickle can make in the same transaction. The action never
// fails because of Merkl: if building with the claim throws, or (with `account`) its simulation reverts while the same
// action without it does not (an outdated proof), it is built without. `simulates`: the build already runs that check.
async function buildWithMerkl({ chainId, poolData, nftId, provider, account, onNotice }, build, { simulates = false } = {}) {
  const ctx = await loadPosition(chainId, poolData, nftId, provider, account)
  ctx.onNotice = onNotice
  await loadMerkl(ctx)
  if (ctx.merkl.length === 0) return build(ctx)

  let data
  try {
    data = await build(ctx)
  } catch (e) {
    // A swap service failure is not Merkl's: building without the claim would only hide it (and drop the claim for nothing).
    if (isTransientSwapError(e) || e.userFacing) throw e
    console.warn('Building the action with the Merkl claim failed, building it without:', e)
    ctx.merkl = []
    const bare = await build(ctx)
    notice(ctx, 'The pending Merkl rewards could not be included in this action, so it goes ahead without claiming them; they stay claimable later.')
    return bare
  }
  return simulates ? data : withoutStaleMerkl(ctx, account, data, () => build(ctx))
}

// A Merkl claim whose proof went stale (Merkl published a newer root) reverts the whole transaction. When `data` reverts and the same
// action without the Merkl claim (`rebuild`, run after the claim is dropped from ctx) does not, that one is returned. Otherwise
// the revert is not Merkl's: ctx keeps its claim and `data` is returned (the caller's own checks handle it).
async function withoutStaleMerkl(ctx, account, data, rebuild) {
  if (!account || ctx.merkl.length === 0 || await succeeds(ctx, account, data)) return data
  const merkl = ctx.merkl
  ctx.merkl = []
  try {
    const bare = await rebuild()
    if (await succeeds(ctx, account, bare)) {
      console.warn('The Merkl claim made the simulation revert (outdated proof?); built the action without it.')
      notice(ctx, 'Your pending Merkl claim would make this transaction fail (its proof is probably outdated), so it goes ahead without claiming them; they stay claimable later.')
      return bare
    }
  } catch (e) {
    console.warn('Rebuilding without the Merkl claim failed:', e)
  }
  ctx.merkl = merkl
  return data
}

// NftPosition: a held NFT's farm is its manager, but a Merkl claim goes through the distributor (FarmStrategy._farm).
function nftPosition(ctx, claims) {
  const farm = !ctx.staked && claims.some(c => c.merkl) ? { stakingContract: ctx.chain.merklDistributor, poolIndex: ctx.farm.poolIndex } : ctx.farm
  return { farm, nft: ctx.nftManager, tokenId: ctx.tokenId }
}

// SimpleNftHarvest: the tokens to claim (the farm's rewards and the pool tokens, then the other claims), the LP fees to collect and
// the farm's claim data (a Merkl claim wraps it). Claim tokens that can't be swept are claimed as 0x0, except Merkl's, which
// go through the extraData only.
function simpleHarvest(ctx, claims) {
  const feeClaims = claims.filter(c => !c.merkl || !isBlocked(ctx, c.token))
  const collectFees = lpFees(ctx)
  return {
    rewardTokens: rewardClaimTokens(ctx, [...claimableTokens(ctx), ...feeClaims.map(c => c.token)]),
    amount0Max: collectFees ? MAX_UINT128 : 0n,
    amount1Max: collectFees ? MAX_UINT128 : 0n,
    extraData: claimExtraData(ctx, claims),
  }
}

// The farm's own claim extraData, wrapped by the Merkl claim (MerklFarmConnector.farmClaimExtraData): the cumulative amounts and proofs.
function claimExtraData(ctx, claims) {
  const base = ctx.claimData ?? ctx.profile.claimExtraData?.(ctx) ?? '0x'
  const merkl = claims.filter(c => c.merkl)
  if (merkl.length === 0) return base
  return encodeAbiParameters(MERKL_CLAIM_EXTRA_DATA_ABI, [{
    claimTokens: merkl.map(c => c.token),
    amounts: merkl.map(c => c.merkl.total),
    proofs: merkl.map(c => c.merkl.proofs),
    feeClaimExtraData: base,
  }])
}

// The farm's reward tokens and the pool tokens, minus those the strategy must not move (FarmStrategy.claimableTokenAddresses).
function claimableTokens(ctx) {
  return transferable(ctx, [...ctx.rewardTokens, ...ctx.tokens])
}

// rewardClaimTokenAddresses: no repeats, a token that can't be moved becomes 0x0, the native token first.
function rewardClaimTokens(ctx, tokens) {
  const mapped = [...new Set(tokens.map(t => isBlocked(ctx, t) ? zeroAddress : t))]
  const native = mapped.indexOf(NATIVE_TOKEN)
  return native > 0 ? [mapped[native], ...mapped.slice(0, native), ...mapped.slice(native + 1)] : mapped
}

// NftHarvest.sweepTokens: what the harvest produced, what was claimed and the farm's rewards.
function harvestSweepTokens(ctx, outTokens, claims) {
  return transferable(ctx, [...outTokens, ...claims.map(c => c.token), ...ctx.rewardTokens])
}

// The final sweepTokens argument (FarmStrategy._sweep_tokens): `extra` then the pool tokens, the wrapped native token dropped
// when the native one is in the list.
function finalSweep(ctx, extra) {
  const all = [...new Set([...extra, ...ctx.tokens])]
  return transferable(ctx, all.filter(t => !(all.includes(NATIVE_TOKEN) && t === ctx.chain.wrappedNative)))
}

function isBlocked(ctx, token) {
  return (ctx.chain.nonTransferrableTokens || []).some(t => t.toLowerCase() === token)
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

export const MOVED_MESSAGE = 'The price moved or the position changed since this was prepared, nothing was sent. Please try again'

/**
 * Whether an error of the wallet's EIP-1193 provider (a raw eth_call, no viem in between) is the contract reverting, as opposed to the
 * network or the node failing. Providers give code 3 with the revert data, or a message "execution reverted..." (code -32000, with or
 * without data); an internal error (-32603), a rate limit (-32005) or a dropped connection has neither. Unsure counts as not a revert.
 */
export function isProviderRevert(error) {
  if (!error) return false
  const layers = [error, error.error, error.cause, error.data, error.info?.error].filter(e => e && typeof e === 'object')
  for (const e of layers) {
    if (e.code === 3) return true
    if (typeof e.message === 'string' && /execution reverted|\breverted\b|vm exception.*revert/i.test(e.message)) return true
  }
  return false
}

// The calldata this module built (not the SDK's): the wrappers' last simulation before sending stops on a real revert for these only.
const locallyBuilt = new WeakSet()
export const isLocallyBuilt = data => locallyBuilt.has(data)

function callData(ctx, functionName, args) {
  const data = {
    chainId: ctx.chainId,
    address: ctx.chain.nftStrategy,
    abi: NFT_FARM_STRATEGY_ABI,
    functionName,
    args,
    value: 0n,
  }
  locallyBuilt.add(data)
  return data
}
