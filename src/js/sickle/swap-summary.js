/**
 * The confirm dialog of an exit or claim to one token built locally: what should arrive, what the swaps lose and what stays unswapped,
 * from the summary the builder keeps beside the calldata (swapSummaryOf). It never blocks: a warning above the limit still lets the user go on.
 */

import { MAX_BALANCING_SWAP_LOSS_PCT, swapSummaryOf } from './builder.js'

const usd = value => `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const pct = value => `${value.toFixed(value < 10 ? 1 : 0)}%`

// 12.3456 (up to 6 significant decimals), from a raw amount.
function amountText(raw, decimals) {
  const value = Number(raw) / 10 ** decimals
  if (value === 0) return '0'
  const places = value >= 1000 ? 2 : value >= 1 ? 4 : value >= 0.0001 ? 6 : 8
  return value.toLocaleString('en-US', { maximumFractionDigits: places })
}

/**
 * @param {Object|null} summary - swapSummaryOf(callData)
 * @param {string} nativeSymbol - the chain's native token symbol
 * @returns {string[]} the lines that go between the question and the proceed line
 */
export function summaryLines(summary, nativeSymbol) {
  if (!summary) return ['The expected amount and the swap loss could not be worked out for this one.']
  const symbolOf = meta => meta.native ? nativeSymbol : meta.symbol
  const lines = []
  lines.push(`You should receive about ${amountText(summary.expected, summary.out.decimals)} ${symbolOf(summary.out)}${summary.expectedUsd !== null ? ` (about ${usd(summary.expectedUsd)})` : ''}, after fees.`)

  if (summary.swaps === 0) {
    lines.push('No swap is needed, so there is no swap loss.')
  } else if (summary.lossPct === null) {
    // The swaps that could be judged are still shown: a known bad loss must not hide behind one that can't be.
    const swaps = `${summary.swaps} swap${summary.swaps > 1 ? 's' : ''}`
    lines.push(summary.judged > 0
      ? `Swap loss: partly unknown (some of the ${swaps} have no USD prices to compare against). The worst swap that could be judged loses about ${pct(summary.worstPct)}.`
      : `Swap loss: unknown (${swaps} without USD prices to compare against).`)
  } else {
    lines.push(`Swap loss: about ${pct(summary.lossPct)}${summary.lossUsd !== null ? ` (about ${usd(summary.lossUsd)})` : ''} across ${summary.swaps} swap${summary.swaps > 1 ? 's' : ''}.`)
  }

  if (summary.unswapped.length > 0) {
    lines.push(`Not swapped, sent to you as they are: ${summary.unswapped.map(u => `${amountText(u.amount, u.decimals)} ${symbolOf(u)}`).join(', ')}.`)
  }

  const worst = summary.worstPct ?? 0
  if (worst > MAX_BALANCING_SWAP_LOSS_PCT || (summary.lossPct ?? 0) > MAX_BALANCING_SWAP_LOSS_PCT) {
    lines.push('', `WARNING: the swaps lose more than ${MAX_BALANCING_SWAP_LOSS_PCT}% against the fair price. "Exit to Underlying" / "Claim to Underlying" gives you the tokens without a swap.`)
  }
  return lines
}

/**
 * Asks once, after the build, with the numbers. Cancelling sends nothing.
 * @param {string} question - e.g. "Exit NFT #1 to ETH?"
 * @param {string} proceed - e.g. "Proceed with Exit?"
 * @param {Object} callData - the built calldata
 * @param {string} nativeSymbol
 * @returns {boolean} whether the user went ahead
 */
export function confirmWithSummary(question, proceed, callData, nativeSymbol) {
  return confirm([question, '', ...summaryLines(swapSummaryOf(callData), nativeSymbol), '', proceed].join('\n'))
}
