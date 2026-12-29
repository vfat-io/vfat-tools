import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { ethers } from 'ethers'
import { formatEstimatedAmount } from '../src/js/estimated_amount.mjs'
import * as fablesRanges from '../src/js/fables_ranges.mjs'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

function loadScriptInVm (relPath, sandboxExtras = {}) {
  const source = fs.readFileSync(path.join(rootDir, relPath), 'utf8')
  const context = vm.createContext({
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
    BigInt,
    Error,
    TypeError,
    RegExp,
    JSON,
    URLSearchParams,
    ethers,
    ...sandboxExtras
  })
  vm.runInContext(source, context, { filename: relPath })
  return context
}

test('vfio_aero_tokens escapes HTML, paginates chain-tokens without looping, and enforces probe timeouts', async () => {
  const printed = []
  const requests = []
  const $ = Object.assign(() => {}, {
    ajax: async ({ url }) => {
      requests.push(url)
      const parsed = new URL(url)
      const page = Number(parsed.searchParams.get('page'))
      if (parsed.searchParams.get('chainId') === '8453') {
        if (page === 1) {
          return Array.from({ length: 999 }, (_, i) => ({
            address: ethers.utils.getAddress(ethers.utils.hexZeroPad(ethers.utils.hexlify(i + 1), 20))
          }))
        }
        if (page === 2) {
          return [
            { address: ethers.utils.getAddress(ethers.utils.hexZeroPad(ethers.utils.hexlify(1000), 20)) },
            { address: ethers.utils.getAddress(ethers.utils.hexZeroPad(ethers.utils.hexlify(1001), 20)) }
          ]
        }
        return []
      }
      // Simulate server ignoring page parameter (repeats identical page)
      return Array.from({ length: 999 }, (_, i) => ({
        address: ethers.utils.getAddress(ethers.utils.hexZeroPad(ethers.utils.hexlify(i + 1), 20))
      }))
    }
  })

  const ctx = loadScriptInVm('src/static/js/vfio_aero_tokens.js', {
    $,
    _print: msg => printed.push(msg),
    hideLoading: () => {}
  })

  assert.equal(ctx.escapeHtml('<img src=x onerror="alert(\'xss\')">&'), '&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;&amp;')

  const paginated = await ctx.fetchAllChainTokenAddresses(8453)
  assert.equal(paginated.length, 1001)
  assert.equal(requests.filter(u => u.includes('chainId=8453')).length, 2)

  const capped = await ctx.fetchAllChainTokenAddresses(10)
  assert.equal(capped.length, 999)
  assert.equal(requests.filter(u => u.includes('chainId=10')).length, 2)

  printed.length = 0
  const t0 = '0x0000000000000000000000000000000000000001'
  const t1 = '0x0000000000000000000000000000000000000002'
  ctx.printPool(
    { pool: '0x0000000000000000000000000000000000000003', gauge: '0x0000000000000000000000000000000000000004', token0: t0, token1: t1, poolType: '<svg/onload=alert(1)>' },
    'CL',
    { [t0]: { symbol: '<b>BAD</b>', decimals: 18 }, [t1]: { symbol: 'USDC', decimals: 6 } },
    [],
    8453
  )
  const joined = printed.join('\n')
  assert.ok(!joined.includes('<b>BAD</b>'))
  assert.ok(!joined.includes('<svg/onload=alert(1)>'))
  assert.ok(joined.includes('&lt;b&gt;BAD&lt;/b&gt;'))
  assert.ok(joined.includes('&lt;svg/onload=alert(1)&gt;'))

  await assert.rejects(
    ctx.withTimeout(new Promise(() => {}), 25, 'RPC probe'),
    /RPC probe timed out/
  )
})

