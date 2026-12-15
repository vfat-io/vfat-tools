import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createProxyHandler } from '../server/proxy-handler.mjs'

const A = '0x0000000000000000000000000000000000000001'
const B = '0x0000000000000000000000000000000000000002'
const C = '0x0000000000000000000000000000000000000003'
const ROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5'
const QUERY = `chainid=42161&tokenIn=${A}&tokenOut=${B}&amountIn=1000&sender=${C}&slippageBps=50`

const routesOk = () =>
  new Response(JSON.stringify({ data: { routeSummary: { tokenIn: A, tokenOut: B, amountIn: '1000', amountOut: '990', route: [] } } }), { status: 200 })
const buildOk = () => new Response(JSON.stringify({ data: { routerAddress: ROUTER, data: '0x12' } }), { status: 200 })
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers })

async function withServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`)
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  }
}

// Handler whose Kyber answers come from `script(kind, n)`; sleeps are recorded, not waited.
function setup(script) {
  const calls = []
  const sleeps = []
  const counts = { routes: 0, build: 0 }
  const fetch = async url => {
    const kind = String(url).includes('/route/build') ? 'build' : 'routes'
    calls.push(kind)
    return script(kind, counts[kind]++)
  }
  const handler = createProxyHandler({ env: {}, fetch, sleep: async ms => { sleeps.push(ms) }, random: () => 0 })
  return { handler, calls, sleeps }
}

const get = async base => {
  const resp = await globalThis.fetch(`${base}/api/swap-quote?${QUERY}`)
  return { status: resp.status, body: await resp.json() }
}

test('swap-quote retries a transient 403 on routes and succeeds', async () => {
  const { handler, calls, sleeps } = setup((kind, n) =>
    kind === 'routes' ? (n === 0 ? json(403, { message: 'Forbidden' }) : routesOk()) : buildOk())
  await withServer(handler, async base => {
    const { status, body } = await get(base)
    assert.equal(status, 200)
    assert.equal(body.router, ROUTER)
    assert.deepEqual(calls, ['routes', 'routes', 'build'])
    assert.equal(sleeps.length, 1)
  })
})

test('swap-quote honours x-ratelimit-reset-after on 429 (capped) and retries route/build too', async () => {
  const { handler, sleeps } = setup((kind, n) => {
    if (kind === 'routes') return n === 0 ? json(429, {}, { 'x-ratelimit-reset-after': '2' }) : routesOk()
    return n === 0 ? json(429, {}, { 'retry-after': '60' }) : buildOk()
  })
  await withServer(handler, async base => {
    const { status } = await get(base)
    assert.equal(status, 200)
    assert.deepEqual(sleeps, [2000, 3000], 'header value used, and capped at 3 s per wait')
  })
})

test('swap-quote answers 503 "busy" (not "No swap route") when 403 persists, within the retry budget', async () => {
  const { handler, calls, sleeps } = setup(() => json(403, { message: 'Forbidden' }))
  await withServer(handler, async base => {
    const { status, body } = await get(base)
    assert.equal(status, 503)
    assert.match(body.error, /busy/)
    assert.doesNotMatch(body.error, /No swap route/)
    assert.equal(calls.length, 4, '1 call + 3 retries')
    assert.ok(sleeps.reduce((a, b) => a + b, 0) <= 6000)
  })
})

test('swap-quote shares the retry budget between routes and route/build', async () => {
  const { handler, calls } = setup(kind => (kind === 'routes' ? routesOk() : json(500, {})))
  await withServer(handler, async base => {
    const { status, body } = await get(base)
    assert.equal(status, 503)
    assert.doesNotMatch(body.error, /No swap route/)
    assert.equal(calls.filter(k => k === 'build').length, 4, 'one call plus 3 retries, not per stale-route attempt')
  })
})

test('swap-quote keeps "No swap route" and does not retry on a real route-not-found', async () => {
  const { handler, calls, sleeps } = setup(() => json(400, { code: 4008, message: 'route not found' }))
  await withServer(handler, async base => {
    const { status, body } = await get(base)
    assert.equal(status, 502)
    assert.equal(body.error, 'No swap route (route not found)')
    assert.deepEqual(calls, ['routes'])
    assert.equal(sleeps.length, 0)
  })
})

test('swap-quote stops retrying when the client disconnects during backoff', async () => {
  const calls = []
  let fetched
  const firstFetch = new Promise(resolve => { fetched = resolve })
  const fetch = async () => {
    calls.push(1)
    fetched()
    return json(429, {}, { 'retry-after': '3' })
  }
  await withServer(createProxyHandler({ env: {}, fetch, random: () => 0 }), async base => {
    const req = http.request(`${base}/api/swap-quote?${QUERY}`)
    req.on('error', () => {})
    req.end()
    await firstFetch
    await new Promise(resolve => setTimeout(resolve, 50)) // now inside the 3 s backoff
    req.destroy()
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(calls.length, 1, 'no retry after the client left')
  })
})
