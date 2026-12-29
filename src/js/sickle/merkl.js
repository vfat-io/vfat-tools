/**
 * Pending Merkl rewards of a Sickle, to claim them in the same transaction as a position action
 *
 * The quote API adds a Merkl claim to an action when the Sickle has rewards waiting at the Merkl distributor
 * (vfat-api farm-rewards/MerklRewards.ts). Merkl's API gives a merkle proof of the CUMULATIVE amount ever earned;
 * the distributor pays the difference to what it already paid (`claimed`). So:
 *  - the claim's calldata carries the cumulative amount and the proof,
 *  - everything that handles the tokens (fees, swaps, compounding) uses the pending part: cumulative - claimed.
 * The proofs come through our proxy (server/proxy.mjs /api/merkl-rewards), `claimed` is read on-chain.
 */

import { proxyBases } from './swap.js'

const MERKL_TIMEOUT_MS = 5000
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/u
const PROOF_RE = /^0x[0-9a-fA-F]{64}$/u

// Only the first word is read, as the quote API does: the distributor returns (amount, timestamp, merkleRoot).
const CLAIMED_ABI = [{
  name: 'claimed',
  type: 'function',
  stateMutability: 'view',
  inputs: [{ name: 'user', type: 'address' }, { name: 'token', type: 'address' }],
  outputs: [{ name: 'amount', type: 'uint256' }],
}]

/**
 * The cumulative Merkl rewards (and proofs) of an address on a chain, from our proxy.
 * @param {number} chainId - Chain ID
 * @param {string} address - The Sickle
 * @returns {Promise<Array<{ token: string, total: bigint, proofs: string[] }>>} tokens lower-cased, the API's order
 */
export async function fetchMerklRewards(chainId, address) {
  const query = new URLSearchParams({ chainid: String(Number(chainId)), address })
  let lastError
  for (const base of proxyBases('merkl-rewards')) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(), MERKL_TIMEOUT_MS) : null
    try {
      const resp = await fetch(`${base}?${query}`, {
        headers: { accept: 'application/json' },
        ...(controller ? { signal: controller.signal } : {}),
      })
      const body = await resp.json().catch(() => null)
      if (resp.ok && Array.isArray(body?.rewards)) return body.rewards.map(parseReward)
      // The proxy's own verdict (bad parameters, Merkl down) would be the same on another base.
      if (body?.error) throw Object.assign(new Error(`Merkl rewards failed: ${body.error}`), { final: true })
      lastError = new Error(`Merkl rewards failed (${resp.status})`)
    } catch (e) {
      if (e?.final) throw e
      lastError = e?.name === 'AbortError' ? new Error('Merkl rewards request timed out') : e
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  throw lastError
}

function parseReward(reward) {
  const { token, amount, proofs } = reward || {}
  if (!ADDRESS_RE.test(token) || typeof amount !== 'string' || !/^\d+$/u.test(amount) || !Array.isArray(proofs) || !proofs.every(p => PROOF_RE.test(p))) {
    throw new Error('Merkl rewards: malformed reward')
  }
  // The proxy hands the token over as Merkl writes it (checksummed): everything downstream compares lower-case.
  return { token: token.toLowerCase(), total: BigInt(amount), proofs: [...proofs] }
}

/**
 * The rewards a Sickle can claim now: cumulative amount less what the distributor has paid, those above zero.
 * Throws when the proofs or any `claimed` read are unavailable (the caller builds without Merkl then).
 * @param {Object} params - { client (viem), chainId, distributor, sickle }
 * @returns {Promise<Array<{ token: string, amount: bigint, total: bigint, proofs: string[] }>>} amount: pending, total: cumulative
 */
export async function pendingMerklRewards({ client, chainId, distributor, sickle }) {
  const rewards = (await fetchMerklRewards(chainId, sickle)).filter(r => r.total > 0n)
  const claimed = await Promise.all(rewards.map(r => client.readContract({ address: distributor, abi: CLAIMED_ABI, functionName: 'claimed', args: [sickle, r.token] })))
  return rewards
    .map((r, i) => ({ token: r.token, amount: r.total - claimed[i], total: r.total, proofs: r.proofs }))
    .filter(r => r.amount > 0n)
}