test('base_aerodrome_new chunks multicalls, escapes HTML, and preflights stake/withdraw safely', async () => {
  const printed = []
  let loadingCount = 0
  let reloaded = 0

  const fakeContracts = {}
  const fakeEthers = {
    constants: ethers.constants,
    Contract: function (addr) {
      return fakeContracts[addr.toLowerCase()]
    }
  }

  const ctx = loadScriptInVm('src/static/js/base_aerodrome_new.js', {
    $: () => {},
    console: { ...console, warn: () => {} },
    ethers: fakeEthers,
    ethcall: {
      Contract: function (addr) {
        return {
          allPoolsLength: () => ({ target: addr, op: 'len' }),
          allPools: idx => ({ target: addr, op: 'pool', idx }),
          gauge: () => ({ target: addr, op: 'gauge' })
        }
      }
    },
    window: { location: { reload: () => { reloaded += 1 } } },
    _print: msg => printed.push(msg),
    showLoading: () => { loadingCount += 1 },
    hideLoading: () => { loadingCount -= 1 }
  })

  assert.equal(ctx.escapeAeroHtml('<script>x</script>'), '&lt;script&gt;x&lt;/script&gt;')

  const chunkSizes = []
  const chunked = await ctx.tryAllChunked({
    tryAll: async calls => {
      chunkSizes.push(calls.length)
      return calls.map(c => c * 2)
    }
  }, Array.from({ length: 450 }, (_, i) => i), 200)
  assert.deepEqual(chunkSizes, [200, 200, 50])
  assert.equal(chunked.length, 450)
  assert.equal(chunked[449], 898)

  // The scan surfaces RPC errors safely and continues with any known pools.
  const emptyPools = await ctx.loadCurrentClPools({
    ethcallProvider: { tryAll: async () => { throw new Error('<img onerror=1>') } }
  })
  assert.deepEqual(Array.from(emptyPools), [])
  assert.match(printed.pop(), /staked NFTs may be missing.*&lt;img onerror=1&gt;/)

  const loadPools = async (...responses) => ctx.loadCurrentClPools({
    ethcallProvider: { tryAll: async () => responses.shift() }
  })
  assert.equal((await loadPools([null])).length, 0)
  assert.match(printed.pop(), /staked NFTs may be missing.*pool count/)
  assert.equal((await loadPools([0])).length, 0)
  assert.equal(printed.length, 0)

  const pool = '0x0000000000000000000000000000000000000001'
  const gauge = '0x0000000000000000000000000000000000000002'
  for (const [addresses, gauges] of [
    [[pool, null], [gauge]],
    [[pool, pool], [gauge, null]],
    [[pool, pool], [gauge]]
  ]) {
    const loaded = await loadPools([2], addresses, gauges)
    assert.deepEqual(Array.from(loaded, row => [row.lpToken, row.gauge]), [[pool, gauge]])
    assert.match(printed.pop(), /staked NFTs may be missing.*reads failed/)
    assert.equal(printed.length, 0)
  }
  assert.equal((await loadPools([1], [pool], [ethers.constants.AddressZero])).length, 0)
  assert.equal(printed.length, 0)

  // clContract_stake approves when unapproved, preflights, omits hardcoded gasLimit, reloads, and hides loading
  const gaugeAddr = '0x00000000000000000000000000000000000000aa'
  const managerAddr = '0x00000000000000000000000000000000000000bb'
  const calls = []
  fakeContracts[managerAddr] = {
    getApproved: async () => ethers.constants.AddressZero,
    isApprovedForAll: async () => false,
    callStatic: {
      approve: async (to, id) => { calls.push(['callStatic.approve', to, id]) }
    },
    approve: async (to, id) => { calls.push(['approve', to, id]); return { hash: '0xapprove' } }
  }
  fakeContracts[gaugeAddr] = {
    callStatic: {
      deposit: async id => { calls.push(['callStatic.deposit', id]) },
      withdraw: async () => { throw new Error('<img onerror=1>') }
    },
    deposit: async (...args) => { calls.push(['deposit', ...args]); return { hash: '0xdeposit' } },
    withdraw: async (...args) => { calls.push(['withdraw', ...args]); return { hash: '0xwithdraw' } }
  }

  const fakeApp = {
    YOUR_ADDRESS: '0x00000000000000000000000000000000000000cc',
    provider: {
      getSigner: () => ({}),
      waitForTransaction: async hash => { calls.push(['wait', hash]) }
    }
  }

  await vm.runInContext(
    `clContract_stake(${JSON.stringify(gaugeAddr)}, 42, fakeApp, ${JSON.stringify(managerAddr)})`,
    Object.assign(ctx, { fakeApp })
  )
  assert.deepEqual(calls, [
    ['callStatic.approve', gaugeAddr, 42],
    ['approve', gaugeAddr, 42],
    ['wait', '0xapprove'],
    ['callStatic.deposit', 42],
    ['deposit', 42],
    ['wait', '0xdeposit']
  ])
  assert.equal(reloaded, 1)
  assert.equal(loadingCount, 0)

  // clContract_withdraw escapes revert error and still clears loading indicator
  printed.length = 0
  await vm.runInContext(
    `clContract_withdraw(${JSON.stringify(gaugeAddr)}, 42, fakeApp)`,
    ctx
  )
  assert.equal(loadingCount, 0)
  assert.equal(printed.length, 1)
  assert.ok(printed[0].includes('&lt;img onerror=1&gt;'))
  assert.ok(!printed[0].includes('<img onerror=1>'))
})

