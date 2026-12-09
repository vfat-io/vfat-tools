import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { ethers } from 'ethers'

const require = createRequire(import.meta.url)
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function loadConfigExports () {
  const source = fs.readFileSync(path.join(rootDir, 'src/js/config.js'), 'utf8')
  const transformed = source
    .replace(/^import .*$/gm, '')
    .replace(/^export const /gm, 'const ') +
    '\n;exports.customNetworks = customNetworks; exports.NETWORKS = NETWORKS;'
  const ctx = vm.createContext({
    exports: {},
    process: { env: { REOWN_PROJECT_ID: 'test-id', ETHEREUM_NODE_URL: '' } },
    atob: s => Buffer.from(s, 'base64').toString('utf8'),
    console,
    Array,
    Object,
    String,
    Number,
    createAppKit: () => null,
    Ethers5Adapter: function () {}
  })
  vm.runInContext(transformed, ctx, { filename: 'src/js/config.js' })
  return ctx.exports
}

test('config.js customNetworks matches every NETWORKS chainId with zero duplicates and fixes Aurora explorer', () => {
  const { customNetworks, NETWORKS } = loadConfigExports()

  const ids = customNetworks.map(n => n.id)
  const uniqueIds = new Set(ids)
  assert.equal(uniqueIds.size, ids.length, 'customNetworks must not contain duplicate chain IDs')

  for (const [key, net] of Object.entries(NETWORKS)) {
    const expectedId = parseInt(net.chainId, 16)
    assert.ok(
      uniqueIds.has(expectedId),
      `NETWORKS.${key} (${net.chainId} = ${expectedId}) must exist in customNetworks`
    )
  }

  assert.ok(uniqueIds.has(2001), 'Milkomeda C1 chainId must be 2001')
  assert.ok(uniqueIds.has(1559), 'Tenet chainId must be 1559')
  assert.ok(uniqueIds.has(530), 'Function X chainId must be 530')
  assert.ok(uniqueIds.has(53935), 'DFK Chain chainId must be 53935')
  assert.ok(uniqueIds.has(148), 'ShimmerEVM chainId 148 must be registered')
  assert.ok(!uniqueIds.has(31103), 'duplicate bogus Soneium chainId 31103 must be removed')
  assert.equal(NETWORKS.AURORA.blockExplorerUrls[0], 'https://aurorascan.dev')
})

test('clpbreaker_helpers network names all match NETWORKS chainName entries', () => {
  const { NETWORKS } = loadConfigExports()
  const validChainNames = new Set(
    Object.values(NETWORKS).map(n => String(n.chainName).toLowerCase())
  )
  const source = fs.readFileSync(path.join(rootDir, 'src/static/js/clpbreaker_helpers.js'), 'utf8')
  const ctx = vm.createContext({ Promise, setTimeout })
  vm.runInContext(source + '\n;this.__factories = ClpFactories;', ctx, {
    filename: 'src/static/js/clpbreaker_helpers.js'
  })

  assert.ok(ctx.__factories.length > 0)
  for (const entry of ctx.__factories) {
    assert.ok(
      validChainNames.has(entry.network.toLowerCase()),
      `ClpFactories entry "${entry.name}" uses unknown network "${entry.network}"`
    )
  }
})

test('ascii-table safely aligns strings containing href with or without anchor tags', () => {
  const AsciiTable = require(path.join(rootDir, 'src/js/ascii-table.js'))

  assert.equal(AsciiTable.alignLeft('plain href text', 20), 'plain href text     ')
  assert.equal(AsciiTable.alignRight('plain href text', 20), '     plain href text')
  assert.equal(AsciiTable.alignAuto('plain href text', 20), 'plain href text     ')

  const anchor = '<a target="_blank" href="https://example.com">Link</a>'
  assert.equal(AsciiTable.alignLeft(anchor, 10), anchor + '      ')
  assert.equal(AsciiTable.alignRight(anchor, 10), '      ' + anchor)
})

