/**
 * HTTP interaction delivery
 *
 * Sends interactions to an application's Interactions Endpoint URL the way
 * real Discord does: a JSON POST signed with Ed25519
 * (`X-Signature-Ed25519` over `timestamp + body`, `X-Signature-Timestamp`),
 * a short deadline for the initial response, and the response body treated
 * as the interaction callback (same rules as
 * `POST /interactions/:id/:token/callback`).
 */

import { randomBytes } from 'node:crypto'
import type { Database } from '../db'
import { ed25519SignHex } from '../lib/ed25519'
import type { InteractionEndpoint } from './interaction-endpoints'
import {
  handleInteractionCallback,
  type InteractionCallbackPayload,
  type InteractionObject,
} from './interactions'

/** Discord's deadline for the initial interaction response (ms) */
export const DEFAULT_INTERACTION_TIMEOUT_MS = 3000

/** Why an HTTP delivery did not produce a valid initial response */
export type InteractionDeliveryFailure =
  | 'timeout'
  | 'network_error'
  | 'bad_status'
  | 'invalid_response'
  | 'already_responded'

/** Result of delivering one interaction over HTTP */
export type InteractionDeliveryResult =
  | {
      ok: true
      /** HTTP status the endpoint answered with */
      status: number
      /** Callback type from the response body, or null for an empty body */
      callbackType: number | null
    }
  | {
      ok: false
      reason: InteractionDeliveryFailure
      /** HTTP status, when the endpoint answered at all */
      status?: number
    }

/** Result of the Interactions Endpoint URL validation handshake */
export type EndpointVerificationResult =
  | { ok: true }
  | {
      ok: false
      reason:
        'ping_failed' | 'ping_not_acknowledged' | 'invalid_signature_accepted'
    }

/** Options for a single signed request */
interface SignedPostOptions {
  /** Sign with a wrong key (used to check the endpoint rejects it) */
  badSignature?: boolean
  timeoutMs: number
}

/**
 * Sends a signed JSON POST to an Interactions Endpoint URL.
 * @param endpoint - Target endpoint and signing key
 * @param body - Raw JSON body (exactly the signed bytes)
 * @param options - Signing and timeout options
 * @returns The fetch response
 */
async function postSigned(
  endpoint: InteractionEndpoint,
  body: string,
  options: SignedPostOptions
): Promise<Response> {
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const seed = options.badSignature
    ? randomBytes(32).toString('hex')
    : endpoint.privateKeySeed
  return fetch(endpoint.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'Discord-Interactions/1.0 (+https://discord.com)',
      'X-Signature-Ed25519': ed25519SignHex(seed, timestamp + body),
      'X-Signature-Timestamp': timestamp,
    },
    body,
    signal: AbortSignal.timeout(options.timeoutMs),
  })
}

/**
 * Reads an interaction callback from an endpoint response. Supports JSON
 * bodies and `multipart/form-data` with a `payload_json` part (attachments
 * themselves are ignored).
 * @param res - Endpoint response
 * @returns The callback payload, null for an empty body, or 'invalid'
 */
async function readCallback(
  res: Response
): Promise<InteractionCallbackPayload | null | 'invalid'> {
  const contentType = res.headers.get('content-type') ?? ''
  let raw: string
  if (contentType.includes('multipart/form-data')) {
    const form = await res.formData()
    const part = form.get('payload_json')
    if (typeof part !== 'string') return 'invalid'
    raw = part
  } else {
    raw = await res.text()
  }
  if (raw.trim() === '') return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as { type?: unknown }).type === 'number'
      ? (parsed as InteractionCallbackPayload)
      : 'invalid'
  } catch {
    return 'invalid'
  }
}

/**
 * Maps a thrown fetch error to a delivery failure reason.
 * @param error - Error thrown by fetch or the body reader
 * @returns 'timeout' for aborted requests, otherwise 'network_error'
 */
function failureFromError(error: unknown): InteractionDeliveryFailure {
  return error instanceof Error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
    ? 'timeout'
    : 'network_error'
}

/**
 * Delivers an interaction to the application's Interactions Endpoint URL
 * and applies the inline response as the interaction callback. An empty
 * 2xx body is accepted: the bot may answer through the callback endpoint
 * instead.
 * @param db - Database
 * @param endpoint - Endpoint configuration of the application
 * @param interaction - Interaction to deliver
 * @param baseUrl - Base URL (for message attachment URLs)
 * @param timeoutMs - Deadline for the response
 * @returns Delivery result
 */
export async function deliverInteractionOverHttp(
  db: Database,
  endpoint: InteractionEndpoint,
  interaction: InteractionObject,
  baseUrl: string,
  timeoutMs = DEFAULT_INTERACTION_TIMEOUT_MS
): Promise<InteractionDeliveryResult> {
  let res: Response
  let callback: InteractionCallbackPayload | null | 'invalid'
  try {
    res = await postSigned(endpoint, JSON.stringify(interaction), {
      timeoutMs,
    })
    callback = await readCallback(res)
  } catch (error) {
    return { ok: false, reason: failureFromError(error) }
  }

  if (res.status < 200 || res.status >= 300) {
    return { ok: false, reason: 'bad_status', status: res.status }
  }
  if (callback === null) {
    return { ok: true, status: res.status, callbackType: null }
  }
  // PONG (type 1) is only valid as the answer to a PING.
  if (callback === 'invalid' || callback.type === 1) {
    return { ok: false, reason: 'invalid_response', status: res.status }
  }

  const applied = handleInteractionCallback(
    db,
    interaction.id,
    interaction.token,
    callback,
    baseUrl
  )
  if (!applied.ok) {
    return {
      ok: false,
      reason:
        applied.reason === 'already_responded'
          ? 'already_responded'
          : 'invalid_response',
      status: res.status,
    }
  }
  return { ok: true, status: res.status, callbackType: callback.type }
}

/**
 * Runs the validation handshake Discord performs when an Interactions
 * Endpoint URL is saved: a correctly signed PING must be answered with
 * `{"type": 1}`, and a PING with an invalid signature must be rejected
 * with 401.
 * @param endpoint - Endpoint configuration to verify
 * @param timeoutMs - Deadline per request
 * @returns Verification result
 */
export async function verifyInteractionEndpoint(
  endpoint: InteractionEndpoint,
  timeoutMs = DEFAULT_INTERACTION_TIMEOUT_MS
): Promise<EndpointVerificationResult> {
  const ping = JSON.stringify({
    id: '0',
    application_id: endpoint.applicationId,
    type: 1,
    token: randomBytes(48).toString('base64url'),
    version: 1,
  })

  try {
    const res = await postSigned(endpoint, ping, { timeoutMs })
    const callback = await readCallback(res)
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, reason: 'ping_failed' }
    }
    if (!callback || callback === 'invalid' || callback.type !== 1) {
      return { ok: false, reason: 'ping_not_acknowledged' }
    }
  } catch {
    return { ok: false, reason: 'ping_failed' }
  }

  try {
    const res = await postSigned(endpoint, ping, {
      timeoutMs,
      badSignature: true,
    })
    await res.body?.cancel()
    if (res.status !== 401) {
      return { ok: false, reason: 'invalid_signature_accepted' }
    }
  } catch {
    // An endpoint that drops the connection did not accept the request.
  }
  return { ok: true }
}
