/* Fables range discovery on Robinhood Chain, shared by the Fables and Sickle wallet pages.
 *
 * A Fables hook keeps no list of its ranges, and a range id is a hash of its
 * pool and ticks. Every live range is, however, a Uniswap v4 position the hook
 * owns (salt 0) whose liquidity equals the range's shares, so the PoolManager's
 * own state confirms a range without any log read.
 *
 * Ranges are found from three sources, newest first:
 *   1. a checkpoint: every range that held liquidity at one block, either the
 *      snapshot in robinhood_fables_ranges.js or the copy this browser saved
 *      (used only while its block hash is still on the chain);
 *   2. Deposited logs after the checkpoint, one hook per filter, so the RPC
 *      allows 10,000,000-block spans (a filter with several addresses or topic
 *      values is limited to 100,000 blocks);
 *   3. for a pool the checkpoint does not cover, the pool's tick bitmap, paired
 *      exhaustively (see exhaustiveRanges).
 * A range that held liquidity at the checkpoint is in it, and any range filled
 * after it emitted a Deposited log after it, so the union is complete. Each
 * candidate is then confirmed by reading its v4 position liquidity.
 */
import { ethers } from 'ethers'

const poolsSlot = 6
const minTick = -887272
const maxTick = 887272
const maxLogSpan = 10000000
const reorgLookback = 64
const extsloadChunk = 2000
const depositedTopic = ethers.utils.id('Deposited(address,uint256,uint128)')
const feesTopic = ethers.utils.id('FeesCollected(uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint128,uint128,uint64,uint64)')
const poolKeyType = '(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)'
const managerAbi = ['function extsload(bytes32[]) view returns(bytes32[])']
const hookAbi = ['function rangeKey(uint256) view returns(' + poolKeyType + ' key,int24 tickLower,int24 tickUpper,bool exists)']
const coder = ethers.utils.defaultAbiCoder
const two128 = ethers.BigNumber.from(2).pow(128)
const two127 = ethers.BigNumber.from(2).pow(127)

const lower = value => String(value || '').toLowerCase()

function poolIdOf (key) {
  return lower(ethers.utils.keccak256(coder.encode([poolKeyType], [[key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]])))
}

// FablesLedger.rangeId: keccak256(abi.encode(poolId, tickLower, tickUpper)).
function rangeId (poolId, tickLower, tickUpper) {
  return lower(ethers.utils.keccak256(coder.encode(['bytes32', 'int24', 'int24'], [poolId, tickLower, tickUpper])))
}

// PoolManager keeps Pool.State for every pool in `pools` at slot 6: slot0,
// feeGrowthGlobal0, feeGrowthGlobal1, liquidity, ticks (+4), tickBitmap (+5)
// and positions (+6).
function poolState (poolId) {
  return ethers.BigNumber.from(ethers.utils.keccak256(coder.encode(['bytes32', 'uint256'], [poolId, poolsSlot])))
}

function positionSlot (state, owner, tickLower, tickUpper) {
  const key = ethers.utils.solidityKeccak256(['address', 'int24', 'int24', 'bytes32'], [owner, tickLower, tickUpper, ethers.constants.HashZero])
  return ethers.utils.keccak256(coder.encode(['bytes32', 'uint256'], [key, state.add(6)]))
}

function tickSlot (state, tick) {
  return ethers.utils.keccak256(coder.encode(['int24', 'uint256'], [tick, state.add(4)]))
}

function bitmapWords (tickSpacing) {
  const spacing = Number(tickSpacing)
  const words = []
  for (let word = Math.floor(Math.ceil(minTick / spacing) / 256); word <= Math.floor(Math.floor(maxTick / spacing) / 256); word += 1) words.push(word)
  return words
}

function bitmapSlot (state, word) {
  return ethers.utils.keccak256(coder.encode(['int16', 'uint256'], [word, state.add(5)]))
}

