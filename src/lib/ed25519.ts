/**
 * Ed25519 helpers for signing outgoing HTTP interactions
 *
 * Real Discord signs every request it sends to an application's
 * Interactions Endpoint URL with the application's Ed25519 key and sends
 * the signature in `X-Signature-Ed25519` (hex) plus the signed timestamp in
 * `X-Signature-Timestamp`. The application verifies `timestamp + body`
 * against its public key (shown as `verify_key` in the Developer Portal).
 *
 * The mock keeps only the 32-byte private seed (hex) per application and
 * derives the key objects from it on demand.
 */

import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto'

/** DER prefix of a PKCS#8 Ed25519 private key; the 32-byte seed follows it. */
const PKCS8_ED25519_PREFIX = Buffer.from(
  '302e020100300506032b657004220420',
  'hex'
)

/** DER prefix of an SPKI Ed25519 public key; the 32-byte key follows it. */
const SPKI_ED25519_PREFIX_LENGTH = 12

/**
 * Checks whether a string is a 32-byte Ed25519 seed written as 64 hex chars.
 * @param value - Candidate seed
 * @returns true when the value is a valid hex seed
 */
export function isEd25519SeedHex(value: unknown): value is string {
  return typeof value === 'string' && /^[\da-f]{64}$/i.test(value)
}

/**
 * Generates a new random Ed25519 private seed.
 * @returns 32-byte seed as lowercase hex
 */
export function generateEd25519SeedHex(): string {
  return randomBytes(32).toString('hex')
}

/**
 * Builds a private key object from a hex seed.
 * @param seedHex - 32-byte seed as hex
 * @returns Node.js private key object
 */
function privateKeyFromSeed(seedHex: string): KeyObject {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seedHex, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  })
}

/**
 * Derives the public key (the application's `verify_key`) from a seed.
 * @param seedHex - 32-byte seed as hex
 * @returns 32-byte public key as lowercase hex
 */
export function ed25519PublicKeyHex(seedHex: string): string {
  const spki = createPublicKey(privateKeyFromSeed(seedHex)).export({
    format: 'der',
    type: 'spki',
  })
  return spki.subarray(SPKI_ED25519_PREFIX_LENGTH).toString('hex')
}

/**
 * Signs a message with the key derived from a seed.
 * @param seedHex - 32-byte seed as hex
 * @param message - Message to sign (for interactions: timestamp + body)
 * @returns 64-byte signature as lowercase hex
 */
export function ed25519SignHex(seedHex: string, message: string): string {
  return sign(null, Buffer.from(message), privateKeyFromSeed(seedHex)).toString(
    'hex'
  )
}
