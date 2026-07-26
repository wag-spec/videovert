#!/usr/bin/env node
/**
 * Licence tooling for whoever is selling the product.
 *
 * This is the seller-side counterpart to src/main/licensing. The private key
 * never ships and must never enter the repository — generate it once, store it
 * in a password manager, and paste it in when issuing keys.
 *
 *   node scripts/license-tool.mjs keygen
 *   node scripts/license-tool.mjs issue --name "Jane Doe" --tier pro
 *   node scripts/license-tool.mjs issue --name "Acme" --tier studio --days 365 --seats 3
 *   node scripts/license-tool.mjs verify --key "<licence>"
 *
 * The private key is read from the VL_PRIVATE_KEY environment variable, and the
 * public key from VL_PUBLIC_KEY (or src/main/licensing/public-key.ts).
 */

import { generateKeyPairSync, sign, verify, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { argv, env, exit } from 'node:process'

function parseArgs(args) {
  const out = { _: [] }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = args[i + 1]
      if (next === undefined || next.startsWith('--')) {
        out[key] = true
      } else {
        out[key] = next
        i++
      }
    } else {
      out._.push(arg)
    }
  }
  return out
}

function keygen() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

  console.log('=== PRIVATE KEY — never commit this, never ship it ===\n')
  console.log(priv)
  console.log('=== PUBLIC KEY — paste into src/main/licensing/public-key.ts ===\n')
  console.log(pub)
  console.log('Store the private key somewhere you will still have it in five years.')
  console.log('If you lose it you cannot issue keys to existing customers ever again.')
}

function loadPrivateKey() {
  const pem = env.VL_PRIVATE_KEY ?? (env.VL_PRIVATE_KEY_FILE && readFileSync(env.VL_PRIVATE_KEY_FILE, 'utf8'))
  if (!pem) {
    console.error('Set VL_PRIVATE_KEY or VL_PRIVATE_KEY_FILE to your Ed25519 private key.')
    exit(1)
  }
  return pem
}

function randomKeyLabel() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // no ambiguous characters
  const group = () =>
    Array.from({ length: 4 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('')
  return `VL-${group()}-${group()}-${group()}`
}

function issue(args) {
  const name = args.name
  if (!name || name === true) {
    console.error('--name is required')
    exit(1)
  }

  const tier = args.tier && args.tier !== true ? args.tier : 'pro'
  if (!['pro', 'studio'].includes(tier)) {
    console.error(`--tier must be pro or studio, got ${tier}`)
    exit(1)
  }

  const now = new Date()
  const days = args.days && args.days !== true ? Number(args.days) : null
  const expiresAt =
    days && Number.isFinite(days)
      ? new Date(now.getTime() + days * 86_400_000).toISOString()
      : null

  const machines =
    args.machine && args.machine !== true ? String(args.machine).split(',').map((m) => m.trim()) : []

  const payload = {
    v: 1,
    key: args.key && args.key !== true ? args.key : randomKeyLabel(),
    tier,
    licensedTo: name,
    issuedAt: now.toISOString(),
    expiresAt,
    ...(machines.length > 0 ? { machines } : {}),
    ...(args.seats && args.seats !== true ? { seats: Number(args.seats) } : {}),
  }

  const segment = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = sign(null, Buffer.from(segment, 'utf8'), loadPrivateKey()).toString('base64url')

  console.log(`\nLicence for ${name} (${tier}${expiresAt ? `, expires ${expiresAt.slice(0, 10)}` : ', perpetual'}):\n`)
  console.log(`${segment}.${signature}\n`)
}

function verifyKey(args) {
  const key = args.key
  if (!key || key === true) {
    console.error('--key is required')
    exit(1)
  }

  const pubPem = env.VL_PUBLIC_KEY
  if (!pubPem) {
    console.error('Set VL_PUBLIC_KEY to check a licence.')
    exit(1)
  }

  const [segment, signature] = String(key).trim().split('.')
  if (!segment || !signature) {
    console.error('Malformed licence.')
    exit(1)
  }

  const ok = verify(
    null,
    Buffer.from(segment, 'utf8'),
    createPublicKey(pubPem),
    Buffer.from(signature, 'base64url'),
  )

  console.log(ok ? 'Signature OK' : 'SIGNATURE INVALID')
  if (ok) {
    console.log(JSON.stringify(JSON.parse(Buffer.from(segment, 'base64url').toString()), null, 2))
  }
  if (!ok) exit(1)
}

const args = parseArgs(argv.slice(2))
const command = args._[0]

switch (command) {
  case 'keygen':
    keygen()
    break
  case 'issue':
    issue(args)
    break
  case 'verify':
    verifyKey(args)
    break
  default:
    console.log('Usage: license-tool.mjs <keygen|issue|verify> [options]')
    console.log('  keygen')
    console.log('  issue --name "Jane Doe" [--tier pro|studio] [--days 365] [--seats 3] [--machine fp1,fp2]')
    console.log('  verify --key "<licence>"')
    exit(command ? 1 : 0)
}
