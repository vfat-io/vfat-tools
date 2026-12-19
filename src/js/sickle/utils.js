/**
 * Sickle SDK Utilities
 * 
 * Shared utility functions for Sickle SDK integrations
 */

import { customNetworks } from '../config.js'
import { isLocallyBuilt, isProviderRevert, MOVED_MESSAGE } from './builder.js'

/**
 * Operation types for transaction receipt handling
 */
export const OperationType = {
  REBALANCE: 'rebalance',
  WITHDRAW_NFT: 'withdraw_nft',
  WITHDRAW_UNDERLYING: 'withdraw_underlying',
  WITHDRAW_TOKEN: 'withdraw_token',
  COMPOUND: 'compound',
  HARVEST: 'harvest',
}

/**
 * Success messages for each operation type
 */
const SUCCESS_MESSAGES = {
  [OperationType.REBALANCE]: 'Position rebalanced successfully!',
  [OperationType.WITHDRAW_NFT]: 'NFT withdrawn to your wallet!',
  [OperationType.WITHDRAW_UNDERLYING]: 'Position withdrawn to underlying tokens!',
  [OperationType.WITHDRAW_TOKEN]: 'Position withdrawn and swapped to target token!',
  [OperationType.COMPOUND]: 'Rewards compounded successfully!',
  [OperationType.HARVEST]: 'Rewards claimed successfully!',
}

/**
 * Get native token symbol for a chain ID
 * @param {number} chainId - Chain ID
 * @returns {string} Native token symbol (e.g., 'ETH', 'BNB', 'MATIC')
 */
export function getNativeTokenSymbol(chainId) {
  const network = customNetworks.find(n => n.id === chainId)
  return network?.nativeCurrency?.symbol || 'ETH'
}

/**
 * Encode transaction data from SDK call data
 * @param {Object} callData - Contract call data from SDK
 * @returns {string} Encoded transaction data
 */
export function encodeTransactionData(callData) {
  return window.viem.encodeFunctionData({
    abi: callData.abi,
    functionName: callData.functionName,
    args: callData.args,
  })
}

export function parseChainId(chainIdValue) {
  if (typeof chainIdValue === 'number') {
    if (Number.isInteger(chainIdValue) && chainIdValue > 0) return chainIdValue
    throw new Error(`Invalid chain ID: ${chainIdValue}`)
  }
  const raw = String(chainIdValue ?? '').trim()
  if (!raw) throw new Error('Wallet did not return a chain ID')
  const parsed = raw.startsWith('0x') || raw.startsWith('0X') ? parseInt(raw, 16) : Number(raw)
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`Invalid chain ID: ${chainIdValue}`)
  return parsed
}

export function formatHexQuantity(value) {
  if (value === undefined || value === null || value === '') return '0x0'
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error('Transaction value cannot be negative')
    return `0x${value.toString(16)}`
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0) throw new Error(`Invalid transaction value: ${value}`)
    return `0x${value.toString(16)}`
  }
  const s = String(value).trim()
  if (!s) return '0x0'
  if (/^0x[0-9a-fA-F]+$/u.test(s)) return s
  const big = BigInt(s)
  if (big < 0n) throw new Error('Transaction value cannot be negative')
  return `0x${big.toString(16)}`
}

/**
 * Initialize wallet provider and get connection details
 * @param {boolean} requireSdk - Whether the action needs the Sickle SDK (false for locally built actions)
 * @returns {Promise<Object>} Object containing { walletAddress, provider, chainId }
 * @throws {Error} If wallet not connected or SDK not loaded
 */
export async function initializeWalletProvider(requireSdk = true) {
  if (!window.appKit?.getAddress()) {
    throw new Error('Please connect your wallet first')
  }

  if (requireSdk && !window.Sickle?.NftPool) {
    throw new Error('Sickle SDK not loaded. Please refresh the page.')
  }

  const walletAddress = window.appKit.getAddress()
  const provider = (await window.appKit.getWalletProvider()) || window.store?.eip155
  if (!provider || typeof provider.request !== 'function') {
    throw new Error('Wallet provider unavailable. Please reconnect your wallet.')
  }
  const chainIdHex = await provider.request({ method: 'eth_chainId' })
  const chainId = parseChainId(chainIdHex)

  return { walletAddress, provider, chainId }
}

/**
 * Turn a failed action into a message the user can act on.
 *
 * The SDK reports every quote API failure as "Api call error" and drops the response
 * body, but keeps the request URI, so fetch it again to get the API's reason (e.g. a
 * swap rejected for price impact, or no router for the pair). Sonic quotes can take
 * over a minute, so give up after a short wait and fall back to the SDK message.
 * @param {Error} error - Error thrown by an action
 * @returns {Promise<string>} Message for the alert
 */
export async function describeError(error) {
  if (error?.name !== 'SDKError' || !error.uri) return error?.message || String(error)
  try {
    const res = await fetch(error.uri, { signal: AbortSignal.timeout(15000) })
    const body = await res.json()
    if (body?.error) return `Quote API: ${body.error}`
    if (body?.gasEstimateStatus === 'router_unavailable') return 'Quote API: no swap route is available for this position right now'
    if (body?.gasEstimateStatus) return `Quote API: ${body.gasEstimateStatus}`
  } catch (e) {
    console.warn('Could not fetch quote API error details:', e)
  }
  return error.message
}

