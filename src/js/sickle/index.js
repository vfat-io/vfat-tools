/**
 * Sickle SDK Integration
 * 
 * Provides access to Sickle protocol's DeFi position management features:
 * - NFT position management (concentrated liquidity) - NftPool
 * - LP position management (regular liquidity pools) - Pool
 * - Automated rebalancing (see rebalance.js)
 * - Local calldata for no-swap NFT actions (see builder.js)
 */

// SDK 0.1.0 exports the on-chain helper object as `Sickle`; it stays exported here as `sickle` (window.Sickle.sdk).
import { Sickle as sickle, NftPool, Pool, QuoteAPI } from '@vfat-io/sickle-sdk'
import * as SickleUtils from './utils.js'
import * as lpWithdraw from './lp-withdraw.js'
import * as lpCompound from './lp-compound.js'
import * as harvest from './harvest.js'
import * as builder from './builder.js'

/**
 * Export SDK components and utilities
 */
export { sickle, NftPool, Pool, QuoteAPI, SickleUtils, lpWithdraw, lpCompound, harvest, builder }
