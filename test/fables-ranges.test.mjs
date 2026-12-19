import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { ethers } from 'ethers'
import * as fables from '../src/js/fables_ranges.mjs'

const require = createRequire(import.meta.url)
const checkpoint = require('../src/js/robinhood_fables_ranges.js')

const coder = ethers.utils.defaultAbiCoder
const two128 = ethers.BigNumber.from(2).pow(128)
const hookA = '0x06a889870C8f83640D6816319f72e2aA579b6080'
const hookB = '0x08E52564Bad99E05a694b4809F397edcA417A080'
const positionManager = '0x58daec3116aae6D93017bAAea7749052E8a04fA7'
const token0 = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'
const token1 = '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC'

function poolKey (hook, tickSpacing) {
  return { currency0: token0, currency1: token1, fee: 0x800000, tickSpacing, hooks: hook }
}
function poolFor (hook, tickSpacing) {
  const key = poolKey(hook, tickSpacing)
  return { id: fables.poolIdOf(key), hook, tickSpacing, key }
}

// A PoolManager whose storage follows Uniswap v4's layout, so the helpers are
// exercised against slots computed independently of fables_ranges.mjs.
function manager () {
  const words = new Map()
  const word = slot => ethers.BigNumber.from(words.get(slot) || ethers.constants.HashZero)
  const set = (slot, value) => words.set(slot, ethers.utils.hexZeroPad(ethers.BigNumber.from(value).toHexString(), 32))
  function base (poolId) { return ethers.BigNumber.from(ethers.utils.keccak256(coder.encode(['bytes32', 'uint256'], [poolId, 6]))) }
  function touchTick (pool, tick, gross, net) {
    const state = base(pool.id)
    const tickKey = ethers.utils.keccak256(coder.encode(['int24', 'uint256'], [tick, state.add(4)]))
    const old = word(tickKey)
    let oldNet = old.div(two128); if (oldNet.gte(two128.div(2))) oldNet = oldNet.sub(two128)
    const nextGross = old.mod(two128).add(gross); const nextNet = oldNet.add(net)
    set(tickKey, nextNet.lt(0) ? nextNet.add(two128).mul(two128).add(nextGross) : nextNet.mul(two128).add(nextGross))
    const compressed = Math.floor(tick / pool.tickSpacing)
    const bitmapKey = ethers.utils.keccak256(coder.encode(['int16', 'uint256'], [compressed >> 8, state.add(5)]))
    set(bitmapKey, word(bitmapKey).or(ethers.BigNumber.from(1).shl(((compressed % 256) + 256) % 256)))
  }
  return {
    words,
    // owner/salt as v4 keys them: Fables hooks use salt 0, the position manager a token id.
    add (pool, owner, tickLower, tickUpper, liquidity, salt) {
      const state = base(pool.id)
      const key = ethers.utils.solidityKeccak256(['address', 'int24', 'int24', 'bytes32'], [owner, tickLower, tickUpper, ethers.utils.hexZeroPad(ethers.BigNumber.from(salt || 0).toHexString(), 32)])
      const slot = ethers.utils.keccak256(coder.encode(['bytes32', 'uint256'], [key, state.add(6)]))
      set(slot, word(slot).add(liquidity))
      touchTick(pool, tickLower, liquidity, liquidity)
      touchTick(pool, tickUpper, liquidity, -liquidity)
    },
    reads: 0,
    async extsload (slots) { this.reads += slots.length; return slots.map(slot => words.get(slot) || ethers.constants.HashZero) }
  }
}

// Block hashes of a test chain; a replaced block gets another hash.
const hashOf = (number, fork) => ethers.utils.keccak256(coder.encode(['uint256', 'uint256'], [number, fork || 0]))
const at = number => ({ number, hash: hashOf(number) })

function depositLog (hook, poolId, tickLower, tickUpper, blockNumber) {
  return { address: hook, blockNumber, data: '0x', topics: [fables.depositedTopic, ethers.utils.hexZeroPad('0x01', 32), fables.rangeId(poolId, tickLower, tickUpper)] }
}

function limitError (message) {
  // How ethers v5 wraps a JSON-RPC error answer.
  const inner = Object.assign(new Error(message), { code: -32602 })
  return Object.assign(new Error('processing response error'), { code: 'SERVER_ERROR', error: inner, body: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message } }) })
}

