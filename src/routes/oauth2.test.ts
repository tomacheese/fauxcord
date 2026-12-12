import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Hono } from 'hono'
import { createOAuth2Routes } from './oauth2.js'
import { initializeDatabase, closeDatabase } from '../db.js'
import { seedBearerCredential, seedBot } from '../test-helpers.js'
import {
  createAuthCode,
  createClientCredentialsToken,
} from '../services/oauth2.js'
import type { Database } from '../db.js'

describe('OAuth2 API', () => {
  let db: Database
  let app: Hono

  beforeEach(() => {
    db = initializeDatabase(':memory:')
    app = new Hono()
    app.route('/', createOAuth2Routes(db))
  })

  afterEach(() => {
    closeDatabase(db)
  })

  describe('POST /oauth2/token (client_credentials)', () => {
    it('issues a token', async () => {
      const res = await app.request('/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials&scope=identify',
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.token_type).toBe('Bearer')
      expect(typeof body.access_token).toBe('string')
      expect(body.scope).toBe('identify')
    })

    it('defaults scope to identify when omitted', async () => {
      const res = await app.request('/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials',
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.scope).toBe('identify')
    })
  })

  describe('POST /oauth2/token (authorization_code)', () => {
    it('exchanges a valid code for a token', async () => {
      // Seed the client + user rows via raw SQL, then create the auth code via
      // the service layer (createAuthCode).
      db.prepare(
        'INSERT INTO oauth2_clients (client_id, client_secret) VALUES (?, ?)'
      ).run('client1', 'secret1')
      db.prepare(
        "INSERT INTO users (id, username, discriminator, bot) VALUES ('900', 'U', '0', 0)"
      ).run()
      const code = createAuthCode(
        db,
        'client1',
        '900',
        'identify',
        'https://example.com/cb'
      )

      const res = await app.request('/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=authorization_code&code=${code}&redirect_uri=${encodeURIComponent('https://example.com/cb')}`,
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(typeof body.access_token).toBe('string')
      expect(typeof body.refresh_token).toBe('string')
    })

    it('returns 400 when code or redirect_uri is missing', async () => {
      const res = await app.request('/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=authorization_code&code=abc',
      })
      expect(res.status).toBe(400)
    })

    it('returns 401 for an invalid code', async () => {
      const res = await app.request('/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=authorization_code&code=nope&redirect_uri=${encodeURIComponent('https://example.com/cb')}`,
      })
      expect(res.status).toBe(401)
    })
  })

  describe('POST /oauth2/token (errors)', () => {
    it('returns 400 for a non form-urlencoded content-type', async () => {
      const res = await app.request('/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_type: 'client_credentials' }),
      })
      expect(res.status).toBe(400)
    })

    it('returns 400 for an unknown grant_type', async () => {
      const res = await app.request('/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=password',
      })
      expect(res.status).toBe(400)
    })
  })

  describe('GET /oauth2/@me', () => {
    it('returns token info for a valid Bearer token', async () => {
      // A client_credentials token has no user; @me requires a user, so build
      // an authorization_code token bound to a real user instead.
      const token = seedBot(db, 'Bot t1', '111111111111111111')
      db.prepare(
        'INSERT INTO oauth2_clients (client_id, client_secret, bot_token) VALUES (?, ?, ?)'
      ).run('client1', 'secret1', token)
      const code = createAuthCode(
        db,
        'client1',
        '111111111111111111',
        'identify',
        'https://example.com/cb'
      )
      const exchange = await app.request('/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=authorization_code&code=${code}&redirect_uri=${encodeURIComponent('https://example.com/cb')}`,
      })
      const { access_token: accessToken } = (await exchange.json()) as {
        access_token: string
      }

      const res = await app.request('/oauth2/@me', {
        headers: { Authorization: `Bearer ${accessToken}` },
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.scopes).toEqual(['identify'])
    })

    it('returns 401 without a Bearer header', async () => {
      const res = await app.request('/oauth2/@me')
      expect(res.status).toBe(401)
    })

    it('returns 401 for an unknown token', async () => {
      const res = await app.request('/oauth2/@me', {
        headers: { Authorization: 'Bearer nonexistent' },
      })
      expect(res.status).toBe(401)
    })

    it('returns an empty scopes array (not [""]) for an empty-scope token', async () => {
      db.prepare(
        'INSERT INTO oauth2_clients (client_id, client_secret) VALUES (?, ?)'
      ).run('client-1', 'secret')
      db.prepare(
        "INSERT INTO users (id, username, discriminator, bot) VALUES (?, 'User', '0', 0)"
      ).run('333333333333333333')
      db.prepare(
        `INSERT INTO oauth2_access_tokens (token, client_id, user_id, scope, expires_at)
         VALUES (?, ?, ?, '', datetime('now', '+1 hour'))`
      ).run('access-1', 'client-1', '333333333333333333')

      const res = await app.request('/oauth2/@me', {
        headers: { Authorization: 'Bearer access-1' },
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { scopes: string[] }
      expect(body.scopes).toEqual([])
    })

    it('splits a space-delimited scope into an array', async () => {
      db.prepare(
        'INSERT INTO oauth2_clients (client_id, client_secret) VALUES (?, ?)'
      ).run('client-2', 'secret')
      db.prepare(
        "INSERT INTO users (id, username, discriminator, bot) VALUES (?, 'User', '0', 0)"
      ).run('444444444444444444')
      db.prepare(
        `INSERT INTO oauth2_access_tokens (token, client_id, user_id, scope, expires_at)
         VALUES (?, ?, ?, 'identify email', datetime('now', '+1 hour'))`
      ).run('access-2', 'client-2', '444444444444444444')

      const res = await app.request('/oauth2/@me', {
        headers: { Authorization: 'Bearer access-2' },
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { scopes: string[] }
      expect(body.scopes).toEqual(['identify', 'email'])
    })
  })

  describe('GET /oauth2/keys', () => {
    it('returns the public key set without authentication', async () => {
      const response = await app.request('/oauth2/keys')
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toMatchObject({
        keys: [{ kid: 'fauxcord-local-key', alg: 'RS256' }],
      })
    })
  })

  describe('GET /oauth2/userinfo', () => {
    it('returns OpenID identity for a seeded local Bearer credential', async () => {
      const credential = seedBearerCredential(db)
      db.prepare(
        "UPDATE oauth2_access_tokens SET scope = 'identify openid' WHERE token = ?"
      ).run(credential.bearerToken)

      const response = await app.request('/oauth2/userinfo', {
        headers: { Authorization: `Bearer ${credential.bearerToken}` },
      })
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({
        sub: credential.userId,
        preferred_username: 'BearerUser',
      })
    })

    it('rejects missing, Bot, invalid, and insufficient-scope credentials', async () => {
      const botToken = 'Bot oauth-userinfo-test'
      seedBot(db, botToken)
      const credential = seedBearerCredential(db)
      for (const authorization of [
        undefined,
        botToken,
        'Bearer missing',
        `Bearer ${credential.bearerToken}`,
      ]) {
        const response = await app.request('/oauth2/userinfo', {
          headers: authorization ? { Authorization: authorization } : {},
        })
        expect(response.status, authorization).toBe(401)
      }
    })
  })

  describe('GET /oauth2/authorize', () => {
    it('redirects with a code and preserves state', async () => {
      const res = await app.request(
        `/oauth2/authorize?client_id=c1&redirect_uri=${encodeURIComponent('https://example.com/cb')}&response_type=code&state=xyz`,
        { redirect: 'manual' }
      )
      expect(res.status).toBe(302)
      const location = res.headers.get('location') ?? ''
      const url = new URL(location)
      expect(url.searchParams.get('code')).toBeTruthy()
      expect(url.searchParams.get('state')).toBe('xyz')
    })

    it('returns 400 when required params are missing', async () => {
      const res = await app.request(
        '/oauth2/authorize?client_id=c1&response_type=token'
      )
      expect(res.status).toBe(400)
    })
  })

  describe('POST /oauth2/token/revoke', () => {
    it('revokes a token and returns an empty object', async () => {
      // createClientCredentialsToken inserts into oauth2_access_tokens which has
      // an FK to oauth2_clients (foreign_keys is ON), so seed the client first.
      db.prepare(
        'INSERT INTO oauth2_clients (client_id, client_secret) VALUES (?, ?)'
      ).run('client1', 'secret1')
      const tokenResp = createClientCredentialsToken(db, 'client1', 'identify')
      const res = await app.request('/oauth2/token/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `token=${tokenResp.access_token}`,
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({})

      const row = db
        .prepare('SELECT token FROM oauth2_access_tokens WHERE token = ?')
        .get(tokenResp.access_token)
      expect(row).toBeUndefined()
    })

    it('returns 400 when token is missing', async () => {
      const res = await app.request('/oauth2/token/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: '',
      })
      expect(res.status).toBe(400)
    })
  })
})

describe('OAuth2 API route prefixes', () => {
  let db: Database
  let app: Hono

  beforeEach(() => {
    db = initializeDatabase(':memory:')
    app = new Hono()

    // Mirrors src/index.ts's production mounting: OAuth2 routes must be
    // reachable under every documented version prefix (/api/v10, /api, and
    // the bare path), the same as every other route group.
    const prefixes = ['/api/v10', '/api', '']
    for (const prefix of prefixes) {
      app.route(prefix, createOAuth2Routes(db))
    }
  })

  afterEach(() => {
    closeDatabase(db)
  })

  describe('POST /oauth2/token (client_credentials)', () => {
    for (const prefix of ['/api/v10', '/api', '']) {
      it(`is reachable under the ${prefix || '(bare)'} prefix`, async () => {
        const res = await app.request(`${prefix}/oauth2/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            scope: 'identify',
          }),
        })
        expect(res.status).toBe(200)
        const body = (await res.json()) as { access_token: string }
        expect(body.access_token).toBeTruthy()
      })
    }
  })
})