function wordTicks (value, word, tickSpacing) {
  const hex = ethers.utils.hexZeroPad(ethers.BigNumber.from(value).toHexString(), 32).slice(2)
  const ticks = []
  for (let nibble = 0; nibble < 64; nibble += 1) {
    const digit = parseInt(hex[63 - nibble], 16)
    for (let bit = 0; bit < 4; bit += 1) if (digit & (1 << bit)) ticks.push((word * 256 + nibble * 4 + bit) * Number(tickSpacing))
  }
  return ticks
}

// TickInfo's first slot packs liquidityGross (low 128 bits) and liquidityNet
// (high 128 bits, signed). Each position adds its liquidity to the gross of
// both its ticks, to the net of its lower tick and from the net of its upper.
function tickMasses (value) {
  const word = ethers.BigNumber.from(value)
  const gross = word.mod(two128)
  let net = word.div(two128)
  if (net.gte(two127)) net = net.sub(two128)
  // Liquidity whose lower bound is this tick, and liquidity whose upper bound is.
  return { lower: gross.add(net).div(2), upper: gross.sub(net).div(2) }
}

function liquidityOf (value) { return ethers.BigNumber.from(value).mod(two128) }

async function readSlots (extsload, slots, chunk) {
  const size = chunk || extsloadChunk
  const output = []
  for (let start = 0; start < slots.length; start += size) {
    const words = await extsload(slots.slice(start, start + size))
    if (!Array.isArray(words) || words.length !== Math.min(size, slots.length - start)) throw new Error('Storage read incomplete.')
    output.push(...words)
  }
  return output
}

// Every hook-owned position (lo, hi, L) adds L to the lower mass of lo and the
// upper mass of hi. Pairs are confirmed in rounds: first a lower and an upper
// tick whose remaining masses are equal, then every remaining pair whose lower
// tick still has lower mass and whose upper tick still has upper mass. A hook
// range not yet confirmed keeps both masses positive, so the last round tests
// it: the result is complete whatever else the pool holds. Other owners' ticks
// only make that last round longer, so `budget` caps it.
async function exhaustiveRanges ({ pool, extsload, budget, chunk }) {
  const state = poolState(pool.id)
  const words = bitmapWords(pool.tickSpacing)
  const bitmap = await readSlots(extsload, words.map(word => bitmapSlot(state, word)), chunk)
  const ticks = []
  bitmap.forEach((value, index) => ticks.push(...wordTicks(value, words[index], pool.tickSpacing)))
  if (!ticks.length) return []
  const infos = await readSlots(extsload, ticks.map(tick => tickSlot(state, tick)), chunk)
  const lowerMass = new Map(); const upperMass = new Map()
  ticks.forEach((tick, index) => { const mass = tickMasses(infos[index]); lowerMass.set(tick, mass.lower); upperMass.set(tick, mass.upper) })
  const tested = new Set(); const found = []
  // Pairs are counted against the budget as they are generated, so a pool
  // with thousands of ticks is given up on without building every pair first.
  function fresh (each) {
    const pairs = []
    each(function (low, high) {
      const key = low + ':' + high
      if (high <= low || tested.has(key)) return
      tested.add(key); pairs.push([low, high])
      if (budget !== undefined && tested.size > budget) throw new Error('Range search for ' + pool.id + ' exceeds ' + budget + ' reads.')
    })
    return pairs
  }
  async function test (pairs) {
    if (!pairs.length) return 0
    const values = await readSlots(extsload, pairs.map(pair => positionSlot(state, pool.hook, pair[0], pair[1])), chunk)
    let count = 0
    pairs.forEach(function (pair, index) {
      const liquidity = liquidityOf(values[index])
      if (liquidity.isZero()) return
      count += 1
      found.push({ tickLower: pair[0], tickUpper: pair[1], liquidity })
      lowerMass.set(pair[0], lowerMass.get(pair[0]).sub(liquidity))
      upperMass.set(pair[1], upperMass.get(pair[1]).sub(liquidity))
    })
    return count
  }
  const lowers = () => ticks.filter(tick => lowerMass.get(tick).gt(0))
  const uppers = () => ticks.filter(tick => upperMass.get(tick).gt(0))
  for (;;) {
    const byMass = new Map()
    uppers().forEach(tick => { const key = upperMass.get(tick).toString(); if (!byMass.has(key)) byMass.set(key, []); byMass.get(key).push(tick) })
    const pairs = fresh(add => lowers().forEach(low => (byMass.get(lowerMass.get(low).toString()) || []).forEach(high => add(low, high))))
    if (!await test(pairs)) break
  }
  const highs = uppers().sort((a, b) => a - b)
  const above = function (tick) { let low = 0; let high = highs.length; while (low < high) { const middle = (low + high) >> 1; if (highs[middle] > tick) high = middle; else low = middle + 1 } return low }
  await test(fresh(add => lowers().forEach(function (low) { for (let index = above(low); index < highs.length; index += 1) add(low, highs[index]) })))
  return found.sort((a, b) => a.tickLower - b.tickLower || a.tickUpper - b.tickUpper)
}