/**
 * Simulate a transaction before sending
 * @param {Object} provider - Wallet provider
 * @param {string} walletAddress - User's wallet address
 * @param {Object} callData - Contract call data from SDK
 * @param {string} encodedData - Encoded transaction data
 * @returns {Promise<void>}
 * @throws {Error} If simulation fails
 */
export async function simulateTransaction(provider, walletAddress, callData, encodedData) {
  try {
    await provider.request({
      method: 'eth_call',
      params: [{
        from: callData.from || walletAddress,
        to: callData.address,
        data: encodedData,
        value: formatHexQuantity(callData.value),
      }, 'latest'],
    })
    console.log('✅ Simulation successful')
  } catch (simError) {
    // Locally built calldata that really reverts is not sent (the price moved, or the position changed, since it was prepared).
    // A network or node error says nothing and, like any SDK-built calldata, goes on as before.
    if (isLocallyBuilt(callData) && isProviderRevert(simError)) {
      console.warn('Simulation reverted, not sending:', simError)
      throw Object.assign(new Error(MOVED_MESSAGE), { userFacing: true })
    }
    console.warn('⚠️  Simulation failed (this may be expected for some contracts):', simError.message)
    // Don't throw - some contracts revert on eth_call but work fine with actual transactions
    // throw new Error(`Transaction would fail: ${simError.message || 'Unknown error'}`)
  }
}

/**
 * Send a transaction and return the transaction hash
 * @param {Object} provider - Wallet provider
 * @param {string} walletAddress - User's wallet address
 * @param {Object} callData - Contract call data from SDK
 * @param {string} encodedData - Encoded transaction data
 * @returns {Promise<string>} Transaction hash
 */
export async function sendTransaction(provider, walletAddress, callData, encodedData) {
  const tx = await provider.request({
    method: 'eth_sendTransaction',
    params: [{
      from: walletAddress,
      to: callData.address,
      data: encodedData,
      value: formatHexQuantity(callData.value),
    }],
  })
  return tx
}

/**
 * Wait for transaction confirmation
 * @param {Object} provider - Wallet provider
 * @param {string} txHash - Transaction hash
 * @param {number} maxAttempts - Maximum number of attempts (default: 60)
 * @returns {Promise<Object>} Transaction receipt
 */
export async function waitForTransaction(provider, txHash, maxAttempts = 60) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const receipt = await provider.request({
        method: 'eth_getTransactionReceipt',
        params: [txHash],
      })
      if (receipt) return receipt
    } catch (error) {
      console.error('Error checking transaction:', error)
    }
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  throw new Error('Transaction confirmation timeout')
}

/**
 * Handle transaction receipt and show appropriate messages
 * @param {Object} receipt - Transaction receipt
 * @param {string} txHash - Transaction hash
 * @param {string} operationType - Type of operation (from OperationType enum)
 * @returns {boolean} True if successful, false otherwise
 */
export function handleTransactionReceipt(receipt, txHash, operationType) {
  let successMessage = SUCCESS_MESSAGES[operationType]

  if (!successMessage) {
    console.error('Unknown operation type:', operationType)
    successMessage = 'Operation completed successfully!'
  }

  const succeeded = receipt != null && (receipt.status === 'success' || Number(receipt.status) === 1)
  if (succeeded) {
    console.log(`✅ ${successMessage}`)
    alert(`✅ ${successMessage}\n\nTx Hash: ${txHash}`)
    setTimeout(() => location.reload(), 2000)
    return true
  } else {
    console.error('❌ Transaction failed')
    alert(`❌ Transaction failed. Check block explorer for details.\n\nTx Hash: ${txHash}`)
    return false
  }
}

/**
 * Tell the user something about the transaction being built, before they sign it (the pages have no other place for it than alert).
 * @param {string} message
 */
export function notifyUser(message) {
  console.warn(message)
  alert(message)
}

/**
 * Normalize poolId for Sickle SDK + quote API.
 *
 * - For most CL protocols (Aerodrome/Velodrome/Ramses-style), poolId is unused and should be "0".
 * - For Uniswap v4, poolId is a bytes32 hash (0x...)
 *
 * We observed the SDK/quote layer rejecting a bytes32-zero poolId (0x00..00) with HTTP 400.
 * This helper maps undefined/null/bytes32-zero -> "0".
 */
export function normalizeSicklePoolId(poolId) {
  if (poolId === undefined || poolId === null) return '0'
  const s = String(poolId)
  if (!s) return '0'

  const lower = s.toLowerCase()
  // bytes32 zero
  if (lower === '0x' + '0'.repeat(64)) return '0'

  return s
}

export default {
  notifyUser,
  OperationType,
  getNativeTokenSymbol,
  initializeWalletProvider,
  encodeTransactionData,
  simulateTransaction,
  sendTransaction,
  waitForTransaction,
  handleTransactionReceipt,
  normalizeSicklePoolId
}
