import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { ethers } from 'ethers'
import * as fablesRanges from '../src/js/fables_ranges.mjs'

// Runs src/js/robinhood_fables.js against a minimal DOM with its range,
// fee and multicall reads replaced, to check what the page shows when some
// of those reads fail.
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(rootDir, 'src/js/robinhood_fables.js'), 'utf8')
const exposed = source.replace(/^ {2}return \{ start, fatal \}$/m, '  return { start, fatal, state, loadRanges, loadPositions, loadFees, setBatch: f => { batch = f } }')

const usdg = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'
const other = '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC'
const hookA = '0x06a889870C8f83640D6816319f72e2aA579b6080'
const hookB = '0x08E52564Bad99E05a694b4809F397edcA417A080'
const account = '0x00000000000000000000000000000000000000a1'

class Node {
  constructor (tag) { this.tag = tag; this.children = []; this.dataset = {}; this.hidden = false; this.text = ''; this.className = '' }
  get textContent () { return this.text + this.children.map(child => child.textContent).join('') }
  set textContent (value) { this.text = String(value); this.children = [] }
  appendChild (child) { this.children.push(child); return child }
  addEventListener () {}
}

function loadPage ({ discovered, fees }) {
  const nodes = new Map()
  const document = {
    addEventListener () {},
    getElementById (id) { if (!nodes.has(id)) nodes.set(id, new Node('div')); return nodes.get(id) },
    createElement: tag => new Node(tag)
  }
  const store = new Map()
  const window = { localStorage: { getItem: key => store.get(key) || null, setItem: (key, value) => store.set(key, value) }, setInterval: () => 0, clearInterval () {} }
  const fables = Object.assign({}, fablesRanges, {
    discoverRanges: async () => ({ pools: discovered(), checkpoint: null }),
    loadFees: async () => fees()
  })
  const page = vm.runInNewContext(exposed + '\nFablesPage', {
    console: { log () {}, warn () {}, error () {} },
    document,
    window,
    require: id => id === 'ethers' ? { ethers } : id === './fables_ranges.mjs' ? fables : id === './robinhood_fables_ranges.js' ? { block: 0, pools: {} } : null
  })
  const state = page.state
  state.tokens = new Map([[usdg.toLowerCase(), { address: usdg, symbol: 'USDG', decimals: 6 }], [other.toLowerCase(), { address: other, symbol: 'X', decimals: 18 }]])
  state.head = 2000; state.headHash = '0x' + '11'.repeat(32); state.feeFrom = 1000
  const pool = (hook, salt) => ({
    id: ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(['address', 'uint256'], [hook, salt])),
    hook, token0: usdg, token1: other, tickSpacing: 10,
    ranges: [], liquidity: null, sqrtPrice: 1e6, tick: 276324,
    amounts: [NaN, NaN], tvl: NaN, fee0: 0, fee1: 0, feeReady: false, feeUsd: NaN, apr: NaN,
    maxFee: null, floorFee: null, paused: false, ready: false, session: null, openSec: null, closeSec: null
  })
  return { page, state, nodes, pool, status: () => state.status, summary: () => nodes.get('fables-summary').textContent }
}

const range = (poolId, tickLower, tickUpper, liquidity) => ({ id: fablesRanges.rangeId(poolId, tickLower, tickUpper), tickLower, tickUpper, liquidity: ethers.BigNumber.from(liquidity) })
const feeTotals = entries => new Map(entries.map(([poolId, raw0, raw1]) => [poolId.toLowerCase(), { raw0: ethers.BigNumber.from(raw0), raw1: ethers.BigNumber.from(raw1) }]))

test('a pool whose ranges could not be read stays reported after the wallet and fee reads', async () => {
  let a
  const view = loadPage({
    discovered: () => new Map([[a.id.toLowerCase(), { ok: false, error: new Error('Failed to fetch'), ranges: [] }]]),
    fees: () => new Map()
  })
  a = view.pool(hookA, 1)
  view.state.pools = [a]
  view.page.setBatch(async calls => calls.map(() => null))
  await view.page.loadRanges()
  assert.equal(view.status(), '1 of 1 pools could not be read.')
  view.state.account = account; view.state.walletChain = '0x1237'
  await view.page.loadPositions()
  await view.page.loadFees()
  assert.equal(view.status(), '1 of 1 pools could not be read. Wallet ranges in 1 pool could not be read.')
  assert.match(view.summary(), /fees — \/ 7d/)
})

test('failed wallet subcalls are reported, read positions stay, and unknown owed fees are not shown as zero', async () => {
  let a, b
  let fees = () => feeTotals([[a.id, 2000000, 0]])
  const view = loadPage({
    discovered: () => new Map([
      [a.id.toLowerCase(), { ok: true, error: null, ranges: [range(a.id, 270000, 280000, 10n ** 15n)] }],
      [b.id.toLowerCase(), { ok: true, error: null, ranges: [range(b.id, 270000, 280000, 10n ** 15n)] }]
    ]),
    fees: () => fees()
  })
  a = view.pool(hookA, 1); b = view.pool(hookB, 2)
  view.state.pools = [a, b]
  await view.page.loadRanges()
  assert.equal(view.status(), '')
  view.state.account = account; view.state.walletChain = '0x1237'
  // The balance read for pool B and the staking read for pool A fail.
  view.page.setBatch(async calls => calls.map(call => call.method === 'balanceOf' && call.target === hookA ? ethers.BigNumber.from(5000) : null))
  await view.page.loadPositions()
  assert.equal(view.state.positions.length, 1)
  assert.equal(view.state.positions[0].pool, a)
  assert.equal(view.state.positions[0].owed0, null)
  const row = view.nodes.get('fables-positions').children[0].children[1].children[0]
  assert.equal(row.children[6].textContent, '—')
  assert.equal(view.status(), 'Wallet ranges in 1 pool could not be read.')

  // Fees: pool B's hook fails, so the total is labelled with its coverage.
  await view.page.loadFees()
  assert.equal(view.status(), 'Wallet ranges in 1 pool could not be read. Fees for 1 of 2 pools could not be read.')
  assert.match(view.summary(), /2\/2 pools priced · fees \$2\.00 \(1\/2 pools\) \/ 7d/)
  // Every fee read failing leaves the total unknown, not $0.
  fees = () => new Map()
  await view.page.loadFees()
  assert.match(view.summary(), /fees — \/ 7d/)
  // A genuine zero is still shown as zero, and the fee notice clears.
  fees = () => feeTotals([[a.id, 0, 0], [b.id, 0, 0]])
  await view.page.loadFees()
  assert.match(view.summary(), /fees \$0 \/ 7d/)
  assert.equal(view.status(), 'Wallet ranges in 1 pool could not be read.')

  // A later complete wallet read clears its notice and shows owed fees.
  const owed = { staked: 0, owed0: ethers.BigNumber.from(1500000), owed1: ethers.BigNumber.from(0) }
  view.page.setBatch(async calls => calls.map(call => call.method === 'balanceOf' ? (call.target === hookA ? ethers.BigNumber.from(5000) : ethers.constants.Zero) : owed))
  await view.page.loadPositions()
  assert.equal(view.status(), '')
  const refreshed = view.nodes.get('fables-positions').children[0].children[1].children[0]
  assert.equal(refreshed.children[6].textContent, '1.5 USDG\n0 X')
})
