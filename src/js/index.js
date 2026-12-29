import $ from "jquery"
import {ethers} from "ethers"
import * as ethcall from "ethcall"
import lodash from "lodash"
import {matchSorter} from "match-sorter"
import * as viem from "viem"

import "picturefill"
import "utils/errors"
import "utils/validation"
import "utils/quick"
import "core-js/stable"
import "regenerator-runtime/runtime"

import { createAppKitInstance, REOWN_PROJECT_ID, customNetworks, NETWORKS, ETHEREUM_NODE_URL } from './config.js'
import {store} from './appKitStore.js'
import { initializeSubscribers } from './subscribers.js'

// Sickle SDK Integration
import * as Sickle from './sickle/index.js'
import SickleRebalance from './sickle/rebalance.js'
import SickleWithdraw from './sickle/withdraw.js'
import SickleCompound from './sickle/compound.js'
import SickleLpWithdraw from './sickle/lp-withdraw.js'
import SickleLpCompound from './sickle/lp-compound.js'
import { canBuildLocally, canSwapLocallyFor } from './sickle/builder.js'
import { harvestToUnderlying, harvestToNative } from './sickle/harvest.js'
import { localLinks } from './sickle/local-links.js'

// Protocol helpers (bundled, exposed via window.Sickle.protocols)
import * as UniswapV4Protocol from './sickle/protocols/uniswap_v4.js'

// Uniswap V3 Utilities
import * as UniswapV3 from './uniswap/index.js'

window.$ = $
window.ethers = ethers
window.ethcall = ethcall
window.matchSorter = matchSorter
window.viem = viem
window.asciichart = require("asciichart")
window.AsciiTable = require("./ascii-table")
window.lodash = lodash
window.Diff = require("diff")
window.ETHEREUM_NODE_URL = ETHEREUM_NODE_URL
window.customNetworks = customNetworks
window.NETWORKS = NETWORKS
window.store = store

// Attach protocol-level helpers for non-module chain scripts.
if (new URLSearchParams(document.location.search).get('api') === 'true') {
  window.Sickle = {
    sdk: Sickle.sickle,
    ...Sickle,
    rebalance: SickleRebalance,
    withdraw: SickleWithdraw,
    compound: SickleCompound,
    lpWithdraw: SickleLpWithdraw,
    lpCompound: SickleLpCompound,
  }
}

// Actions built locally without the quote API, offered on every page (with or without ?api=true).
window.SickleLocal = {
  canBuildLocally,
  canSwapLocallyFor,
  withdraw: { withdrawNft: SickleWithdraw.withdrawNft, withdrawToUnderlying: SickleWithdraw.withdrawToUnderlying, withdrawToToken: SickleWithdraw.withdrawToToken },
  harvest: { harvestToUnderlying, harvestToNative },
  compound: { compound: SickleCompound.compound },
  rebalance: { rebalance: SickleRebalance.rebalance },
  localLinks,
}

if (document.location.href.includes('uniswap-v4')) {
  console.log('Initializing Uniswap V4 protocol helpers in Sickle...')
  window.protocols = window.protocols || {}
  window.protocols.uniswapV4 = UniswapV4Protocol
}

window.UniswapV3 = {
  ...UniswapV3,
}

let appKitInstance = null

window.appKit = null
window.getAppKit = function() {
  if (appKitInstance) {
    return appKitInstance
  }

  if (!REOWN_PROJECT_ID) {
    console.warn('AppKit: Missing REOWN_PROJECT_ID. Skipping AppKit init.')
    return null
  }

  try {
    const instance = createAppKitInstance()
    if (instance) {
      initializeSubscribers(instance)
    }
    appKitInstance = instance
    window.appKit = instance

    return appKitInstance
  } catch (error) {
    console.error('Failed to initialize AppKit in index.js:', error)
    appKitInstance = null
    window.appKit = null
    return null
  }
}

// eslint-disable-next-line no-console
console.log(`NODE_ENV: ${process.env.NODE_ENV}`)
