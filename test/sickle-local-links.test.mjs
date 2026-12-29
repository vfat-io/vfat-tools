// The shared page helper: which Sickle links a page shows without ?api=true (only what builds locally), and none with the SDK.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'

globalThis.window = globalThis.window ?? globalThis
const { localLinks } = await import('../src/js/sickle/local-links.js')

const CHEF = '0x5e09acf80c0296740ec5d6f643005a4ef8daa694'
const NPM = '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364'
const POOL = '0x00000000000000000000000000000000000000a1'
const pancake = { stakingAddress: CHEF, poolAddress: POOL, nftManagerAddress: NPM, pid: 5, tickSpacing: 10 }
const labels = { exitUnderlying: 'eu', exitToken: 'et', claimUnderlying: 'cu', claimToken: 'ct', rebalance: 'rb', compound: 'cp' }
const range = { tickLower: -10, tickUpper: 10, currentTick: 0 }
const names = links => links.map(l => l.label)

afterEach(() => { delete globalThis.Sickle })

test('without the SDK a locally built position gets every link; with the SDK none (the page keeps its own)', () => {
  assert.deepEqual(names(localLinks(42161, pancake, 1, { labels, range })), ['eu', 'et', 'cu', 'ct', 'rb', 'cp'])
  globalThis.Sickle = {}
  assert.deepEqual(localLinks(42161, pancake, 1, { labels, range }), [])
})

test('positions that do not build locally get nothing: Pancake on Ethereum and Linea, an unknown manager', () => {
  assert.deepEqual(localLinks(1, { ...pancake, stakingAddress: '0x556b9306565093c855aea9ae92a594704c2cd59e' }, 1, { labels, range }), [])
  assert.deepEqual(localLinks(59144, pancake, 1, { labels, range }), [])
  assert.deepEqual(localLinks(42161, { ...pancake, nftManagerAddress: '0x0000000000000000000000000000000000000001' }, 1, { labels, range }), [])
})

test('links follow what the position has: no liquidity, no rewards, no tick range, a closed gauge', () => {
  assert.deepEqual(names(localLinks(42161, pancake, 1, { labels, range, hasLiquidity: false })), ['cu', 'ct', 'cp'])
  assert.deepEqual(names(localLinks(42161, pancake, 1, { labels, range, hasRewards: false })), ['eu', 'et', 'rb'])
  assert.deepEqual(names(localLinks(42161, pancake, 1, { labels })), ['eu', 'et', 'cu', 'ct', 'cp'], 'no range: no rebalance')
  assert.deepEqual(names(localLinks(42161, pancake, 1, { labels, range, closed: true })), ['eu', 'et', 'cu', 'ct'], 'closed: withdraw and claim only')
  assert.deepEqual(names(localLinks(42161, pancake, 1, { labels: { exitUnderlying: 'eu' }, range })), ['eu'], 'only the labels the page gives')
})

test('the gauge gates reach the links: staked Aerodrome 0x8279 and Velodrome 0x416b/0xf7f8, not the new Aerodrome manager', () => {
  const gauge = (nftManagerAddress) => ({ stakingAddress: '0x0000000000000000000000000000000000000b1', poolAddress: POOL, nftManagerAddress, tickSpacing: 100 })
  assert.equal(localLinks(8453, gauge('0x827922686190790b37229fd06084350e74485b72'), 1, { labels, range }).length, 6)
  assert.equal(localLinks(10, gauge('0x416b433906b1b72fa758e166e239c43d68dc6f29'), 1, { labels, range }).length, 6)
  assert.equal(localLinks(10, gauge('0xf7f8ccce99ca2896ec75d3a399d152db96808399'), 1, { labels, range }).length, 6)
  assert.equal(localLinks(8453, gauge('0xe1f8cd9ac4e4a65f54f38a5cdafca44f6dd68b53'), 1, { labels, range }).length, 0)
})

test('Shadow positions get the local links (the gauge of the pool decides on chain)', () => {
  const shadow = { stakingAddress: POOL, poolAddress: POOL, nftManagerAddress: '0x12e66c8f215ddd5d48d150c8f46ad0c6fb0f4406', tickSpacing: 5 }
  assert.deepEqual(names(localLinks(146, shadow, 1, { labels, range })), ['eu', 'et', 'cu', 'ct', 'rb', 'cp'])
})
