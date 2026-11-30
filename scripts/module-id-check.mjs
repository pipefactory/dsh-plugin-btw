#!/usr/bin/env node
/**
 * Assert that the client bundle registers its module factory under the package
 * name. The client module system matches `__ModuleLoader__.load({ id })`
 * against the name the Loader mounted; when a rename misses this literal the
 * whole client half is silently dropped ("already executed without
 * registering …") and the plugin loses its UI.
 *
 * Usage: node scripts/module-id-check.mjs [package-root]
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..'))
const { name } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const source = readFileSync(join(root, 'lib', 'client.js'), 'utf8')

const declared = /const PLUGIN_ID = '([^']*)'/.exec(source)?.[1]
const registers = /__ModuleLoader__\.load\(\{\s*id: PLUGIN_ID/.test(source)

const problems = []
if (!registers) problems.push('lib/client.js does not call __ModuleLoader__.load({ id: PLUGIN_ID })')
if (declared === undefined) problems.push('lib/client.js declares no PLUGIN_ID string literal')
if (declared !== undefined && declared !== name) {
  problems.push(`PLUGIN_ID is "${declared}" but package.json name is "${name}"`)
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`module-id-check: ${problem}`)
  process.exit(1)
}
console.log(`module-id-check: client module id matches package name (${name})`)