test('range ids, pool ids and slots follow the contracts', () => {
  const pool = poolFor(hookA, 10)
  assert.equal(pool.id, ethers.utils.keccak256(coder.encode(['address', 'address', 'uint24', 'int24', 'address'], [token0, token1, 0x800000, 10, hookA])).toLowerCase())
  assert.equal(fables.rangeId(pool.id, -60, 120), ethers.utils.keccak256(ethers.utils.concat([pool.id, coder.encode(['int24'], [-60]), coder.encode(['int24'], [120])])).toLowerCase())
  assert.deepEqual(fables.wordTicks('0x05', -1, 10), [-2560, -2540])
  assert.deepEqual(fables.wordTicks(ethers.BigNumber.from(1).shl(255), 2, 1), [767])
  assert.equal(fables.bitmapWords(10).length, 694)
  assert.equal(fables.bitmapWords(1).length, 6932)
  const masses = fables.tickMasses(ethers.BigNumber.from(2).pow(128).sub(5).mul(two128).add(15))
  assert.equal(masses.lower.toString(), '5')
  assert.equal(masses.upper.toString(), '10')
})

test('exhaustive search finds every hook range among shared ticks and other owners', async () => {
  const pool = poolFor(hookA, 10)
  const pm = manager()
  const hookRanges = [[-100, 100, 500], [-100, 200, 700], [-50, 100, 500], [0, 300, 900], [-100, 300, 900], [200, 400, 3]]
  hookRanges.forEach(range => pm.add(pool, hookA, range[0], range[1], range[2]))
  // Third-party positions on the same and other ticks are not Fables ranges.
  pm.add(pool, positionManager, -100, 100, 500, 7)
  pm.add(pool, positionManager, -200, 400, 1234, 8)
  pm.add(pool, positionManager, 100, 300, 42, 9)
  const found = await fables.exhaustiveRanges({ pool, extsload: slots => pm.extsload(slots) })
  assert.deepEqual(found.map(range => [range.tickLower, range.tickUpper, Number(range.liquidity)]), hookRanges.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]))
  await assert.rejects(fables.exhaustiveRanges({ pool, extsload: slots => pm.extsload(slots), budget: 2 }), /exceeds 2 reads/)
  assert.deepEqual(await fables.exhaustiveRanges({ pool: poolFor(hookB, 10), extsload: slots => pm.extsload(slots) }), [])
})

test('a pool too large to search is given up on without pairing every tick', async () => {
  const pool = poolFor(hookA, 10)
  const pm = manager()
  // 2,000 other positions, every lower tick below every upper tick: four
  // million possible pairs, none of them a Fables range.
  for (let index = 0; index < 2000; index += 1) pm.add(pool, positionManager, -40000 + index * 10, 20000 + index * 10, 1000 + index, index + 1)
  const tickReads = pm.reads
  const started = Date.now()
  await assert.rejects(fables.exhaustiveRanges({ pool, extsload: slots => pm.extsload(slots), budget: 2500 }), /exceeds 2500 reads/)
  assert.ok(Date.now() - started < 3000)
  assert.ok(pm.reads - tickReads <= fables.bitmapWords(10).length + 4000 + 2500)
})

test('log reads stay within one address, one topic and 10,000,000 blocks, and split on refusals', async () => {
  const filters = []
  const getLogs = async filter => {
    filters.push(filter)
    if (filter.toBlock - filter.fromBlock + 1 > 4000000) throw limitError('logs matched by query exceeds limit of 10000')
    return [{ blockNumber: filter.toBlock }]
  }
  const logs = await fables.scanLogs(getLogs, { address: hookA, topics: [fables.depositedTopic] }, 100, 25000099)
  assert.ok(filters.every(filter => typeof filter.address === 'string' && filter.topics.length === 1 && typeof filter.topics[0] === 'string'))
  assert.ok(filters.every(filter => filter.toBlock - filter.fromBlock < fables.maxLogSpan))
  const read = filters.filter(filter => filter.toBlock - filter.fromBlock + 1 <= 4000000)
  assert.equal(read[0].fromBlock, 100)
  assert.equal(read[read.length - 1].toBlock, 25000099)
  for (let index = 1; index < read.length; index += 1) assert.equal(read[index].fromBlock, read[index - 1].toBlock + 1)
  assert.equal(logs.length, read.length)
  await assert.rejects(fables.scanLogs(async () => { throw new Error('Failed to fetch') }, { address: hookA, topics: [fables.depositedTopic] }, 0, 10), /Failed to fetch/)
})

