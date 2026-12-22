import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createPublicKey, verify } from 'node:crypto'
import { Hono } from 'hono'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createTestRoutes } from './test'
import { createUserRoutes } from './users'
import { initializeDatabase } from '../db'
import type { Database } from '../db'
import { gatewayBus } from '../gateway/bus'
import { createAuthMiddleware, type AppEnv } from '../middleware/auth'
import {
  seedApplicationCommand,
  seedBot,
  seedChannel,
  seedGuild,
  seedMessage,
} from '../test-helpers'

const BASE_URL = 'http://localhost:3000'
const APP_ID = '111111111111111111'
const TOKEN = 'Bot testtoken'
const SEED = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'
/** RFC 8032 test vector 1: public key of SEED */
const PUBLIC_KEY =
  'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'

/** A request the fake bot received */
interface Received {
  body: string
  signature: string
  timestamp: string
}

/**
 * Checks a Discord-style Ed25519 signature the way a bot would.
 * @param publicKeyHex - Application public key
 * @param received - Received request
 * @returns true when the signature is valid
 */
function isValidSignature(publicKeyHex: string, received: Received): boolean {
  const key = createPublicKey({
    key: Buffer.concat([
      Buffer.from('302a300506032b6570032100', 'hex'),
      Buffer.from(publicKeyHex, 'hex'),
    ]),
    format: 'der',
    type: 'spki',
  })
  return verify(
    null,
    Buffer.from(received.timestamp + received.body),
    key,
    Buffer.from(received.signature, 'hex')
  )
}

/** Answer of the fake bot: status + body, or 'hang' to never answer */
type BotAnswer =
  'hang' | { status: number; body?: string; contentType?: string }

/**
 * Starts a fake bot HTTP server.
 * @param answer - Decides the answer for each received request
 * @returns Server, its URL and the list of received requests
 */