test('ethers_helper and general_helpers preserve getDlpPool, fix TriCrypto pricing, dao_deposit, chefContract_stake, and auto-reconnect fallback', async () => {
  const ethersHelperSrc = fs.readFileSync(path.join(rootDir, 'src/static/js/ethers_helper.js'), 'utf8')
  const generalHelperSrc = fs.readFileSync(path.join(rootDir, 'src/static/js/general_helpers.js'), 'utf8')

  const alerts = []
  const logNode = { innerHTML: '' }
  const createdIds = []

  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    Error,
    RegExp,
    JSON,
    isNaN,
    ethers,
    window: {
      ethers,
      location: { pathname: '/', search: '' },
      NETWORKS: {},
      addEventListener: () => {},
      appKit: { open: async () => { throw new Error('session expired') } }
    },
    document: {
      getElementById: id => id === 'log' ? logNode : null,
      getElementsByClassName: () => []
    },
    localStorage: {
      getItem: key => key === '@w3m/wallet_id' ? 'metamask' : null,
      removeItem: () => {}
    },
    sessionStorage: { getItem: () => null, removeItem: () => {} },
    alert: msg => alerts.push(msg),
    formatMoney: n => Number(n).toFixed(2),
    clearLocalStorage: () => {},
    ERC20_ABI: [],
    $: selector => ({
      eq: () => ({ show: () => {}, hide: () => {} }),
      show: () => {},
      hide: () => {},
      on: () => { createdIds.push(selector) }
    })
  })
  vm.runInContext(ethersHelperSrc, ctx, { filename: 'src/static/js/ethers_helper.js' })
  const originalGetDlpPool = ctx.getDlpPool
  vm.runInContext(generalHelperSrc, ctx, { filename: 'src/static/js/general_helpers.js' })

  assert.equal(ctx.getDlpPool, originalGetDlpPool, 'general_helpers must not overwrite global getDlpPool')
  assert.equal(typeof ctx.getGeneralDlpPool, 'function')

  // getTriCryptoPrices calculates LP price from TVL and does not clobber with coin[0] price
  const prices = {
    '0xcoin0': { usd: 2000 },
    '0xcoin1': { usd: 1 }
  }
  const pool = {
    address: '0xpool',
    symbol: 'TRI',
    decimals: 18,
    totalSupply: 100 * 1e18,
    staked: 10,
    coins: [
      { address: '0xcoin0', balance: 1 },
      { address: '0xcoin1', balance: 3000 }
    ]
  }
  const tri = ctx.getTriCryptoPrices(prices, pool, 'eth')
  assert.equal(tri.price, 50)
  assert.equal(prices['0xpool'].usd, 50)

  // Existing non-zero cached price must not be clobbered by operator-precedence bug
  prices['0xpool'] = { usd: 99 }
  ctx.getTriCryptoPrices(prices, pool, 'eth')
  assert.equal(prices['0xpool'].usd, 99)

  // dao_deposit with 0 balance calls alert() cleanly (previously threw ReferenceError: alaert)
  alerts.length = 0
  await vm.runInContext(`dao_deposit(
    { YOUR_ADDRESS: '0x0000000000000000000000000000000000000001', provider: { getSigner: () => ({}) } },
    { address: '0x0000000000000000000000000000000000000002' },
    {
      balanceOf: async () => ethers.BigNumber.from(0),
      allowance: async () => ethers.BigNumber.from(0)
    }
  )`, ctx)
  assert.equal(alerts.length, 1)
  assert.match(alerts[0], /no tokens to deposit/i)

  // chefContract_stake must not proceed to deposit when approve rejects
  let depositCalls = 0
  ctx.__testEthersContract = function (addr) {
    if (addr === '0xtoken') {
      return {
        balanceOf: async () => ethers.BigNumber.from('1000000000000000000'),
        allowance: async () => ethers.BigNumber.from(0),
        approve: async () => { throw new Error('user rejected') }
      }
    }
    return {
      deposit: async () => { depositCalls += 1; return { hash: '0x1' } }
    }
  }
  const origContract = ctx.ethers.Contract
  ctx.ethers = { ...ctx.ethers, Contract: ctx.__testEthersContract }
  try {
    await vm.runInContext(`chefContract_stake([], '0xchef', 0, '0xtoken', {
      YOUR_ADDRESS: '0xuser',
      provider: { getSigner: () => ({}), waitForTransaction: async () => ({}) }
    })`, ctx)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(depositCalls, 0, 'deposit must not run after approval rejection')
  } finally {
    ctx.ethers = { ...ctx.ethers, Contract: origContract }
  }

  // showConnectOptions renders manual connect fallback when async auto-reconnect rejects
  logNode.innerHTML = ''
  vm.runInContext('showConnectOptions(() => {})', ctx)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(logNode.innerHTML.includes('[CONNECT WALLET]'), 'manual connect button must render on async auto-reconnect failure')
})

test('views and partials avoid duplicate modals, broken script refs, and 404 vfat-io links', () => {
  const head = fs.readFileSync(path.join(rootDir, 'src/views/partials/head.ejs'), 'utf8')
  assert.ok(!head.includes('partials}/quick'), 'head.ejs must not duplicate quick outside <body>')
  assert.ok(!head.includes('pool_details_modal'), 'head.ejs must not duplicate pool_details_modal outside <body>')

  const notFound = fs.readFileSync(path.join(rootDir, 'src/views/pages/404.ejs'), 'utf8')
  assert.ok(!notFound.includes('homepage'), '404.ejs must not reference nonexistent homepage script')
  assert.ok(notFound.includes('partials}/quick'), '404.ejs must include quick modal inside <body>')
  assert.ok(notFound.indexOf('partials}/quick') > notFound.indexOf('<body>'), '404.ejs quick modal must be inside <body>')

  const coconut = fs.readFileSync(path.join(rootDir, 'src/views/pages/polygon/coconutfinance/index.ejs'), 'utf8')
  assert.ok(coconut.includes("'matic_coconutfinance'"))

  const ducks = fs.readFileSync(path.join(rootDir, 'src/views/pages/bnb/ducks/index.ejs'), 'utf8')
  assert.ok(ducks.includes("'bsc_duck'"))

  const vfatio = fs.readFileSync(path.join(rootDir, 'src/views/pages/vfat-io/index.ejs'), 'utf8')
  assert.ok(!vfatio.includes('/bnb/topaz?api=true'))
  assert.ok(!/\/polygon\/uniswap["?]/.test(vfatio))
  assert.equal((vfatio.match(/<tr><td>NineMM<\/td><td>Base<\/td>/g) || []).length, 1)
})
