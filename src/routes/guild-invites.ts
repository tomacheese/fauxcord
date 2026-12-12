/**
 * Guild invites API routing
 *
 * Implements the /guilds/:guildId/invites endpoint.
 */

import { Hono } from 'hono'
import type { Database } from '../db.js'
import { DiscordErrorCode } from '../errors.js'
import { getGuild } from '../services/guilds.js'
import { getGuildInvites } from '../services/invites.js'
import { requireEntity } from '../lib/route-helpers.js'

/**
 * Creates the guild invites API routes.
 * @param db - Database
 * @returns Hono router instance
 */
export function createGuildInviteRoutes(db: Database): Hono {
  const app = new Hono()

  // GET /guilds/:guildId/invites — List a guild's invites (across all its channels)
  app.get('/guilds/:guildId/invites', (c) => {
    const { guildId } = c.req.param()
    const guild = requireEntity(
      c,
      getGuild(db, guildId),
      DiscordErrorCode.UNKNOWN_GUILD,
      'Unknown Guild'
    )
    return guild instanceof Response
      ? guild
      : c.json(getGuildInvites(db, guildId))
  })

  return app
}
