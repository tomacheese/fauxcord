/**
 * Interactions Endpoint URL service
 *
 * Stores, per application, the URL that receives interactions over HTTP
 * (instead of Gateway INTERACTION_CREATE) and the Ed25519 key used to sign
 * those requests. Real Discord stops sending INTERACTION_CREATE over the
 * Gateway once an application has an Interactions Endpoint URL; Fauxcord
 * follows the same rule.
 */

import type { Database } from '../db'
import { ed25519PublicKeyHex, generateEd25519SeedHex } from '../lib/ed25519'

/** Stored endpoint configuration of one application */
export interface InteractionEndpoint {
  applicationId: string
  url: string
  /** Hex Ed25519 seed used to sign outgoing requests */
  privateKeySeed: string
  /** Hex Ed25519 public key (the application's `verify_key`) */
  publicKey: string
}

/** Public view of an endpoint configuration (never exposes the seed) */
export interface InteractionEndpointObject {
  application_id: string
  url: string
  public_key: string
}

/** DB row shape of `interaction_endpoints` */
interface InteractionEndpointRow {
  application_id: string
  url: string
  private_key_seed: string
}

/**
 * Checks whether a value is an absolute http(s) URL.
 * @param value - Candidate URL
 * @returns true when the value can be used as an Interactions Endpoint URL
 */
export function isInteractionEndpointUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Converts a DB row into an endpoint configuration.
 * @param row - DB row
 * @returns Endpoint configuration including the derived public key
 */
function toEndpoint(row: InteractionEndpointRow): InteractionEndpoint {
  return {
    applicationId: row.application_id,
    url: row.url,
    privateKeySeed: row.private_key_seed,
    publicKey: ed25519PublicKeyHex(row.private_key_seed),
  }
}

/**
 * Converts an endpoint configuration into its public API shape.
 * @param endpoint - Endpoint configuration
 * @returns Object safe to return from the test-control API
 */
export function toInteractionEndpointObject(
  endpoint: InteractionEndpoint
): InteractionEndpointObject {
  return {
    application_id: endpoint.applicationId,
    url: endpoint.url,
    public_key: endpoint.publicKey,
  }
}

/**
 * Looks up the Interactions Endpoint URL of an application.
 * @param db - Database
 * @param applicationId - Application (bot user) ID
 * @returns The endpoint configuration, or null when none is set
 */
export function getInteractionEndpoint(
  db: Database,
  applicationId: string
): InteractionEndpoint | null {
  const row = db
    .prepare('SELECT * FROM interaction_endpoints WHERE application_id = ?')
    .get(applicationId) as InteractionEndpointRow | undefined
  return row ? toEndpoint(row) : null
}

/**
 * Sets (or replaces) the Interactions Endpoint URL of an application. When
 * no seed is given, an existing key is kept so the public key stays stable
 * across URL changes; a new random key is generated only the first time.
 * @param db - Database
 * @param applicationId - Application (bot user) ID
 * @param url - Interactions Endpoint URL
 * @param privateKeySeed - Optional hex Ed25519 seed to use for signing
 * @returns The stored endpoint configuration
 */
export function setInteractionEndpoint(
  db: Database,
  applicationId: string,
  url: string,
  privateKeySeed?: string
): InteractionEndpoint {
  const seed =
    privateKeySeed?.toLowerCase() ??
    getInteractionEndpoint(db, applicationId)?.privateKeySeed ??
    generateEd25519SeedHex()
  db.prepare(
    `INSERT INTO interaction_endpoints (application_id, url, private_key_seed)
     VALUES (?, ?, ?)
     ON CONFLICT(application_id) DO UPDATE SET
       url = excluded.url,
       private_key_seed = excluded.private_key_seed`
  ).run(applicationId, url, seed)
  return {
    applicationId,
    url,
    privateKeySeed: seed,
    publicKey: ed25519PublicKeyHex(seed),
  }
}

/**
 * Removes the Interactions Endpoint URL of an application, so interactions
 * go back to Gateway INTERACTION_CREATE.
 * @param db - Database
 * @param applicationId - Application (bot user) ID
 * @returns true when a configuration was removed
 */
export function deleteInteractionEndpoint(
  db: Database,
  applicationId: string
): boolean {
  return (
    db
      .prepare('DELETE FROM interaction_endpoints WHERE application_id = ?')
      .run(applicationId).changes > 0
  )
}