test('robinhood_ripe formats max inputs without grouping commas and retries transient RPC failures', async () => {
  const source = fs.readFileSync(path.join(rootDir, 'src/js/robinhood_ripe.js'), 'utf8')
  const unwrapped = source
    .replace(/^\s*\/\*[\s\S]*?\*\/\s*\(function\s*\(\)\s*\{/, '')
    .replace(/main\(\)\.catch[\s\S]*$/, '')

  let fetchCalls = 0
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    Promise,
    BigInt,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    Error,
    TypeError,
    RegExp,
    Math,
    Date,
    JSON,
    document: { addEventListener: () => {} },
    window: {},
    fetch: async (_url, opts) => {
      fetchCalls += 1
      assert.ok(opts.signal, 'expected AbortSignal on RPC fetch')
      if (fetchCalls === 1) {
        return { ok: false, status: 503, json: async () => ({}) }
      }
      return { ok: true, status: 200, json: async () => ({ result: '0x1237' }) }
    }
  })
  vm.runInContext(unwrapped, ctx, { filename: 'src/js/robinhood_ripe.js' })

  const big = 12345678901234567890123n
  const formatted = ctx.formatInputAmount(big, 18)
  assert.equal(formatted, '12345.678901234567890123')
  assert.ok(!formatted.includes(','))
  assert.equal(ctx.parseAmount(formatted, 18), big)
  assert.equal(ctx.formatInputAmount(5000n, 0), '5000')
  assert.equal(ctx.parseAmount(ctx.formatInputAmount(5000n, 0), 0), 5000n)

  const chainId = await ctx.rpcRequest('eth_chainId', [])
  assert.equal(chainId, '0x1237')
  assert.equal(fetchCalls, 2)
})

test('robinhood_tetravault when() handles out-of-range lock sentinels and passive restore avoids eth_requestAccounts', async () => {
  const source = fs.readFileSync(path.join(rootDir, 'src/js/robinhood_tetravault.js'), 'utf8')
  const instrumented = source.replace(
    'return { start: start, fatal: fatal }',
    'return { start: start, fatal: fatal, when: when, restoreWallet: restoreWallet, guard: guard, state: state }'
  )

  const walletRequests = []
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    Promise,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Error,
    isFinite,
    require: id => {
      if (id === 'ethers') return { ethers }
      throw new Error('Unexpected require: ' + id)
    },
    document: {
      addEventListener: () => {},
      getElementById: () => null,
      createElement: () => ({ appendChild: () => {}, addEventListener: () => {} })
    },
    location: { reload: () => {} },
    window: {
      ethereum: {
        request: async ({ method }) => {
          walletRequests.push(method)
          if (method === 'eth_accounts') return []
          if (method === 'eth_chainId') return '0x1'
          return null
        }
      }
    }
  })
  vm.runInContext(instrumented, ctx, { filename: 'src/js/robinhood_tetravault.js' })
  const tetra = vm.runInContext('Tetra', ctx)

  assert.equal(tetra.when(0), '—')
  assert.equal(tetra.when(-1), '—')
  assert.equal(tetra.when(NaN), '—')
  assert.equal(tetra.when(Number.MAX_SAFE_INTEGER), '—')
  assert.equal(tetra.when(1700000000), '2023-11-14 22:13 UTC')

  await tetra.restoreWallet()
  assert.deepEqual(walletRequests, ['eth_accounts'])

  // guard blocks transactions when wallet is on the wrong chain before calling preflight or send
  let preflightCalled = false
  let sendCalled = false
  tetra.state.signer = {}
  const ok = await tetra.guard(
    'Staking',
    async () => { preflightCalled = true },
    async () => { sendCalled = true }
  )
  assert.equal(ok, false)
  assert.equal(preflightCalled, false)
  assert.equal(sendCalled, false)
  assert.match(tetra.state.message, /Switch wallet to Robinhood Chain/)
})

