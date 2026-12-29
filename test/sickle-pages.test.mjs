// The protocol pages this branch gives local Sickle links: no variable declared inside a try block is read outside it (the Velodrome page threw a
// ReferenceError for anyone with a staked NFT), and their Withdraw / Claim links no longer go to the page's own strategy contract, which is not
// whitelisted any more, where the local builder supports the position.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const parser = require('@babel/parser')
const traverse = require('@babel/traverse').default
const JS = new URL('../src/static/js/', import.meta.url)
const PAGES = [
  'arbitrum_pancakev3.js', 'base_pancakev3.js', 'bsc_pancakev3.js', 'base_aerodrome.js',
  'optimism_velodrome.js', 'optimism_velodrome_cl_new.js', 'sonic_shadow.js', 'sonic_sickle.js', 'sickle_positions.js',
]
const read = file => fs.readFileSync(new URL(file, JS), 'utf8')

// Names declared (const/let/var) directly in a try block that some code outside that block reads.
function escapedTryDeclarations(source) {
  const ast = parser.parse(source, { sourceType: 'script', errorRecovery: true })
  const declared = new Set()
  traverse(ast, {
    TryStatement(p) {
      p.get('block').traverse({ VariableDeclarator(d) { if (d.scope.block === p.node.block) for (const n of Object.keys(d.getBindingIdentifiers())) declared.add(n) } })
    },
  })
  const escaped = new Set()
  traverse(ast, { ReferencedIdentifier(p) { if (declared.has(p.node.name) && !p.scope.hasBinding(p.node.name)) escaped.add(p.node.name) } })
  return [...escaped]
}

test('no page reads a try-block variable outside its try', () => {
  for (const page of PAGES) assert.deepEqual(escapedTryDeclarations(read(page)), [], page)
  // the detector sees the old bug
  assert.deepEqual(escapedTryDeclarations('function f(){ try { const [a] = g() } catch { return } return a }'), ['a'])
})

test('Withdraw and the direct Claim link go through the local builder where it supports the position', () => {
  for (const page of PAGES.filter(p => !['sonic_sickle.js', 'sickle_positions.js'].includes(p))) {
    const source = read(page)
    assert.match(source, /SickleLocal\.withdraw\.withdrawNft\(/, `${page}: Withdraw`)
    assert.match(source, /SickleLocal\.harvest\.harvestToUnderlying\(/, `${page}: Claim rewards`)
    assert.match(source, /SickleLocal\??\.canBuildLocally\(/, `${page}: asks whether the position is supported`)
  }
})

test('the velodrome page skips an NFT it cannot read instead of ending the whole pool', () => {
  const source = read('optimism_velodrome_cl_new.js')
  assert.match(source, /let positionData\n\s+try \{\n\s+;\[positionData\] = await App\.ethcallProvider\.all\(\[nftContract\.positions\(userNft\)\]\)\n\s+\} catch \{\n[^}]*continue\n/)
})
