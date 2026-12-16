// The last simulation before sending: locally built calldata that really reverts is not sent; a network error, and any SDK-built calldata,
// go on as before. The wallet's provider is a raw EIP-1193 one: the shapes below are what the chains' RPCs return for a reverting eth_call
// (code 3, "execution reverted", with or without data) and what a network failure looks like.
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { simulateTransaction } from '../src/js/sickle/utils.js'
import * as B from '../src/js/sickle/builder.js'
import { createWorld, installGlobals, ACTIONS } from './helpers/sickle-fakes.mjs'

const failing = error => ({ request: async () => { throw error } })
const WALLET = '0x00000000000000000000000000000000000000aa'

async function built(name) {
  const world = createWorld()
  const restore = installGlobals(world)
  try {
    return await ACTIONS[name](B, world, {})
  } finally {
    restore()
  }
}

test('locally built calldata is not sent when the last eth_call reverts, whatever shape the provider gives the revert in', async () => {
  mock.method(console, 'warn', () => {})
  mock.method(console, 'log', () => {})
  const data = await built('exit-native')
  assert.ok(B.isLocallyBuilt(data))
  const reverts = [
    Object.assign(new Error('execution reverted'), { code: 3, data: '0x74ff51ec' }),
    Object.assign(new Error('execution reverted'), { code: 3 }),
    Object.assign(new Error('execution reverted: ERC20: burn amount exceeds balance'), { code: 3, data: '0x08c379a0' }),
    Object.assign(new Error('execution reverted'), { code: -32000 }),
    { code: 3, message: 'execution reverted', data: '0x' },
    Object.assign(new Error('wrapped'), { error: { code: 3, message: 'execution reverted' } }),
  ]
  for (const error of reverts) {
    await assert.rejects(simulateTransaction(failing(error), WALLET, data, '0x'), e => e.userFacing === true && e.message === B.MOVED_MESSAGE, JSON.stringify(error))
  }
})

test('a network or node error on that call keeps today\'s behaviour: the transaction goes on', async () => {
  mock.method(console, 'warn', () => {})
  const data = await built('exit-native')
  const faults = [
    new TypeError('fetch failed'),
    Object.assign(new Error('Too Many Requests'), { code: -32005 }),
    Object.assign(new Error('internal error'), { code: -32603 }),
    Object.assign(new Error('HTTP request failed'), { code: 'ECONNRESET' }),
    Object.assign(new Error('User rejected the request'), { code: 4001 }),
  ]
  for (const error of faults) await simulateTransaction(failing(error), WALLET, data, '0x')
})

test('calldata the SDK built is never stopped here, even on a revert (a deferred item)', async () => {
  mock.method(console, 'warn', () => {})
  const sdkData = { address: '0x00000000000000000000000000000000000000bb', functionName: 'exit', args: [], value: 0n }
  assert.equal(B.isLocallyBuilt(sdkData), false)
  await simulateTransaction(failing(Object.assign(new Error('execution reverted'), { code: 3 })), WALLET, sdkData, '0x')
})

test('a passing simulation is silent', async () => {
  mock.method(console, 'log', () => {})
  const data = await built('exit-native')
  await simulateTransaction({ request: async () => '0x' }, WALLET, data, '0x')
})

test('isProviderRevert: code 3 or an "execution reverted" message, nothing else', () => {
  assert.equal(B.isProviderRevert(null), false)
  assert.equal(B.isProviderRevert({}), false)
  assert.equal(B.isProviderRevert({ code: -32000, message: 'header not found' }), false)
  assert.equal(B.isProviderRevert({ code: -32000, message: 'execution reverted' }), true)
  assert.equal(B.isProviderRevert({ code: 3, message: '' }), true)
})