test('the RPC refusals are recognised in both raw and ethers-wrapped form', () => {
  assert.ok(fables.isLogLimit(limitError('query spans 93268737 blocks (0 to 93268736), but only 100000 are allowed for this request; narrow the block range, or send one value per position')))
  assert.ok(fables.isLogLimit(new Error('logs matched by query exceeds limit of 10000')))
  assert.ok(fables.isLogLimit({ body: JSON.stringify({ error: { code: -32602, message: 'query spans 999970 blocks, but only 30000 are allowed for this request; narrow the block range, or add an address filter' } }) }))
  assert.ok(!fables.isLogLimit(new Error('missing response')))
  assert.ok(!fables.isLogLimit(limitError('execution reverted')))
  assert.ok(!fables.isLogLimit(limitError('Too Many Requests')))
  assert.ok(!fables.isLogLimit(limitError('rate limit exceeded')))
})

function discoveryFixture () {
  const poolA = poolFor(hookA, 10)
  const poolB = poolFor(hookB, 60)
  const pm = manager()
  pm.add(poolA, hookA, -100, 100, 500)
  pm.add(poolA, hookA, -200, 200, 50)
  pm.add(poolB, hookB, -600, 600, 77)
  pm.add(poolA, positionManager, -300, 300, 9, 4)
  const keyOf = new Map()
  const remember = (pool, lo, hi) => keyOf.set(fables.rangeId(pool.id, lo, hi), { key: pool.key, tickLower: lo, tickUpper: hi, exists: true })
  const logs = []
  const io = {
    filters: [],
    async getLogs (filter) {
      io.filters.push(filter)
      return logs.filter(log => log.address.toLowerCase() === filter.address.toLowerCase() && log.topics[0] === filter.topics[0] && log.blockNumber >= filter.fromBlock && log.blockNumber <= filter.toBlock)
    },
    pinned: new Set(),
    extsload (slots, blockHash) { io.pinned.add(blockHash); return pm.extsload(slots) },
    async rangeKeys (hook, ids) { io.keyReads = (io.keyReads || 0) + ids.length; return ids.map(id => keyOf.get(id) || { exists: false }) },
    chain: new Map(),
    async blockHash (number) { return io.chain.get(number) || hashOf(number) }
  }
  return { poolA, poolB, pm, io, logs, remember }
}

test('discovery joins the checkpoint, later deposits and live state', async () => {
  const { poolA, poolB, pm, io, logs, remember } = discoveryFixture()
  const seed = { block: 1000, pools: { [poolA.id]: [[-100, 100], [-50, 50]], [poolB.id]: [] } }
  // After the checkpoint: a new range, and a deposit into an already known one.
  pm.add(poolA, hookA, -20, 40, 11); remember(poolA, -20, 40)
  logs.push(depositLog(hookA, poolA.id, -20, 40, 1500), depositLog(hookA, poolA.id, -100, 100, 1600))
  remember(poolB, -600, 600); logs.push(depositLog(hookB, poolB.id, -600, 600, 1700))
  // A deposit before the checkpoint is not read again.
  logs.push(depositLog(hookA, poolA.id, -200, 200, 500))
  const result = await fables.discoverRanges({ pools: [poolA, poolB], head: at(2000), checkpoints: [seed, null], io })
  const a = result.pools.get(poolA.id); const b = result.pools.get(poolB.id)
  assert.ok(a.ok && b.ok)
  // [-50, 50] is in the checkpoint but has since been emptied; [-200, 200] was
  // live but missing from the checkpoint, so it is not invented.
  assert.deepEqual(a.ranges.map(range => [range.tickLower, range.tickUpper, Number(range.liquidity)]), [[-100, 100, 500], [-20, 40, 11]])
  assert.equal(a.ranges[0].id, fables.rangeId(poolA.id, -100, 100))
  assert.deepEqual(b.ranges.map(range => [range.tickLower, range.tickUpper]), [[-600, 600]])
  assert.equal(io.keyReads, 2)
  assert.ok(io.filters.every(filter => filter.fromBlock === 1000 + 1 - 64 && filter.toBlock === 2000))
  // Every state read is pinned to the head block, and the result records it.
  assert.deepEqual([...io.pinned], [hashOf(2000)])
  assert.deepEqual(result.checkpoint, { block: 2000, hash: hashOf(2000), pools: { [poolA.id]: [[-100, 100], [-20, 40]], [poolB.id]: [[-600, 600]] } })
})

