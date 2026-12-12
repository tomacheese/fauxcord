/**
 * Channel polls API routing
 *
 * Implements GET /channels/:channelId/polls/:messageId/answers/:answerId
 * (poll answer voters) and POST /channels/:channelId/polls/:messageId/expire.
 */

import { Hono } from 'hono'
import type { Database } from '../db.js'
import { DiscordErrorCode, discordError } from '../errors.js'
import { getPollAnswerVoters, expirePoll } from '../services/polls.js'
import { parseLimitQuery } from '../lib/route-helpers.js'

/**
 * Creates the channel polls API routes.
 * @param db - Database
 * @param baseUrl - Base URL
 * @returns Hono router instance
 */
export function createChannelPollRoutes(db: Database, baseUrl: string): Hono {
  const app = new Hono()

  // GET /channels/:channelId/polls/:messageId/answers/:answerId — Get Answer Voters
  app.get('/channels/:channelId/polls/:messageId/answers/:answerId', (c) => {
    const { channelId, messageId, answerId } = c.req.param()
    const limit = parseLimitQuery(c, 25, 100)
    const after = c.req.query('after')

    const voters = getPollAnswerVoters(
      db,
      channelId,
      messageId,
      Number.parseInt(answerId, 10),
      limit,
      after
    )
    if (voters === 'UNKNOWN_MESSAGE') {
      const err = discordError(
        DiscordErrorCode.UNKNOWN_MESSAGE,
        'Unknown Message',
        404
      )
      return c.json(err.body, 404)
    }

    return c.json({ users: voters })
  })

  // POST /channels/:channelId/polls/:messageId/expire — Immediately end a poll
  app.post('/channels/:channelId/polls/:messageId/expire', (c) => {
    const { channelId, messageId } = c.req.param()

    const result = expirePoll(db, channelId, messageId, baseUrl)
    if (result === 'UNKNOWN_MESSAGE') {
      const err = discordError(
        DiscordErrorCode.UNKNOWN_MESSAGE,
        'Unknown Message',
        404
      )
      return c.json(err.body, 404)
    }

    return c.json(result)
  })

  return app
}
