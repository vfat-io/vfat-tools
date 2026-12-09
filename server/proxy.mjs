import http from 'node:http'
import { createProxyHandler } from './proxy-handler.mjs'

// NOTE: This server intentionally relies on environment variables provided via
// `process.env` (e.g. systemd EnvironmentFile=...).
// No .env parsing/loading happens in this file.

const PORT = Number(process.env.PORT ?? 8787)
const HOST = process.env.HOST || '127.0.0.1'

if (!process.env.ETHERSCAN_API_KEY) {
  console.warn('[proxy] ETHERSCAN_API_KEY is not set. Non-AVAX requests will fail.')
}
if (!process.env.SNOWTRACE_API_KEY) {
  console.warn('[proxy] SNOWTRACE_API_KEY is not set. AVAX (43114) requests will fail.')
}
if (!process.env.POSITIONS_API_URL) {
  console.warn('[proxy] POSITIONS_API_URL is not set. /api/positions will report 501.')
}
if (!process.env.ALCHEMY_API_KEY) {
  console.warn('[proxy] ALCHEMY_API_KEY is not set. /api/nfts will report 501.')
}

const server = http.createServer(createProxyHandler())
server.listen(PORT, HOST, () => {
  const boundPort = server.address()?.port ?? PORT
  console.log(`[proxy] listening on http://${HOST}:${boundPort}`)
})
