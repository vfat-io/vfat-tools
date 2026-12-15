/**
 * Sickle SDK NFT Compound Function
 * 
 * Compounds rewards back into the NFT position to increase liquidity
 */

import { OperationType, describeError, initializeWalletProvider, encodeTransactionData, simulateTransaction, sendTransaction, waitForTransaction, handleTransactionReceipt, normalizeSicklePoolId, notifyUser } from './utils.js'
import { canSwapLocallyFor, buildCompound } from './builder.js'
import { isNftStrategyWhitelisted } from './whitelist.js'

/**
 * Compound NFT position rewards back into the position
 * 
 * @param {Object} poolData - Pool information including stakingAddress, poolAddress, pid (optional for Velodrome)
 * @param {string|number} nftId - NFT position ID
 * @param {BigNumber} amount - Raw pending rewards amount (as BigNumber) - optional, will use 0 if not provided
 */
export async function compound(poolData, nftId, amount) {
  try {
    showLoading()
    
    // Initialize wallet and provider
    const { walletAddress, provider, chainId } = await initializeWalletProvider(false)

    console.log('🔄 Compounding NFT #' + nftId)

    // Show confirmation dialog
    const confirmMessage = `Compound NFT #${nftId}?

This will claim and reinvest rewards into the position.

Proceed with compound?`

    if (!confirm(confirmMessage)) {
      console.log('Compound cancelled by user')
      return
    }

    let callData
    if (canSwapLocallyFor(chainId, poolData) && await isNftStrategyWhitelisted(chainId, provider)) {
      try {
        callData = await buildCompound({ chainId, poolData, nftId, provider, account: walletAddress, onNotice: notifyUser })
      } catch (error) {
        if (error?.userFacing || !window.Sickle?.NftPool) throw error
        console.warn('Local compound build failed, falling back to the Sickle SDK:', error)
      }
    }
    if (!callData) callData = await sdkCompoundCallData(poolData, chainId, nftId, amount, walletAddress)

    console.log('CallData received:', {
      address: callData.address,
      functionName: callData.functionName,
      hasArgs: !!callData.args
    })

    // Encode transaction data
    const encodedData = encodeTransactionData(callData)

    // Simulate and send transaction
    await simulateTransaction(provider, walletAddress, callData, encodedData)
    const tx = await sendTransaction(provider, walletAddress, callData, encodedData)

    console.log(`Compound transaction submitted!\n\nTx Hash: ${tx}\n\nWaiting for confirmation...`)

    // Wait for confirmation
    const receipt = await waitForTransaction(provider, tx)
    
    // Handle receipt and show messages
    handleTransactionReceipt(receipt, tx, OperationType.COMPOUND)

  } catch (error) {
    console.error('Compound failed:', error)
    alert(`Error: ${await describeError(error)}`)
  } finally {
    hideLoading()
  }
}

async function sdkCompoundCallData(poolData, chainId, nftId, amount, walletAddress) {
  if (!window.Sickle?.NftPool) {
    throw new Error('This action needs the Sickle SDK. Open the page with ?api=true.')
  }

  // Create NftPool config - only include poolIndex if explicitly set (PancakeSwap V3 PID)
  const nftPoolConfig = {
    chainId: chainId,
    address: poolData.stakingAddress,
    poolAddress: poolData.poolAddress,
    nftManagerAddress: poolData.nftManagerAddress
  }

  // Always pass a poolId value for quote API compatibility.
  // For most CL protocols: "0". For Uniswap v4: bytes32 hash.
  nftPoolConfig.poolId = normalizeSicklePoolId(poolData.poolId)
  
  // Only add poolIndex for PancakeSwap V3 (has MasterChef pool IDs / PIDs)
  // Velodrome/Aerodrome use gauge contracts and should NOT have poolIndex
  if (poolData.pid !== undefined && poolData.pid !== null) {
    nftPoolConfig.poolIndex = Number(poolData.pid)
  }
  
  const nftPool = new window.Sickle.NftPool(nftPoolConfig)
  
  console.log('Creating NftPool with:', nftPoolConfig)

  // If amount not provided (Velodrome case), use 0
  // The SDK/contract will query the actual pending amount
  const compoundAmount = amount ? BigInt(amount.toString()) : BigInt(0)
  
  console.log('Amount received:', amount)
  console.log('Amount type:', typeof amount)
  console.log('Compound amount (bigint):', compoundAmount.toString())

  // Create compound action with the pending rewards amount
  const compoundAction = nftPool.compound({ 
    nftId: Number(nftId),
    amount: compoundAmount
  })
  
  console.log('Compound action created, getting call data...')
  
  return await compoundAction.getCallData(walletAddress)
}

export default {
  compound
}
