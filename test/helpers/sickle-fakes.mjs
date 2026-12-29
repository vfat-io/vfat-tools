// Fake chain, swap aggregator and Merkl proxy for driving the local Sickle builders offline.
// The builder talks to the chain through an EIP-1193 provider and to swap.js / merkl.js through fetch:
// both are answered here from a small state object, so the calldata of every action is deterministic.
import { decodeFunctionData, encodeFunctionResult, getAddress } from 'viem'
import { getSqrtRatioAtTick } from '../../src/js/uniswap/index.js'

export const CHAIN_ID = 42161
export const NFT_MANAGER = '0xc36442b4a4522e871399cd717abdd847ab11fe88'
export const NFT_STRATEGY = '0x7f08079b0bb67117dfacfc3808b18b81935cd74e'
export const QUOTER = '0x61ffe014ba17989e743c5f6cb21bf9697530b21e'
export const MERKL_DISTRIBUTOR = '0x3ef3d8ba38ebe18db133cec108f4d14ce00dd9ae'
export const KYBER_ROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5'
export const WETH = '0x82af49447d8a07e3bd95bd0d56f35241523fbab1'
export const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831'
export const ARB = '0x912ce59144191c1204e64559fe8253a0e49e6548'
export const CAKE = '0x1b896893dfc86bb67cf57767298b9073d2c1ba2c'
export const POOL = '0x00000000000000000000000000000000000000a1'
export const SICKLE = '0x00000000000000000000000000000000000000b2'
export const WALLET = '0x00000000000000000000000000000000000000c3'
export const PROOF = '0x' + 'ab'.repeat(32)
export const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
export const TOKEN_ID = 4242n

const Q192 = 1n << 192n
const CURRENT_TICK = -194000
const SQRT_PRICE = getSqrtRatioAtTick(CURRENT_TICK)

// USD price and decimals of the tokens the fake aggregator knows.
// (WETH is worth what the fake pool's price says, 1.0001^-194000 USDC per WETH: balancing swaps are held to the pool price.)
const WETH_USD = 3759.311287
const MARKET = {
  [WETH]: { usd: WETH_USD, decimals: 18 },
  [NATIVE]: { usd: WETH_USD, decimals: 18 },
  '0x4200000000000000000000000000000000000006': { usd: WETH_USD, decimals: 18 },
  [USDC]: { usd: 1, decimals: 6 },
  [ARB]: { usd: 0.5, decimals: 18 },
  [CAKE]: { usd: 1.3, decimals: 18 },
  // gauge rewards: AERO (Base), SHADOW and x33 (Sonic)
  '0x940181a94a35a4569e4529a3cdfb74e38fd98631': { usd: 0.3, decimals: 18 },
  '0x3333b97138d4b086720b5ae8a7844b1345a33333': { usd: 1, decimals: 18 },
  '0x3333111a391cc08fa51353e9195526a70b333333': { usd: 3, decimals: 18 },
  '0x5555b2733602ded58d47b8d3d989e631cbee5555': { usd: 0.1, decimals: 18 },
  '0x039e2fb66102314ce7b64ce5ce3e5183bc94ad38': { usd: 0.5, decimals: 18 },
}

