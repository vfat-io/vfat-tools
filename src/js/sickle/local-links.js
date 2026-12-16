/**
 * The Sickle links a protocol page shows for one NFT position when it has no `window.Sickle` SDK (no ?api=true):
 * only the actions the local builder can build (see builder.js `canBuildLocally`). With the SDK loaded this returns
 * nothing, so the page's own `window.Sickle` blocks keep running as before.
 *
 * The page prints the links itself (its prefix and `_print_link`), so it stays in control of the layout.
 */

import { canBuildLocally, canSwapLocallyFor } from './builder.js'
import { harvestToUnderlying, harvestToNative } from './harvest.js'
import SickleWithdraw from './withdraw.js'
import SickleCompound from './compound.js'
import SickleRebalance from './rebalance.js'

/**
 * @param {number} chainId
 * @param {Object} poolData - stakingAddress, poolAddress, nftManagerAddress (+ pid for a MasterChef, tickSpacing for a rebalance)
 * @param {string|number} nftId
 * @param {Object} [options]
 * @param {Object} [options.labels] - exitUnderlying, exitToken, claimUnderlying, claimToken, rebalance, compound: a link is
 *   shown only when its label is given
 * @param {boolean} [options.hasLiquidity=true] - false hides the exits, the rebalance
 * @param {boolean} [options.hasRewards=true] - false hides the claims and the compound
 * @param {{ tickLower: number, tickUpper: number, currentTick: number }} [options.range] - needed for the rebalance
 * @param {boolean} [options.closed=false] - the page knows the position's gauge is closed: no compound, no rebalance
 * @param {*} [options.compoundAmount] - raw pending reward some SDK compounds take (unused by the local build)
 * @returns {{ label: string, run: function(): Promise<void> }[]}
 */
export function localLinks(chainId, poolData, nftId, options = {}) {
  if (window.Sickle || !canBuildLocally(chainId, poolData)) return []
  const { labels = {}, hasLiquidity = true, hasRewards = true, range, closed = false, compoundAmount } = options
  const swaps = canSwapLocallyFor(chainId, poolData)
  const links = []
  const add = (key, run) => { if (labels[key]) links.push({ label: labels[key], run }) }

  if (hasLiquidity) {
    add('exitUnderlying', () => SickleWithdraw.withdrawToUnderlying(poolData, nftId))
    if (swaps) add('exitToken', () => SickleWithdraw.withdrawToToken(poolData, nftId))
  }
  if (hasRewards) {
    add('claimUnderlying', () => harvestToUnderlying(poolData, nftId))
    if (swaps) add('claimToken', () => harvestToNative(poolData, nftId))
  }
  if (swaps && !closed) {
    if (hasLiquidity && range) add('rebalance', () => SickleRebalance.rebalance(poolData, nftId, range.tickLower, range.tickUpper, range.currentTick))
    if (hasRewards) add('compound', () => SickleCompound.compound(poolData, nftId, compoundAmount))
  }
  return links
}
