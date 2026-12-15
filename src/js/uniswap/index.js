/**
 * Calculate token amounts from a Uniswap V3 position
 * @param {string|bigint|number} currentSqrtPrice - Current pool sqrt price (sqrtPriceX96)
 * @param {Object} position - Position data
 * @param {number} position.tickLow - Lower tick bound (can be tickLower from contract)
 * @param {number} position.tickUp - Upper tick bound (can be tickUpper from contract)
 * @param {string|bigint|number} position.liquidity - Position liquidity
 * @returns {Object} { liquidity0: bigint, liquidity1: bigint }
 */

const Q96 = BigInt('79228162514264337593543950336') // 2^96
const Q192 = BigInt('6277101735386680763835789423207666416102355444464034512896') // 2^192

export function calculateUserLiquidity(currentSqrtPrice, position) {

  const liquidityBig = BigInt(position.liquidity.toString()) * Q96
  
  const tickLow = Number(position.tickLow ?? position.tickLower)
  const tickUp = Number(position.tickUp ?? position.tickUpper)
  
  const minSqrtPrice = getSqrtRatioAtTick(tickLow)
  const maxSqrtPrice = getSqrtRatioAtTick(tickUp)

  let currentSqrtQ96Price = BigInt(currentSqrtPrice.toString())
  
  if (currentSqrtQ96Price < minSqrtPrice) {
    currentSqrtQ96Price = minSqrtPrice
  } else if (currentSqrtQ96Price > maxSqrtPrice) {
    currentSqrtQ96Price = maxSqrtPrice
  }

  const liquidity0 = (liquidityBig * (maxSqrtPrice - currentSqrtQ96Price)) / (maxSqrtPrice * currentSqrtQ96Price)
  const liquidity1 = (liquidityBig * (currentSqrtQ96Price - minSqrtPrice)) / Q192

  return { liquidity0, liquidity1 }
}

// Exact Uniswap V3 TickMath.getSqrtRatioAtTick.
const MAX_TICK = 887272
const MAX_UINT256 = (1n << 256n) - 1n
const TICK_RATIOS = [
  0xfff97272373d413259a46990580e213an, 0xfff2e50f5f656932ef12357cf3c7fdccn, 0xffe5caca7e10e4e61c3624eaa0941cd0n,
  0xffcb9843d60f6159c9db58835c926644n, 0xff973b41fa98c081472e6896dfb254c0n, 0xff2ea16466c96a3843ec78b326b52861n,
  0xfe5dee046a99a2a811c461f1969c3053n, 0xfcbe86c7900a88aedcffc83b479aa3a4n, 0xf987a7253ac413176f2b074cf7815e54n,
  0xf3392b0822b70005940c7a398e4b70f3n, 0xe7159475a2c29b7443b29c7fa6e889d9n, 0xd097f3bdfd2022b8845ad8f792aa5825n,
  0xa9f746462d870fdf8a65dc1f90e061e5n, 0x70d869a156d2a1b890bb3df62baf32f7n, 0x31be135f97d08fd981231505542fcfa6n,
  0x9aa508b5b7a84e1c677de54f3e99bc9n, 0x5d6af8dedb81196699c329225ee604n, 0x2216e584f5fa1ea926041bedfe98n,
  0x48a170391f7dc42444e8fa2n,
]

export function getSqrtRatioAtTick(tick) {
  const t = Number(tick)
  if (!Number.isInteger(t) || Math.abs(t) > MAX_TICK) {
    throw new RangeError(`Tick out of bounds: ${tick}`)
  }
  const absTick = Math.abs(t)
  let ratio = absTick & 1 ? 0xfffcb933bd6fad37aa2d162d1a594001n : 1n << 128n
  for (let i = 0; i < TICK_RATIOS.length; i++) {
    if (absTick & (2 << i)) ratio = (ratio * TICK_RATIOS[i]) >> 128n
  }
  if (t > 0) ratio = MAX_UINT256 / ratio
  return (ratio >> 32n) + (ratio % (1n << 32n) > 0n ? 1n : 0n)
}

/**
 * Compute real unclaimed fees of a Uniswap V3 position (tokensOwed + pending fee growth)
 * All inputs may be ethers BigNumber / string / number / bigint.
 * @returns {Object} { fees0Raw: bigint, fees1Raw: bigint }
 */
const Q128 = 1n << 128n
const MOD256 = 1n << 256n

export function computeUnclaimedFees({
  currentTick, tickLower, tickUpper, liquidity,
  feeGrowthGlobal0X128, feeGrowthGlobal1X128,
  lower, upper,
  feeGrowthInside0LastX128, feeGrowthInside1LastX128,
  tokensOwed0, tokensOwed1
}) {
  const big = (x) => BigInt(x.toString())
  const sub = (a, b) => (((a - b) % MOD256) + MOD256) % MOD256
  const ct = Number(currentTick), tl = Number(tickLower), tu = Number(tickUpper)
  const liq = big(liquidity)

  const fees = (global, lowerOutside, upperOutside, insideLast, owed) => {
    const g = big(global)
    const below = ct >= tl ? big(lowerOutside) : sub(g, big(lowerOutside))
    const above = ct < tu ? big(upperOutside) : sub(g, big(upperOutside))
    const inside = sub(sub(g, below), above)
    return big(owed) + (liq * sub(inside, big(insideLast))) / Q128
  }

  return {
    fees0Raw: fees(feeGrowthGlobal0X128, lower.feeGrowthOutside0X128, upper.feeGrowthOutside0X128, feeGrowthInside0LastX128, tokensOwed0),
    fees1Raw: fees(feeGrowthGlobal1X128, lower.feeGrowthOutside1X128, upper.feeGrowthOutside1X128, feeGrowthInside1LastX128, tokensOwed1)
  }
}

/**
 * Format a token amount for labels. Amounts below 0.01 use the same compact
 * leading-zero subscript as the Uniswap v4 pages (0.000214 -> 0.0<sub>3</sub>214),
 * so small fees on high-value tokens (e.g. BTC) don't round to 0.0000.
 * @returns {string} HTML
 */
export function formatTokenAmount(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 'N/A'
  if (n === 0) return '0'
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(n)
  if (abs >= 0.01) return `${sign}${abs.toFixed(4)}`

  // toExponential rounds to 3 significant digits: 0.0072 -> "7.20e-3"
  const [mantissa, exp] = abs.toExponential(2).split('e')
  if (Number(exp) >= -2) return `${sign}${abs.toFixed(4)}` // rounded up to 0.01
  const zeros = -Number(exp) - 1
  return `${sign}0.0<sub>${zeros}</sub>${mantissa.replace('.', '')}`
}

export default {
  calculateUserLiquidity,
  getSqrtRatioAtTick,
  computeUnclaimedFees,
  formatTokenAmount
}