const abi = [
  { name: 'positions', type: 'function', stateMutability: 'view', inputs: [{ name: 'tokenId', type: 'uint256' }], outputs: Array.from({ length: 12 }, (_, i) => ({ name: `w${i}`, type: 'uint256' })) },
  { name: 'ownerOf', type: 'function', stateMutability: 'view', inputs: [{ name: 'tokenId', type: 'uint256' }], outputs: [{ name: '', type: 'address' }] },
  {
    name: 'collect', type: 'function', stateMutability: 'payable',
    inputs: [{ name: 'params', type: 'tuple', components: [{ name: 'tokenId', type: 'uint256' }, { name: 'recipient', type: 'address' }, { name: 'amount0Max', type: 'uint128' }, { name: 'amount1Max', type: 'uint128' }] }],
    outputs: [{ name: 'amount0', type: 'uint256' }, { name: 'amount1', type: 'uint256' }],
  },
  { name: 'tickSpacing', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'int24' }] },
  { name: 'fee', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint24' }] },
  { name: 'factory', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address' }] },
  { name: 'slot0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: 'sqrtPriceX96', type: 'uint160' }, { name: 'tick', type: 'int24' }] },
  { name: 'approved', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address' }] },
  { name: 'claimed', type: 'function', stateMutability: 'view', inputs: [{ name: 'user', type: 'address' }, { name: 'token', type: 'address' }], outputs: [{ name: 'amount', type: 'uint256' }, { name: 'timestamp', type: 'uint256' }, { name: 'root', type: 'bytes32' }] },
  {
    name: 'quoteExactInputSingle', type: 'function', stateMutability: 'nonpayable',
    inputs: [{ name: 'params', type: 'tuple', components: [{ name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' }, { name: 'amountIn', type: 'uint256' }, { name: 'fee', type: 'uint24' }, { name: 'sqrtPriceLimitX96', type: 'uint160' }] }],
    outputs: [{ name: 'amountOut', type: 'uint256' }, { name: 'sqrtPriceX96After', type: 'uint160' }, { name: 'initializedTicksCrossed', type: 'uint32' }, { name: 'gasEstimate', type: 'uint256' }],
  },
]

/**
 * A fake world. `state` can be changed between builds:
 *  fees                 - what collect() would return [amount0, amount1]
 *  merkl                - the proxy's answer: array of { token, amount (cumulative), proofs }, or a number (HTTP status of a failure)
 *  claimed              - { [token]: bigint } already claimed on the distributor; `claimedFails` makes the read revert
 *  txReverts            - (to, data) => boolean: whether an eth_call of the action reverts
 *  feeTier              - the pool's fee tier (default 500)
 *  requests             - log of every proxy request URL
 */
export function createWorld() {
  const state = {
    fees: [1_000_000_000_000_000n, 5_000_000n],
    merkl: [],
    claimed: {},
    claimedFails: false,
    txReverts: () => false,
    requests: [],
    calls: [],
    liquidity: 2_000_000_000_000_000n,
    tickLower: -194500,
    tickUpper: -193500,
    holder: SICKLE,
  }

  const revert = () => Object.assign(new Error('execution reverted'), { code: 3, data: '0x' })

  const provider = {
    request: async ({ method, params }) => {
      if (method !== 'eth_call') throw new Error(`unexpected RPC method ${method}`)
      const { to, data } = params[0]
      const target = to.toLowerCase()
      state.calls.push({ to: target, data })
      if (target === NFT_STRATEGY) {
        if (state.txReverts(target, data)) throw revert()
        return '0x'
      }
      // ERC-20 metadata of the market tokens (symbol is the address' first bytes; only decimals matter to the amounts)
      if (data === '0x313ce567' && MARKET[target]) return encodeFunctionResult({ abi: [{ name: 'decimals', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] }], functionName: 'decimals', result: MARKET[target].decimals })
      if (data === '0x95d89b41' && MARKET[target]) return encodeFunctionResult({ abi: [{ name: 'symbol', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] }], functionName: 'symbol', result: `T${target.slice(2, 6)}` })
      const { functionName, args } = decodeFunctionData({ abi, data })
      const result = value => encodeFunctionResult({ abi, functionName, result: value })
      switch (functionName) {
        case 'positions': {
          const word = n => BigInt.asUintN(256, BigInt(n))
          return result([0n, 0n, word(WETH), word(USDC), BigInt(state.feeTier ?? 500), word(state.tickLower), word(state.tickUpper), state.liquidity, 0n, 0n, 0n, 0n])
        }
        case 'ownerOf': return result(state.holder)
        case 'collect': return result(state.fees)
        case 'tickSpacing': return result(10)
        case 'fee': return result(500)
        case 'factory': return result('0x00000000000000000000000000000000000000f1')
        case 'slot0': return result([SQRT_PRICE, CURRENT_TICK])
        case 'approved': return result('0x0000000000000000000000000000000000000000')
        case 'claimed':
          if (target !== MERKL_DISTRIBUTOR) throw new Error(`claimed() read on ${target}`)
          if (state.claimedFails) throw revert()
          return result([state.claimed[args[1].toLowerCase()] ?? 0n, 0n, '0x' + '00'.repeat(32)])
        case 'quoteExactInputSingle': return result([0n, SQRT_PRICE, 0, 0n])
        default: throw new Error(`unexpected call ${functionName}`)
      }
    },
  }

  const json = (body, status = 200) => new Response(JSON.stringify(body), { status })
  const fetchStub = async url => {
    const u = new URL(String(url), 'https://vfat.tools')
    state.requests.push(`${u.pathname}${u.search}`)
    if (u.pathname === '/api/merkl-rewards') {
      if (typeof state.merkl === 'number') return json({ error: 'Merkl upstream error' }, state.merkl)
      return json({ rewards: state.merkl })
    }
    if (u.pathname === '/api/swap-quote') {
      const q = u.searchParams
      const tokenIn = q.get('tokenIn').toLowerCase()
      const tokenOut = q.get('tokenOut').toLowerCase()
      const amountIn = BigInt(q.get('amountIn'))
      const bps = BigInt(q.get('slippageBps'))
      const a = MARKET[tokenIn]
      const b = MARKET[tokenOut]
      if (!a || !b) return json({ error: `No swap route (${tokenIn} > ${tokenOut})` }, 502)
      // USD in, less 0.3% in fees, converted at the market price of the output token.
      const usdIn = Number(amountIn) / 10 ** a.decimals * a.usd
      const amountOut = BigInt(Math.floor(usdIn * 0.997 / b.usd * 10 ** b.decimals))
      if (amountOut <= 0n) return json({ error: 'Swap route returned zero output amount', code: 'ZERO_OUTPUT' }, 502)
      return json({
        router: KYBER_ROUTER, tokenIn, tokenOut, amountIn: amountIn.toString(), amountOut: amountOut.toString(),
        minAmountOut: (amountOut * (10000n - bps) / 10000n).toString(),
        amountInUsd: usdIn, amountOutUsd: usdIn * 0.997, data: '0x' + (Number(amountIn % 251n) + 1).toString(16).padStart(8, '0'), hops: [],
      })
    }
    return json({ error: `unexpected ${u.pathname}` }, 404)
  }

  const poolData = { stakingAddress: POOL, poolAddress: POOL, nftManagerAddress: NFT_MANAGER, poolId: '0' }
  return { state, provider, fetchStub, poolData }
}

/** Install the fake fetch and a vfat.tools window; returns a function that restores the globals. */
export function installGlobals(world) {
  const prev = { fetch: globalThis.fetch, window: globalThis.window }
  globalThis.window = { location: { hostname: 'vfat.tools', protocol: 'https:' } }
  globalThis.fetch = world.fetchStub
  return () => {
    globalThis.fetch = prev.fetch
    globalThis.window = prev.window
  }
}

// Every public builder with the arguments the pages use. `account` lets the builders simulate their calldata.
export const ACTIONS = {
  'withdraw': (B, w, x) => B.buildWithdrawNft({ ...base(w), ...x }),
  'exit-underlying': (B, w, x) => B.buildExitToUnderlying({ ...base(w), ...x }),
  'claim-underlying': (B, w, x) => B.buildClaimToUnderlying({ ...base(w), ...x }),
  'claim-native': (B, w, x) => B.buildHarvestToToken({ ...base(w), tokenOut: NATIVE, ...x }),
  'claim-usdc': (B, w, x) => B.buildHarvestToToken({ ...base(w), tokenOut: USDC, ...x }),
  'exit-native': (B, w, x) => B.buildExitToToken({ ...base(w), tokenOut: NATIVE, ...x }),
  'exit-usdc': (B, w, x) => B.buildExitToToken({ ...base(w), tokenOut: USDC, ...x }),
  'compound': (B, w, x) => B.buildCompound({ ...base(w), ...x }),
  'rebalance': (B, w, x) => B.buildRebalance({ ...base(w), minPricePercentage: 5, maxPricePercentage: 4.9, ...x }),
  'move': (B, w, x) => B.buildRebalance({ ...base(w), minPricePercentage: 3, maxPricePercentage: 3, ...x }),
}

function base(world) {
  return { chainId: CHAIN_ID, poolData: world.poolData, nftId: TOKEN_ID, provider: world.provider, account: WALLET }
}

export const checksum = getAddress