test('arc_uniswap floatAmount avoids scientific notation and actionRange clamps near maxTick', () => {
  const source = fs.readFileSync(path.join(rootDir, 'src/js/arc_uniswap.js'), 'utf8')
  const instrumented = source.replace(/^import .*$/gm, '').replace(
    'return { start, fatal }',
    'return { start, fatal, floatAmount, bigFloor, actionRange, state }'
  )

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
    Map,
    Set,
    BigInt,
    Error,
    RegExp,
    JSON,
    formatEstimatedAmount,
    require: id => {
      if (id === 'ethers') return { ethers }
      throw new Error('Unexpected require: ' + id)
    },
    document: { addEventListener: () => {} },
    window: { setTimeout, clearTimeout }
  })
  vm.runInContext(instrumented, ctx, { filename: 'src/js/arc_uniswap.js' })
  const page = vm.runInContext('UniswapPage', ctx)

  assert.equal(page.floatAmount(1e17, 18), '0.1')
  assert.equal(page.floatAmount(1.23456789012345678e17, 18), '0.12345679')
  assert.equal(page.floatAmount(1, 18), '0.000000000000000001')
  assert.equal(page.floatAmount(1234567.1, 6), '1.234567')
  assert.equal(page.floatAmount(100000, 6), '0.1')
  assert.equal(page.floatAmount(0.1, 6), '')
  assert.equal(page.floatAmount(10, 0), '10')
  const tiny = page.floatAmount(1e11, 18) // 1e-7
  assert.equal(tiny, '0.0000001')
  assert.ok(!/e/i.test(tiny))
  const huge = page.floatAmount(1e24, 0)
  assert.match(huge, /^\d+$/)
  assert.ok(!/e/i.test(huge))
  assert.equal(page.floatAmount(1e21, 0), BigInt(1e21).toString())
  assert.equal(page.bigFloor(NaN).toString(), '0')
  assert.equal(page.bigFloor(-5).toString(), '0')
  assert.equal(page.bigFloor(123.9).toString(), '123')

  const t0 = '0x0000000000000000000000000000000000000001'
  const t1 = '0x0000000000000000000000000000000000000002'
  page.state.tokens.set(t0, { address: t0, symbol: 'A', decimals: 18 })
  page.state.tokens.set(t1, { address: t1, symbol: 'B', decimals: 18 })
  page.state.action = {
    pool: { token0: t0, token1: t1, tickSpacing: 60 },
    priceLow: '1e100',
    priceHigh: '1e101'
  }
  const [low, high] = page.actionRange()
  assert.ok(low < high)
  assert.ok(high <= Math.floor(887272 / 60) * 60)
  assert.equal(low % 60, 0)
  assert.equal(high % 60, 0)
})

const walletPages = [
  ['aero', 'AeroPage'],
  ['arc_uniswap', 'UniswapPage'],
  ['arc_uniswap_v4', 'UniswapV4Page'],
  ['robinhood_equilibra', 'EquilibraPage'],
  ['robinhood_fables', 'FablesPage'],
  ['robinhood_giga', 'GigaPage'],
  ['robinhood_mcdao', 'McDaoPage'],
  ['robinhood_morpho', 'MorphoPage', 'adoptWallet'],
  ['robinhood_ramses', 'RamsesPage'],
  ['robinhood_semi', 'Semi', 'adoptWallet'],
  ['robinhood_stonkpress', 'StonkPressPage'],
  ['robinhood_up33', 'Up33', 'adoptWallet'],
  ['threejane', 'ThreeJanePage']
]

function mockWallet (account, chainId) {
  const provider = new EventEmitter()
  provider.accounts = [account]
  provider.chainId = chainId
  provider.request = async ({ method }) => {
    if (method === 'eth_accounts') return provider.accounts
    if (method === 'eth_chainId') return provider.chainId
    throw new Error('Unexpected wallet request: ' + method)
  }
  return provider
}

