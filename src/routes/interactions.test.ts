import { Hono } from 'hono'
import { describe, it, expect, beforeEach } from 'vitest'
import { createInteractionRoutes } from './interactions.js'
import { createInteraction } from '../services/interactions.js'
import { initializeDatabase } from '../db.js'
import type { Database } from '../db.js'

const BASE_URL = 'http://localhost:3000'

describe('Interactions routes', () => {
  let db: Database
  let app: Hono

  beforeEach(() => {
    db = initializeDatabase(':memory:')
    app = new Hono()
    app.route('/', createInteractionRoutes(db, BASE_URL))

    db.prepare(
      "INSERT INTO users (id, username, discriminator, bot) VALUES ('app1', 'App', '0', 1)"
    ).run()
    db.prepare(
      "INSERT INTO channels (id, guild_id, type, name) VALUES ('chan1', NULL, 0, 'general')"
    ).run()
    db.prepare(
      "INSERT INTO users (id, username, discriminator, bot) VALUES ('user1', 'Caller', '0', 0)"
    ).run()
  })

  it('responds 204 to a valid type-4 callback', async () => {
    createInteraction(db, {
      interactionId: 'int1',
      applicationId: 'app1',
      token: 'tok1',
      type: 2,
      channelId: 'chan1',
      userId: 'user1',
    })

    const res = await app.request('/interactions/int1/tok1/callback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 4, data: { content: 'pong' } }),
    })
    expect(res.status).toBe(204)
  })

  it('returns the created callback resource when with_response is true', async () => {
    createInteraction(db, {
      interactionId: 'int-response',
      applicationId: 'app1',
      token: 'tok-response',
      type: 2,
      channelId: 'chan1',
      userId: 'user1',
    })

    const res = await app.request(
      '/interactions/int-response/tok-response/callback?with_response=true',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 4, data: { content: 'visible' } }),
      }
    )

    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      interaction: { id: string; response_message_id: string }
      resource: { type: number; message: { id: string; content: string } }
    }
    expect(body.interaction.id).toBe('int-response')
    expect(body.resource.type).toBe(4)
    expect(body.resource.message.content).toBe('visible')
    expect(body.interaction.response_message_id).toBe(body.resource.message.id)
  })

  it('404s for an unknown interaction', async () => {
    const res = await app.request('/interactions/missing/missing/callback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 5 }),
    })
    expect(res.status).toBe(404)
  })

  it('400s when the interaction has already been acknowledged', async () => {
    createInteraction(db, {
      interactionId: 'int2',
      applicationId: 'app1',
      token: 'tok2',
      type: 2,
      channelId: 'chan1',
      userId: 'user1',
    })
    await app.request('/interactions/int2/tok2/callback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 5 }),
    })
    const res = await app.request('/interactions/int2/tok2/callback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 5 }),
    })
    expect(res.status).toBe(400)
  })
})