test('a pool the registry left out is not carried into a newer checkpoint', async () => {
  const { poolA, poolB, pm, io, logs, remember } = discoveryFixture()
  const seed = { block: 1000, pools: { [poolA.id]: [[-100, 100], [-200, 200]], [poolB.id]: [[-600, 600]] } }
  // Pool A gets a new range while only pool B is listed.
  pm.add(poolA, hookA, -20, 40, 11); remember(poolA, -20, 40)
  logs.push(depositLog(hookA, poolA.id, -20, 40, 1100))
  const first = await fables.discoverRanges({ pools: [poolB], head: at(1300), checkpoints: [seed], io })
  assert.deepEqual(Object.keys(first.checkpoint.pools), [poolB.id])
  // When pool A is listed again it starts from the checkpoint that covered it.
  const second = await fables.discoverRanges({ pools: [poolA, poolB], head: at(1450), checkpoints: [seed, first.checkpoint], io })
  assert.equal(second.pools.get(poolA.id).ok, true)
  assert.deepEqual(second.pools.get(poolA.id).ranges.map(range => [range.tickLower, range.tickUpper]), [[-200, 200], [-100, 100], [-20, 40]])
  assert.deepEqual(second.pools.get(poolB.id).ranges.map(range => [range.tickLower, range.tickUpper]), [[-600, 600]])
})

test('a saved checkpoint whose block was replaced is not used', async () => {
  const { poolA, poolB, io } = discoveryFixture()
  const seed = { block: 1000, pools: { [poolA.id]: [[-100, 100], [-200, 200]], [poolB.id]: [[-600, 600]] } }
  // Saved after a withdrawal from [-100, 100] on block 1500, which the chain
  // then replaced with a block without it: the range still holds liquidity.
  const saved = { block: 1500, hash: hashOf(1500, 1), pools: { [poolA.id]: [[-200, 200]], [poolB.id]: [[-600, 600]] } }
  const live = [[-200, 200], [-100, 100]]
  const ranges = result => result.pools.get(poolA.id).ranges.map(range => [range.tickLower, range.tickUpper])
  const cold = await fables.discoverRanges({ pools: [poolA, poolB], head: at(1501), checkpoints: [seed], io })
  const warm = await fables.discoverRanges({ pools: [poolA, poolB], head: at(1501), checkpoints: [seed, saved], io })
  assert.deepEqual(ranges(cold), live)
  assert.deepEqual(ranges(warm), live)
  assert.equal(warm.checkpoint.block, 1501)
  // While its block is still on the chain, the saved copy is used as is.
  io.chain.set(1500, hashOf(1500, 1))
  const trusted = await fables.discoverRanges({ pools: [poolA, poolB], head: at(1501), checkpoints: [seed, saved], io })
  assert.deepEqual(ranges(trusted), [[-200, 200]])
  // A read pinned before that block does not start from it.
  const earlier = await fables.discoverRanges({ pools: [poolA, poolB], head: at(1499), checkpoints: [seed, saved], io })
  assert.deepEqual(ranges(earlier), live)
  assert.equal(earlier.checkpoint.block, 1499)
})

test('a saved checkpoint is not replaced by an older one', () => {
  const storage = { value: null, getItem () { return this.value }, setItem (key, value) { this.value = value } }
  const pool = '0x' + 'ab'.repeat(32)
  fables.cacheWrite(storage, 'k', { block: 1500, hash: hashOf(1500), pools: { [pool]: [] } })
  fables.cacheWrite(storage, 'k', { block: 1499, hash: hashOf(1499), pools: { [pool]: [[-10, 10]] } })
  assert.equal(fables.cacheRead(storage, 'k').block, 1500)
  fables.cacheWrite(storage, 'k', { block: 1600, hash: hashOf(1600), pools: { [pool]: [[-10, 10]] } })
  assert.equal(fables.cacheRead(storage, 'k').block, 1600)
})

test('a newer browser copy replaces the shipped checkpoint, and an uncovered pool is read from state', async () => {
  const { poolA, poolB, io } = discoveryFixture()
  const seed = { block: 1000, pools: { [poolA.id]: [] } }
  const cached = { block: 1900, pools: { [poolA.id]: [[-100, 100]] } }
  const result = await fables.discoverRanges({ pools: [poolA, poolB], head: at(2000), checkpoints: [seed, cached], io, budget: 1000 })
  assert.deepEqual(result.pools.get(poolA.id).ranges.map(range => [range.tickLower, range.tickUpper]), [[-100, 100]])
  assert.deepEqual(result.pools.get(poolB.id).ranges.map(range => [range.tickLower, range.tickUpper]), [[-600, 600]])
  assert.ok(io.filters.every(filter => filter.fromBlock === 1900 + 1 - 64))
})