async function startBot(
  answer: (received: Received) => BotAnswer
): Promise<{ server: Server; url: string; received: Received[] }> {
  const received: Received[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString()
    })
    req.on('end', () => {
      const item = {
        body,
        signature: String(req.headers['x-signature-ed25519']),
        timestamp: String(req.headers['x-signature-timestamp']),
      }
      received.push(item)
      const result = answer(item)
      if (result === 'hang') return
      res.writeHead(result.status, {
        'Content-Type': result.contentType ?? 'application/json',
      })
      res.end(result.body ?? '')
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  return { server, url: `http://127.0.0.1:${port}/interactions`, received }
}

/**
 * Awaits a response and returns its status.
 * @param res - Pending response
 * @returns HTTP status
 */
async function statusOf(res: Promise<Response> | Response): Promise<number> {
  const done = await res
  return done.status
}

/**
 * Awaits a response and returns its JSON body.
 * @param res - Pending response
 * @returns Parsed body
 */
async function jsonOf<T>(res: Promise<Response> | Response): Promise<T> {
  const done = await res
  return (await done.json()) as T
}

describe('HTTP interactions (Interactions Endpoint URL)', () => {
  let db: Database
  let app: Hono<AppEnv>
  let servers: Server[]

  beforeEach(() => {
    db = initializeDatabase(':memory:')
    app = new Hono<AppEnv>()
    app.route('/', createTestRoutes(db, BASE_URL, 300))
    app.use('/applications/*', createAuthMiddleware(db, false))
    app.route('/', createUserRoutes(db))
    servers = []
    const token = seedBot(db, TOKEN, APP_ID)
    const guild = seedGuild(db, token)
    seedChannel(db, guild)
    seedApplicationCommand(db, APP_ID, null, 'ping')
  })

  afterEach(() => {
    for (const server of servers) server.closeAllConnections()
    for (const server of servers) server.close()
  })

  /**
   * Starts a fake bot and remembers it for cleanup.
   * @param answer - Answer function
   * @returns Fake bot handle
   */
  async function bot(
    answer: (received: Received) => BotAnswer
  ): ReturnType<typeof startBot> {
    const started = await startBot(answer)
    servers.push(started.server)
    return started
  }

  /**
   * Sets the endpoint URL through the test-control API.
   * @param body - Request body
   * @returns Response
   */
  function putEndpoint(body: Record<string, unknown>): Promise<Response> {
    return Promise.resolve(
      app.request(`/_test/applications/${APP_ID}/interactions-endpoint`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    )
  }

  /**
   * Simulates an interaction through the test-control API.
   * @param body - Request body (application_id is added)
   * @returns Response
   */
  function simulate(body: Record<string, unknown>): Promise<Response> {
    return Promise.resolve(
      app.request('/_test/interactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ application_id: APP_ID, ...body }),
      })
    )
  }

  it('derives the public key from a given private key', async () => {
    const res = await putEndpoint({
      url: 'http://127.0.0.1:1/x',
      private_key: SEED,
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      application_id: APP_ID,
      url: 'http://127.0.0.1:1/x',
      public_key: PUBLIC_KEY,
    })
  })

  it('keeps the generated key when only the URL changes', async () => {
    const first = await jsonOf<{
      public_key: string
    }>(putEndpoint({ url: 'http://a.test/' }))
    const second = await jsonOf<{
      public_key: string
    }>(putEndpoint({ url: 'http://b.test/' }))
    expect(second.public_key).toMatch(/^[\da-f]{64}$/)
    expect(second.public_key).toBe(first.public_key)
  })

  it('rejects invalid endpoint settings', async () => {
    expect(await statusOf(putEndpoint({ url: 'ftp://x' }))).toBe(400)
    expect(
      await statusOf(putEndpoint({ url: 'http://x', private_key: 'zz' }))
    ).toBe(400)
    const unknown = await app.request(
      '/_test/applications/999/interactions-endpoint',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'http://x.test/' }),
      }
    )
    expect(unknown.status).toBe(404)
  })

  it('shows the endpoint and verify_key on /applications/@me', async () => {
    await putEndpoint({ url: 'http://x.test/i', private_key: SEED })
    const res = await app.request('/applications/@me', {
      headers: { Authorization: TOKEN },
    })
    const body = (await res.json()) as Record<string, unknown>
    expect(body.interactions_endpoint_url).toBe('http://x.test/i')
    expect(body.verify_key).toBe(PUBLIC_KEY)
  })

  it('sends a signed interaction and applies the inline response', async () => {
    const fake = await bot(() => ({
      status: 200,
      body: JSON.stringify({ type: 4, data: { content: 'Pong!' } }),
    }))
    await putEndpoint({ url: fake.url, private_key: SEED })
    const gatewayEvents: unknown[] = []
    const listener = (payload: unknown): void => {
      gatewayEvents.push(payload)
    }
    gatewayBus.on('interaction.create', listener)

    const res = await simulate({
      command_name: 'ping',
      channel_id: '333333333333333333',
    })
    gatewayBus.off('interaction.create', listener)

    expect(res.status).toBe(201)
    expect(res.headers.get('X-Fauxcord-Interaction-Delivery')).toBe('http')
    expect(gatewayEvents).toHaveLength(0)
    expect(fake.received).toHaveLength(1)
    expect(isValidSignature(PUBLIC_KEY, fake.received[0])).toBe(true)
    const sent = JSON.parse(fake.received[0].body) as { type: number }
    expect(sent.type).toBe(2)
    const message = db
      .prepare('SELECT content FROM messages WHERE channel_id = ?')
      .get('333333333333333333') as { content: string }
    expect(message.content).toBe('Pong!')
  })

  it('uses the Gateway when no endpoint is set', async () => {
    const res = await simulate({ command_name: 'ping' })
    expect(res.status).toBe(201)
    expect(res.headers.get('X-Fauxcord-Interaction-Delivery')).toBe('gateway')
  })

  it('accepts an empty 2xx answer (bot answers via the callback route)', async () => {
    const fake = await bot(() => ({ status: 202 }))
    await putEndpoint({ url: fake.url })
    const res = await simulate({ command_name: 'ping' })
    expect(res.status).toBe(201)
  })

  it('reports a timeout when the bot does not answer in time', async () => {
    const fake = await bot(() => 'hang')
    await putEndpoint({ url: fake.url })
    const res = await simulate({ command_name: 'ping' })
    expect(res.status).toBe(502)
    expect(await jsonOf(res)).toMatchObject({
      reason: 'timeout',
    })
  })

  it('reports a non-2xx answer and an invalid body', async () => {
    const failing = await bot(() => ({ status: 500 }))
    await putEndpoint({ url: failing.url })
    const res = await simulate({ command_name: 'ping' })
    expect(await res.json()).toMatchObject({
      reason: 'bad_status',
      status: 500,
    })

    const pong = await bot(() => ({ status: 200, body: '{"type":1}' }))
    await putEndpoint({ url: pong.url })
    const res2 = await simulate({ command_name: 'ping' })
    expect(await jsonOf(res2)).toMatchObject({
      reason: 'invalid_response',
    })
  })

  it('sends button clicks with custom_id and the source message', async () => {
    const message = seedMessage(
      db,
      '333333333333333333',
      APP_ID,
      TOKEN,
      'Click me'
    )
    const fake = await bot(() => ({
      status: 200,
      body: JSON.stringify({ type: 7, data: { content: 'Clicked' } }),
    }))
    await putEndpoint({ url: fake.url })

    const res = await simulate({
      type: 3,
      custom_id: 'cm:b:1',
      message_id: message,
      channel_id: '333333333333333333',
    })
    expect(res.status).toBe(201)
    const sent = JSON.parse(fake.received[0].body) as {
      type: number
      data: { custom_id: string; component_type: number }
      message: { id: string }
    }
    expect(sent.type).toBe(3)
    expect(sent.data).toEqual({ custom_id: 'cm:b:1', component_type: 2 })
    expect(sent.message.id).toBe(message)
    const updated = db
      .prepare('SELECT content FROM messages WHERE id = ?')
      .get(message) as { content: string }
    expect(updated.content).toBe('Clicked')
  })

  it('validates component and modal requests', async () => {
    expect(await statusOf(simulate({ type: 3 }))).toBe(400)
    expect(
      await statusOf(simulate({ type: 3, custom_id: 'x', message_id: '1' }))
    ).toBe(404)
    const modal = await simulate({
      type: 5,
      custom_id: 'form',
      components: [{ type: 18 }],
    })
    expect(modal.status).toBe(201)
    expect(await jsonOf(modal)).toMatchObject({
      data: {
        custom_id: 'form',
        components: [{ type: 18 }],
      },
    })
  })

  it('verifies the endpoint like Discord (PING + bad signature)', async () => {
    const good = await bot((received) =>
      isValidSignature(PUBLIC_KEY, received)
        ? { status: 200, body: '{"type":1}' }
        : { status: 401, body: 'invalid request signature' }
    )
    const ok = await putEndpoint({
      url: good.url,
      private_key: SEED,
      verify: true,
    })
    expect(ok.status).toBe(200)
    expect(good.received).toHaveLength(2)

    const careless = await bot(() => ({ status: 200, body: '{"type":1}' }))
    const rejected = await putEndpoint({ url: careless.url, verify: true })
    expect(rejected.status).toBe(400)
    expect(await jsonOf(rejected)).toMatchObject({
      reason: 'invalid_signature_accepted',
    })
    // The previous, verified setting is kept.
    const current = await app.request(
      `/_test/applications/${APP_ID}/interactions-endpoint`
    )
    expect(await jsonOf(current)).toMatchObject({
      url: good.url,
    })
  })

  it('removes the endpoint', async () => {
    await putEndpoint({ url: 'http://x.test/' })
    const path = `/_test/applications/${APP_ID}/interactions-endpoint`
    expect(await statusOf(app.request(path, { method: 'DELETE' }))).toBe(204)
    expect(await statusOf(app.request(path, { method: 'DELETE' }))).toBe(404)
    expect(await statusOf(app.request(path))).toBe(404)
  })
})