for (const [file, pageName, adopt = 'adopt'] of walletPages) {
  test(`${file} keeps the active provider, account and chain when wallets switch`, async () => {
    const source = fs.readFileSync(path.join(rootDir, `src/js/${file}.js`), 'utf8')
    const instrumented = source.replace(/^import .*$/gm, '').replace(/^  return \{ start.*$/m, `
      render = () => {}
      if (typeof renderPositions === 'function') renderPositions = () => {}
      if (typeof hydrateWallet === 'function') hydrateWallet = async () => {}
      if (typeof readPosition === 'function') readPosition = async () => null
      return { state, adopt: ${adopt} }
    `)
    const document = { addEventListener: () => {}, getElementById: () => null }
    const page = vm.runInNewContext(`${instrumented}\n${pageName}`, {
      console,
      document,
      window: { location: { pathname: '/base/aero/', search: '' } },
      getSickleChain: () => null,
      require: id => id === './fables_ranges.mjs' ? fablesRanges : id.startsWith('./') ? require('../src/js/' + id.slice(2)) : require(id),
      ...require('../src/js/giga_cl.js')
    }, { filename: `src/js/${file}.js` })

    const first = mockWallet('0x0000000000000000000000000000000000000001', '0x2')
    const second = mockWallet('0x0000000000000000000000000000000000000002', '0x3')
    const adoptProvider = provider => page.adopt(provider, provider.accounts, provider.chainId)
    await adoptProvider(first)
    const [staleAccountChange] = first.listeners('accountsChanged')
    const [staleChainChange] = first.listeners('chainChanged')
    await adoptProvider(second)

    // Invoke retained callbacks even if the implementation detached them.
    staleAccountChange(first.accounts)
    staleChainChange(first.chainId)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(page.state.eip1193, second)
    assert.equal(page.state.account, second.accounts[0])
    assert.equal(page.state.walletChain, second.chainId)

    second.accounts = ['0x0000000000000000000000000000000000000003']
    second.emit('accountsChanged', second.accounts)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(page.state.account, second.accounts[0])
    second.chainId = '0x4'
    second.emit('chainChanged', second.chainId)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(page.state.walletChain, second.chainId)

    await adoptProvider(first)
    assert.equal(first.listenerCount('accountsChanged'), 1)
    assert.equal(first.listenerCount('chainChanged'), 1)
    first.accounts = []
    first.emit('accountsChanged', first.accounts)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(page.state.eip1193, first)
    assert.equal(page.state.account, null)
  })
}

test('aero refreshApprovals tracks duplicate token symbols via data-approve-side and button catches sync throws', async () => {
  const source = fs.readFileSync(path.join(rootDir, 'src/js/aero.js'), 'utf8')
  const stripped = source
    .replace(/^import .*$/gm, '')
    .replace(
      'return { start, fatal }',
      'return { start, fatal, refreshApprovals, button, state }'
    )

  const btn0 = { dataset: { approveSide: '0' }, disabled: false, textContent: '[ approve USDC ]' }
  const btn1 = { dataset: { approveSide: '1' }, disabled: false, textContent: '[ approve USDC ]' }
  const fakeRow = {
    querySelectorAll: selector => selector === 'button[data-approve-side]' ? [btn0, btn1] : []
  }
  const listeners = new Map()
  const makeNode = tag => ({
    tag,
    dataset: {},
    disabled: false,
    textContent: '',
    addEventListener: (ev, cb) => listeners.set(ev, cb)
  })

  const statusNode = { hidden: true, textContent: '', dataset: {} }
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
    Map,
    Set,
    BigInt,
    Error,
    RegExp,
    JSON,
    formatEstimatedAmount,
    resolveAeroRewardToken: async () => null,
    clRewards: new ethers.utils.Interface(['function earned(address,uint256[]) view returns (uint256)']),
    encodeClaimEmissions: () => '0x',
    getSickleChain: () => null,
    require: id => {
      if (id === 'ethers') return { ethers }
      throw new Error('Unexpected require: ' + id)
    },
    document: {
      addEventListener: () => {},
      getElementById: id => id === 'aero-status' ? statusNode : null,
      createElement: makeNode,
      querySelector: selector => selector === '#aero-action-content .aero-dialog-actions' ? fakeRow : null
    },
    window: { setTimeout, clearTimeout, location: { pathname: '/base/aero/', search: '' } }
  })
  vm.runInContext(stripped, ctx, { filename: 'src/js/aero.js' })
  const aero = vm.runInContext('AeroPage', ctx)

  const t0 = '0x0000000000000000000000000000000000000001'
  const t1 = '0x0000000000000000000000000000000000000002'
  aero.state.tokens.set(t0, { address: t0, symbol: 'USDC', decimals: 6 })
  aero.state.tokens.set(t1, { address: t1, symbol: 'USDC', decimals: 6 })
  aero.state.action = {
    kind: 'mint',
    pool: { kind: 'cl', token0: t0, token1: t1, tickSpacing: 1 },
    amount0: '10',
    amount1: '10',
    slippage: '0.5',
    tickLower: '-10',
    tickUpper: '10'
  }
  aero.state.actionInfo = {
    balance0: ethers.utils.parseUnits('100', 6),
    balance1: ethers.utils.parseUnits('100', 6),
    allowance0: ethers.utils.parseUnits('100', 6), // token0 already approved
    allowance1: ethers.constants.Zero // token1 still needs approval
  }

  aero.refreshApprovals()
  assert.equal(btn0.disabled, true, 'side 0 is already approved')
  assert.equal(btn1.disabled, false, 'side 1 still needs approval even with identical symbol')

  // button() must catch synchronous throws inside the click handler instead of throwing uncaught
  aero.button('test', () => { throw new Error('sync boom') })
  listeners.get('click')()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(aero.state.status, 'sync boom')
  assert.equal(statusNode.dataset.kind, 'error')
})
