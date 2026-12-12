import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Hono } from 'hono'
import { createGuildRoleRoutes } from './guild-roles.js'
import { initializeDatabase, closeDatabase } from '../db.js'
import {
  seedBot,
  seedGuild,
  seedMember,
  createFullTestApp,
} from '../test-helpers.js'
import type { Database } from '../db.js'

describe('Guild Roles API', () => {
  let db: Database
  let app: Hono
  let guildId: string
  let token: string

  /**
   * Inserts a test Role into the database.
   * @param roleId - Role ID
   * @param name - Role name
   */
  function seedRole(roleId: string, name = 'Test Role'): string {
    db.prepare(
      'INSERT INTO roles (id, guild_id, name, position) VALUES (?, ?, ?, 1)'
    ).run(roleId, guildId, name)
    return roleId
  }

  beforeEach(() => {
    db = initializeDatabase(':memory:')
    app = new Hono()
    app.route('/', createGuildRoleRoutes(db))

    token = seedBot(db)
    guildId = seedGuild(db, token)
  })

  afterEach(() => {
    closeDatabase(db)
  })

  describe('POST /guilds/:guildId/roles', () => {
    it('creates a role with default values when the payload is empty', async () => {
      const res = await app.request(`/guilds/${guildId}/roles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { name: string; color: number }
      expect(body.name).toBe('new role')
      expect(body.color).toBe(0)
    })

    it('returns 400 when color is out of the valid RGB range', async () => {
      const res = await app.request(`/guilds/${guildId}/roles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ color: 0xff_ff_ff + 1 }),
      })
      expect(res.status).toBe(400)
      const body = (await res.json()) as { code: number }
      expect(body.code).toBe(50_035)
    })

    it('returns 400 when permissions is not a numeric string', async () => {
      const res = await app.request(`/guilds/${guildId}/roles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ permissions: 'not-a-number' }),
      })
      expect(res.status).toBe(400)
    })

    it('returns 400 (not a 500 crash) when name is null', async () => {
      const res = await app.request(`/guilds/${guildId}/roles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: null }),
      })
      expect(res.status).toBe(400)
    })

    it('normalizes numeric permissions to an integer string (hikari sends 0)', async () => {
      // hikari serializes permissions as a JSON number; binding a number into
      // the TEXT column round-trips as "0.0", which int()-parsing clients fail
      // on. The response must be a decimal integer string like Discord returns.
      const res = await app.request(`/guilds/${guildId}/roles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'compat-role', permissions: 0 }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { permissions: string }
      expect(body.permissions).toBe('0')
    })
  })

  describe('PATCH /guilds/:guildId/roles/:roleId', () => {
    it('updates a role', async () => {
      const roleId = seedRole('444444444444444444')
      const res = await app.request(`/guilds/${guildId}/roles/${roleId}`, {
        method: 'PATCH',
        headers: {
          Authorization: token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Updated Role',
          color: 0xff_00_00,
          hoist: true,
          mentionable: true,
          permissions: '8',
        }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.id).toBe(roleId)
      expect(body.name).toBe('Updated Role')
      expect(body.color).toBe(0xff_00_00)
      expect(body.hoist).toBe(true)
      expect(body.mentionable).toBe(true)
      expect(body.permissions).toBe('8')
    })

    it('normalizes numeric permissions to an integer string', async () => {
      const roleId = seedRole('444444444444444444')
      const res = await app.request(`/guilds/${guildId}/roles/${roleId}`, {
        method: 'PATCH',
        headers: {
          Authorization: token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ permissions: 8 }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { permissions: string }
      expect(body.permissions).toBe('8')
    })

    it('updates only the specified fields', async () => {
      const roleId = seedRole('444444444444444444', 'Original')
      const res = await app.request(`/guilds/${guildId}/roles/${roleId}`, {
        method: 'PATCH',
        headers: {
          Authorization: token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ color: 123 }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.name).toBe('Original')
      expect(body.color).toBe(123)
    })

    it('returns 404 (10004) for a non-existent Guild', async () => {
      const res = await app.request(
        '/guilds/999999999999999999/roles/444444444444444444',
        {
          method: 'PATCH',
          headers: {
            Authorization: token,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name: 'X' }),
        }
      )
      expect(res.status).toBe(404)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.code).toBe(10_004)
    })

    it('returns 404 (10011) for a non-existent Role', async () => {
      const res = await app.request(
        `/guilds/${guildId}/roles/999999999999999999`,
        {
          method: 'PATCH',
          headers: {
            Authorization: token,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name: 'X' }),
        }
      )
      expect(res.status).toBe(404)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.code).toBe(10_011)
    })
  })

  describe('DELETE /guilds/:guildId/roles/:roleId', () => {
    it('deletes a role', async () => {
      const roleId = seedRole('444444444444444444')
      const res = await app.request(`/guilds/${guildId}/roles/${roleId}`, {
        method: 'DELETE',
        headers: { Authorization: token },
      })
      expect(res.status).toBe(204)

      // The deleted role should not appear in the role list
      const listRes = await app.request(`/guilds/${guildId}/roles`, {
        headers: { Authorization: token },
      })
      const roles = (await listRes.json()) as { id: string }[]
      expect(roles.some((r) => r.id === roleId)).toBe(false)
    })

    it('returns 404 (10011) for a non-existent Role', async () => {
      const res = await app.request(
        `/guilds/${guildId}/roles/999999999999999999`,
        {
          method: 'DELETE',
          headers: { Authorization: token },
        }
      )
      expect(res.status).toBe(404)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.code).toBe(10_011)
    })

    it('returns 400 when attempting to delete the @everyone role (id == guild_id)', async () => {
      // The @everyone role has the same id as the guild_id
      seedRole(guildId, '@everyone')
      const res = await app.request(`/guilds/${guildId}/roles/${guildId}`, {
        method: 'DELETE',
        headers: { Authorization: token },
      })
      expect(res.status).toBe(400)
    })
  })

  describe('guild-existence checks', () => {
    const UNKNOWN_GUILD = '999999999999999999'

    it('GET roles returns 404 Unknown Guild for a nonexistent guild', async () => {
      const res = await app.request(`/guilds/${UNKNOWN_GUILD}/roles`, {
        headers: { Authorization: token },
      })
      expect(res.status).toBe(404)
      const body = (await res.json()) as { code: number }
      expect(body.code).toBe(10_004)
    })

    it('DELETE role returns 404 Unknown Guild for a nonexistent guild', async () => {
      const res = await app.request(
        `/guilds/${UNKNOWN_GUILD}/roles/888888888888888888`,
        { method: 'DELETE', headers: { Authorization: token } }
      )
      expect(res.status).toBe(404)
      const body = (await res.json()) as { code: number }
      expect(body.code).toBe(10_004)
    })
  })

  describe('computed permissions', () => {
    const VIEW = 1n << 10n
    const SEND = 1n << 11n
    const ROLE_ID = '888888888888888881'
    let memberId: string

    beforeEach(() => {
      db.prepare(
        `INSERT INTO roles (id, guild_id, name, permissions, position)
         VALUES (?, ?, '@everyone', ?, 0)`
      ).run(guildId, guildId, VIEW.toString())
      seedRole(ROLE_ID)
      db.prepare('UPDATE roles SET permissions = ? WHERE id = ?').run(
        SEND.toString(),
        ROLE_ID
      )
      memberId = seedMember(db, guildId)
      db.prepare(
        'INSERT INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)'
      ).run(guildId, memberId, ROLE_ID)
    })

    it('GET member returns the guild-level permissions as a decimal string', async () => {
      const res = await app.request(
        `/guilds/${guildId}/permissions/member/${memberId}`
      )
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        permissions: (VIEW | SEND).toString(),
      })
    })

    it('GET role returns the role combined with @everyone', async () => {
      const res = await app.request(
        `/guilds/${guildId}/permissions/role/${ROLE_ID}`
      )
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        permissions: (VIEW | SEND).toString(),
      })
    })

    it.each(['member', 'role'])(
      'GET %s returns 404 (10004) for an unknown guild',
      async (kind) => {
        const res = await app.request(
          `/guilds/999999999999999999/permissions/${kind}/${memberId}`
        )
        expect(res.status).toBe(404)
        expect(((await res.json()) as { code: number }).code).toBe(10_004)
      }
    )

    it('GET member returns 404 (10007) for an unknown member', async () => {
      const res = await app.request(`/guilds/${guildId}/permissions/member/999`)
      expect(res.status).toBe(404)
      expect(((await res.json()) as { code: number }).code).toBe(10_007)
    })

    it('GET role returns 404 (10011) for an unknown role', async () => {
      const res = await app.request(`/guilds/${guildId}/permissions/role/999`)
      expect(res.status).toBe(404)
      expect(((await res.json()) as { code: number }).code).toBe(10_011)
    })

    it('returns 401 without authentication on the full app', async () => {
      const { app: fullApp } = createFullTestApp()
      const res = await fullApp.request(
        `/api/v10/guilds/${guildId}/permissions/member/${memberId}`
      )
      expect(res.status).toBe(401)
    })
  })
})