function rpcMessage (error) {
  if (!error) return ''
  if (error.error && error.error.message) return String(error.error.message)
  if (typeof error.body === 'string') { try { const body = JSON.parse(error.body); if (body && body.error && body.error.message) return String(body.error.message) } catch (_) {} }
  return String(error.message || error)
}

// The RPC refuses a filter by span or by result count; both are answered by
// reading less at once. Anything else is the caller's to retry or report.
function isLogLimit (error) {
  return /exceeds limit|only \d+ are allowed|narrow the block range|more than \d+ results|too many (results|logs)|response size/i.test(rpcMessage(error))
}

async function scanLogs (getLogs, filter, fromBlock, toBlock, onChunk) {
  const output = []
  async function read (from, to) {
    try {
      const logs = await getLogs(Object.assign({}, filter, { fromBlock: from, toBlock: to }))
      if (onChunk) onChunk(to)
      return logs
    } catch (error) {
      if (!isLogLimit(error) || to <= from) throw error
      const middle = Math.floor((from + to) / 2)
      return (await read(from, middle)).concat(await read(middle + 1, to))
    }
  }
  for (let start = fromBlock; start <= toBlock; start += maxLogSpan) output.push(...await read(start, Math.min(toBlock, start + maxLogSpan - 1)))
  return output
}

// A checkpoint: { block, hash?, pools: { poolId: [[tickLower, tickUpper], ...] } }.
// `hash` is set on a copy saved by a browser, which is only used while that
// block is still on the chain.
function validCheckpoint (value) {
  if (!value || !Number.isSafeInteger(value.block) || value.block < 0 || !value.pools || typeof value.pools !== 'object') return false
  if (value.hash !== undefined && !/^0x[0-9a-f]{64}$/.test(value.hash)) return false
  return Object.keys(value.pools).every(id => /^0x[0-9a-f]{64}$/.test(id) && Array.isArray(value.pools[id]) && value.pools[id].every(range => Array.isArray(range) && range.length === 2 && Number.isInteger(range[0]) && Number.isInteger(range[1]) && range[0] < range[1] && range[0] >= minTick && range[1] <= maxTick))
}

function newestCheckpoint (...values) {
  return values.filter(validCheckpoint).sort((a, b) => b.block - a.block)[0] || null
}

// Valid checkpoints at or before `block`, newest first, without any whose block
// is no longer on the chain: a range emptied on a replaced block would
// otherwise stay missing, as it has no later deposit to find it by. A newer
// checkpoint, such as one another tab saved during this read, cannot describe
// the state at `block`.
async function usableCheckpoints (checkpoints, io, block) {
  const output = []
  for (const checkpoint of (checkpoints || []).filter(validCheckpoint).filter(checkpoint => checkpoint.block <= block).sort((a, b) => b.block - a.block)) {
    if (checkpoint.hash) {
      let hash = null
      try { hash = await io.blockHash(checkpoint.block) } catch (_) {}
      if (!hash || lower(hash) !== checkpoint.hash) continue
    }
    output.push(checkpoint)
  }
  return output
}