test('a hook whose logs cannot be read leaves its pools unread and no checkpoint', async () => {
  const { poolA, poolB, io } = discoveryFixture()
  const getLogs = io.getLogs
  io.getLogs = async filter => { if (filter.address.toLowerCase() === hookB.toLowerCase()) throw new Error('Failed to fetch'); return getLogs(filter) }
  const seed = { block: 1000, pools: { [poolA.id]: [[-100, 100]], [poolB.id]: [[-600, 600]] } }
  const result = await fables.discoverRanges({ pools: [poolA, poolB], head: at(2000), checkpoints: [seed], io })
  assert.equal(result.pools.get(poolA.id).ok, true)
  assert.equal(result.pools.get(poolB.id).ok, false)
  assert.match(result.pools.get(poolB.id).error.message, /Failed to fetch/)
  assert.equal(result.checkpoint, null)
})

test('an unreadable range key fails its hook rather than dropping the range', async () => {
  const { poolA, poolB, io, logs } = discoveryFixture()
  logs.push(depositLog(hookA, poolA.id, -200, 200, 1500))
  io.rangeKeys = async (hook, ids) => ids.map(() => null)
  const seed = { block: 1000, pools: { [poolA.id]: [[-100, 100]], [poolB.id]: [[-600, 600]] } }
  const result = await fables.discoverRanges({ pools: [poolA, poolB], head: at(2000), checkpoints: [seed], io })
  assert.equal(result.pools.get(poolA.id).ok, false)
  assert.equal(result.pools.get(poolB.id).ok, true)
  assert.equal(result.checkpoint, null)
})

test('fees are summed per pool, resolving ranges the discovery no longer holds', async () => {
  const { poolA, poolB, io, remember } = discoveryFixture()
  remember(poolA, -500, 500)
  const fee = (hook, poolId, lo, hi, fee0, fee1, blockNumber) => ({ address: hook, blockNumber, topics: [fables.feesTopic, fables.rangeId(poolId, lo, hi)], data: coder.encode(Array(13).fill('uint256'), [fee0, fee1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) })
  const logs = [fee(hookA, poolA.id, -100, 100, 10, 20, 1500), fee(hookA, poolA.id, -500, 500, 1, 2, 1600), fee(hookA, poolA.id, -100, 100, 5, 5, 100), fee(hookB, poolB.id, -600, 600, 3, 4, 1700)]
  io.getLogs = async filter => logs.filter(log => log.address.toLowerCase() === filter.address.toLowerCase() && log.topics[0] === filter.topics[0] && log.blockNumber >= filter.fromBlock && log.blockNumber <= filter.toBlock)
  const poolOfRange = new Map([[fables.rangeId(poolA.id, -100, 100), poolA.id], [fables.rangeId(poolB.id, -600, 600), poolB.id]])
  let totals = await fables.loadFees({ pools: [poolA, poolB], fromBlock: 1000, head: 2000, io, poolOfRange })
  assert.deepEqual([totals.get(poolA.id).raw0.toNumber(), totals.get(poolA.id).raw1.toNumber()], [11, 22])
  assert.deepEqual([totals.get(poolB.id).raw0.toNumber(), totals.get(poolB.id).raw1.toNumber()], [3, 4])
  const getLogs = io.getLogs
  io.getLogs = async filter => { if (filter.address.toLowerCase() === hookB.toLowerCase()) throw new Error('Failed to fetch'); return getLogs(filter) }
  const warn = console.warn; console.warn = () => {}
  try { totals = await fables.loadFees({ pools: [poolA, poolB], fromBlock: 1000, head: 2000, io, poolOfRange }) } finally { console.warn = warn }
  assert.ok(totals.has(poolA.id))
  assert.ok(!totals.has(poolB.id))
})

test('stored checkpoints are validated before use', () => {
  const storage = { value: null, getItem () { return this.value }, setItem (key, value) { this.value = value } }
  const pool = '0x' + 'ab'.repeat(32)
  fables.cacheWrite(storage, 'k', { block: 5, pools: { [pool]: [[-10, 10]] } })
  assert.deepEqual(fables.cacheRead(storage, 'k'), { block: 5, pools: { [pool]: [[-10, 10]] } })
  for (const bad of ['{', JSON.stringify({ block: 5, pools: { [pool]: [[10, -10]] } }), JSON.stringify({ block: -1, pools: {} }), JSON.stringify({ block: 5, pools: { nope: [] } }), JSON.stringify({ block: 5, pools: { [pool]: [[-900000, 0]] } })]) {
    storage.value = bad
    assert.equal(fables.cacheRead(storage, 'k'), null)
  }
  assert.equal(fables.newestCheckpoint(null, { block: 3, pools: {} }, { block: 9, pools: {} }).block, 9)
})

test('the shipped checkpoint is well formed', () => {
  assert.ok(fables.validCheckpoint(checkpoint))
  assert.ok(Object.keys(checkpoint.pools).length > 0)
  assert.ok(Object.values(checkpoint.pools).some(ranges => ranges.length > 0))
})
