/**
 * Is the chain's NFT strategy still whitelisted in the SickleRegistry?
 *
 * vfat rotates its strategy contracts; once the one in chains.js drops out of the registry's whitelist,
 * every transaction built locally for it reverts. The wrappers ask here before using a local build and fall
 * back to the SDK otherwise. A failed read (RPC error) counts as whitelisted: the pre-send simulation still
 * catches a revert, and a flaky RPC must not disable local builds.
 */

import { createPublicClient, custom } from 'viem'
import { getSickleChain } from './chains.js'

const REGISTRY_ABI = [{
  name: 'isWhitelistedCaller',
  type: 'function',
  stateMutability: 'view',
  inputs: [{ name: 'caller', type: 'address' }],
  outputs: [{ name: '', type: 'bool' }],
}]

// One read per chain per page load; failed reads are not cached.
const cache = new Map()

export function clearWhitelistCache() {
  cache.clear()
}

/**
 * @param {number|string} chainId
 * @param {Object} provider - EIP-1193 provider
 * @returns {Promise<boolean>} false only when the registry says the NFT strategy is not whitelisted
 */
export async function isNftStrategyWhitelisted(chainId, provider) {
  const id = Number(chainId)
  const chain = getSickleChain(id)
  if (!chain?.sickleRegistry || !chain.nftStrategy) return true
  if (!cache.has(id)) {
    const client = createPublicClient({ transport: custom(provider) })
    const read = client
      .readContract({ address: chain.sickleRegistry, abi: REGISTRY_ABI, functionName: 'isWhitelistedCaller', args: [chain.nftStrategy] })
      .catch(error => {
        cache.delete(id)
        console.warn(`Could not check the ${chain.name} strategy whitelist, assuming it is current:`, error?.shortMessage || error?.message || error)
        return true
      })
    cache.set(id, read)
  }
  const whitelisted = await cache.get(id)
  if (!whitelisted) console.warn(`${chain.name}: the NFT strategy ${chain.nftStrategy} is no longer whitelisted, not building locally.`)
  return whitelisted
}