// pools: [{ id, hook, tickSpacing }] from the registry.
// head: { number, hash } of the block every state read is pinned to.
// io: { getLogs(filter), extsload(slots, blockHash), rangeKeys(hook, ids), blockHash(number) }.
// Returns { pools: Map(poolId -> { ok, error, ranges: [{ id, tickLower, tickUpper, liquidity }] }),
//           checkpoint } where checkpoint is complete at head when every pool is ok.
async function discoverRanges ({ pools, head, checkpoints, io, budget, onProgress }) {
  const block = head.number
  const extsload = slots => io.extsload(slots, head.hash)
  const sources = await usableCheckpoints(checkpoints, io, block)
  const byId = new Map(pools.map(pool => [lower(pool.id), pool]))
  const result = new Map(pools.map(pool => [lower(pool.id), { ok: true, error: null, ranges: [] }]))
  const fail = (poolId, error) => { const entry = result.get(poolId); if (entry && entry.ok) { entry.ok = false; entry.error = error } }
  const candidates = new Map(pools.map(pool => [lower(pool.id), new Map()]))
  const add = (poolId, tickLower, tickUpper) => { const map = candidates.get(poolId); if (map) map.set(tickLower + ':' + tickUpper, [tickLower, tickUpper]) }
  // Each pool starts from the newest checkpoint that covers it.
  const coveredAt = new Map()
  const uncovered = []
  pools.forEach(function (pool) {
    const poolId = lower(pool.id)
    const source = sources.find(checkpoint => checkpoint.pools[poolId])
    if (!source) { uncovered.push(pool); return }
    coveredAt.set(poolId, source.block)
    source.pools[poolId].forEach(range => add(poolId, range[0], range[1]))
  })
  const known = new Set()
  candidates.forEach((map, poolId) => map.forEach(range => known.add(rangeId(poolId, range[0], range[1]))))

  // Deposited logs since each hook's oldest covered pool, one hook at a time.
  const hooks = [...new Set(pools.map(pool => lower(pool.hook)))]
  let done = 0
  for (const hook of hooks) {
    const hookPools = pools.filter(pool => lower(pool.hook) === hook)
    const starts = hookPools.map(pool => coveredAt.get(lower(pool.id))).filter(value => value !== undefined)
    const from = starts.length ? Math.max(0, Math.min(...starts) + 1 - reorgLookback) : null
    if (from !== null && from <= block) {
      try {
        const logs = await scanLogs(io.getLogs, { address: hook, topics: [depositedTopic] }, from, block)
        const ids = [...new Set(logs.map(log => lower(log.topics[2])).filter(id => id && !known.has(id)))]
        if (ids.length) {
          const keys = await io.rangeKeys(hook, ids)
          ids.forEach(function (id, index) {
            const value = keys[index]
            if (!value) { hookPools.forEach(pool => fail(lower(pool.id), new Error('Range key read failed.'))); return }
            if (!value.exists) return
            const poolId = poolIdOf(value.key)
            if (byId.has(poolId)) { add(poolId, Number(value.tickLower), Number(value.tickUpper)); known.add(id) }
          })
        }
      } catch (error) { hookPools.forEach(pool => fail(lower(pool.id), error)) }
    }
    done += 1
    if (onProgress) onProgress({ stage: 'logs', done, total: hooks.length })
  }

  // Pools no checkpoint covers are read from their tick bitmap.
  for (const pool of uncovered) {
    const poolId = lower(pool.id)
    try { (await exhaustiveRanges({ pool, extsload, budget })).forEach(range => add(poolId, range.tickLower, range.tickUpper)) } catch (error) { fail(poolId, error) }
  }

  // Confirm every candidate against the PoolManager.
  const list = []
  candidates.forEach(function (map, poolId) {
    const pool = byId.get(poolId); const state = poolState(poolId)
    map.forEach(range => list.push({ poolId, tickLower: range[0], tickUpper: range[1], slot: positionSlot(state, pool.hook, range[0], range[1]) }))
  })
  if (onProgress) onProgress({ stage: 'liquidity', done: 0, total: list.length })
  let values = null
  try { values = await readSlots(extsload, list.map(item => item.slot)) } catch (error) { pools.forEach(pool => fail(lower(pool.id), error)) }
  if (values) {
    list.forEach(function (item, index) {
      const liquidity = liquidityOf(values[index])
      if (liquidity.isZero()) return
      result.get(item.poolId).ranges.push({ id: rangeId(item.poolId, item.tickLower, item.tickUpper), tickLower: item.tickLower, tickUpper: item.tickUpper, liquidity })
    })
  }
  result.forEach(entry => entry.ranges.sort((a, b) => a.tickLower - b.tickLower || a.tickUpper - b.tickUpper))

  // Only the pools read here are complete at this block. A pool the registry
  // left out is not carried forward: when it returns, it starts from an older
  // checkpoint or from its tick bitmap.
  let checkpoint = null
  if ([...result.values()].every(entry => entry.ok)) {
    checkpoint = { block, hash: lower(head.hash), pools: {} }
    result.forEach((entry, poolId) => { checkpoint.pools[poolId] = entry.ranges.map(range => [range.tickLower, range.tickUpper]) })
  }
  return { pools: result, checkpoint }
}

// Realized fees per pool from each hook's FeesCollected logs (fee0 and fee1
// are the first two data words). A range emptied before the checkpoint is not
// a candidate, so its pool is read from the hook. Pools on a hook whose logs
// could not be read are left out rather than reported as earning nothing.
async function loadFees ({ pools, fromBlock, head, io, poolOfRange, onProgress }) {
  const byId = new Set(pools.map(pool => lower(pool.id)))
  const totals = new Map()
  const hooks = [...new Set(pools.map(pool => lower(pool.hook)))]
  let done = 0
  for (const hook of hooks) {
    try {
      const logs = await scanLogs(io.getLogs, { address: hook, topics: [feesTopic] }, fromBlock, head)
      const unknown = [...new Set(logs.map(log => lower(log.topics[1])).filter(id => !poolOfRange.has(id)))]
      const resolved = new Map()
      if (unknown.length) {
        const keys = await io.rangeKeys(hook, unknown)
        if (keys.some(value => !value)) throw new Error('Range key read failed.')
        unknown.forEach((id, index) => { if (keys[index].exists) resolved.set(id, poolIdOf(keys[index].key)) })
      }
      const hookTotals = new Map(pools.filter(pool => lower(pool.hook) === hook).map(pool => [lower(pool.id), { raw0: ethers.constants.Zero, raw1: ethers.constants.Zero }]))
      logs.forEach(function (log) {
        const id = lower(log.topics[1])
        const poolId = poolOfRange.get(id) || resolved.get(id)
        const entry = poolId && byId.has(poolId) && hookTotals.get(poolId)
        const data = String(log.data || '').slice(2)
        if (!entry || data.length < 128) return
        entry.raw0 = entry.raw0.add('0x' + data.slice(0, 64)); entry.raw1 = entry.raw1.add('0x' + data.slice(64, 128))
      })
      hookTotals.forEach((entry, poolId) => totals.set(poolId, entry))
    } catch (error) { if (typeof console !== 'undefined') console.warn('Fables fee logs failed for ' + hook, rpcMessage(error)) }
    done += 1
    if (onProgress) onProgress({ stage: 'fees', done, total: hooks.length })
  }
  return totals
}

function cacheRead (storage, key) {
  try { const value = JSON.parse(storage.getItem(key)); return validCheckpoint(value) ? value : null } catch (_) { return null }
}

// A read that finishes after a newer one (another tab) leaves the newer copy.
// Best effort: tabs share no lock, so two writes can still cross. The older
// copy is still complete at its block and only makes the next log read longer.
function cacheWrite (storage, key, value) {
  if (!validCheckpoint(value)) return
  const stored = cacheRead(storage, key)
  if (stored && stored.block > value.block) return
  try { storage.setItem(key, JSON.stringify(value)) } catch (_) { /* storage full or unavailable */ }
}

export {
  depositedTopic, feesTopic, hookAbi, managerAbi, maxLogSpan,
  poolIdOf, rangeId, poolState, positionSlot, tickSlot, bitmapWords, bitmapSlot, wordTicks, tickMasses, liquidityOf,
  readSlots, exhaustiveRanges, rpcMessage, isLogLimit, scanLogs, validCheckpoint, newestCheckpoint, usableCheckpoints, discoverRanges, loadFees, cacheRead, cacheWrite
}
