/**
 * Channel messages API routing
 *
 * Implements message CRUD and bulk-delete for /channels/:channelId/messages.
 */

import { Hono } from 'hono'
import { mkdir, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import type { Database } from '../db.js'
import { DiscordErrorCode, discordError, validationError } from '../errors.js'
import { generateSnowflake } from '../snowflake.js'
import { getChannel } from '../services/channels.js'
import {
  getMessage,
  getMessages,
  createMessage,
  updateMessage,
  deleteMessage,
  isTooOldForBulkDelete,
  MESSAGE_FLAGS,
} from '../services/messages.js'
import {
  validateMessageCreate,
  isEmptyMessage,
  validatePollCreate,
  type MessageCreatePayload,
  type PollCreatePayloadField,
} from '../validators/message.js'
import type { PollCreateParams } from '../services/polls.js'
import type { AppEnv, BotRecord } from '../middleware/auth.js'
import {
  requireEntity,
  parseLimitQuery,
  parseJsonBody,
} from '../lib/route-helpers.js'

/**
 * Maps a validated poll create payload to the service's poll parameters.
 * @param pollField - Validated `poll` field of a message create payload
 * @returns Poll creation parameters
 */
function toPollCreateParams(
  pollField: PollCreatePayloadField
): PollCreateParams {
  return {
    question: pollField.question.text,
    answers: pollField.answers.map((a) => ({
      text: a.poll_media.text,
      emoji: a.poll_media.emoji ?? undefined,
    })),
    allowMultiselect: pollField.allow_multiselect,
    durationHours: pollField.duration,
  }
}

/**
 * Creates the channel messages API routes.
 * @param db - Database
 * @param baseUrl - Base URL
 * @param uploadPath - Directory attachments are saved to
 * @returns Hono router instance
 */
export function createChannelMessageRoutes(
  db: Database,
  baseUrl: string,
  uploadPath = '/data/uploads'
): Hono<AppEnv> {
  const app = new Hono<AppEnv>()

  // GET /channels/:channelId/messages — List messages
  app.get('/channels/:channelId/messages', (c) => {
    const { channelId } = c.req.param()
    const channel = requireEntity(
      c,
      getChannel(db, channelId),
      DiscordErrorCode.UNKNOWN_CHANNEL,
      'Unknown Channel'
    )
    if (channel instanceof Response) return channel

    const limit = parseLimitQuery(c, 50, 100)
    const before = c.req.query('before')
    const after = c.req.query('after')
    const around = c.req.query('around')

    const messages = getMessages(
      db,
      channelId,
      { limit, before, after, around },
      baseUrl
    )
    return c.json(messages)
  })

  // GET /channels/:channelId/messages/:messageId — Retrieve a specific message
  app.get('/channels/:channelId/messages/:messageId', (c) => {
    const { channelId, messageId } = c.req.param()
    const message = getMessage(db, messageId, baseUrl)
    if (message && message.channel_id !== channelId) {
      const err = discordError(
        DiscordErrorCode.UNKNOWN_MESSAGE,
        'Unknown Message',
        404
      )
      return c.json(err.body, 404)
    }
    const msg = requireEntity(
      c,
      message,
      DiscordErrorCode.UNKNOWN_MESSAGE,
      'Unknown Message'
    )
    return msg instanceof Response ? msg : c.json(msg)
  })

  // POST /channels/:channelId/messages — Send a message
  app.post('/channels/:channelId/messages', async (c) => {
    const { channelId } = c.req.param()

    const channel = requireEntity(
      c,
      getChannel(db, channelId),
      DiscordErrorCode.UNKNOWN_CHANNEL,
      'Unknown Channel'
    )
    if (channel instanceof Response) return channel

    let bot = c.get('bot')
    // If auth middleware wasn't applied (e.g. in unit tests), fall back to a
    // direct token lookup so the author can still be resolved.
    if (!bot) {
      const authHeader = c.req.header('Authorization')
      if (authHeader) {
        bot = db
          .prepare('SELECT * FROM bots WHERE token = ?')
          .get(authHeader) as BotRecord | undefined
      }
    }
    const authorId = bot?.user_id ?? '000000000000000000'
    const authorToken = bot?.token ?? ''

    const contentType = c.req.header('content-type') ?? ''
    let payload: Record<string, unknown>
    const attachmentFiles: {
      name: string
      data: ArrayBuffer
      type: string
    }[] = []

    if (contentType.includes('multipart/form-data')) {
      const formData = await c.req.formData()
      const payloadJson = formData.get('payload_json')
      payload = payloadJson
        ? (JSON.parse(payloadJson as string) as Record<string, unknown>)
        : {}

      for (let i = 0; i < 10; i++) {
        const file = formData.get(`files[${i}]`) as File | null
        if (!file) break
        if (file.size > 25 * 1024 * 1024) {
          const err = discordError(
            DiscordErrorCode.FILE_TOO_LARGE,
            'File uploaded exceeds the maximum size',
            400
          )
          return c.json(err.body, 400)
        }
        attachmentFiles.push({
          name: file.name,
          data: await file.arrayBuffer(),
          type: file.type || 'application/octet-stream',
        })
      }
    } else {
      payload = await parseJsonBody(c)
    }

    const hasAttachments = attachmentFiles.length > 0
    const hasPoll = payload.poll !== undefined && payload.poll !== null

    if (!hasPoll && isEmptyMessage(payload, hasAttachments)) {
      const err = discordError(
        DiscordErrorCode.EMPTY_MESSAGE,
        'Cannot send an empty message',
        400
      )
      return c.json(err.body, 400)
    }

    const errors = validateMessageCreate(payload, hasAttachments)
    if (hasPoll) {
      Object.assign(
        errors,
        validatePollCreate(payload.poll as PollCreatePayloadField)
      )
    }
    if (Object.keys(errors).length > 0) {
      return c.json(validationError(errors).body, 400)
    }

    const messageId = generateSnowflake()

    const directory = path.join(uploadPath, channelId, messageId)
    const attachments = []
    try {
      if (attachmentFiles.length > 0)
        await mkdir(directory, { recursive: true })
      for (const file of attachmentFiles) {
        await writeFile(path.join(directory, file.name), Buffer.from(file.data))
        attachments.push({
          id: generateSnowflake(),
          filename: file.name,
          size: file.data.byteLength,
          contentType: file.type,
          filePath: path.join(channelId, messageId, file.name),
        })
      }

      const msg = createMessage(
        db,
        {
          messageId,
          channelId,
          authorId,
          authorToken,
          content: payload.content as string | undefined,
          tts: payload.tts as boolean | undefined,
          embeds: payload.embeds as unknown[] | undefined,
          messageReference: payload.message_reference as
            { message_id?: string } | undefined,
          flags: payload.flags as number | undefined,
          poll: hasPoll
            ? toPollCreateParams(payload.poll as PollCreatePayloadField)
            : undefined,
          attachments,
        },
        baseUrl
      )
      return c.json(msg)
    } catch (error) {
      if (
        attachmentFiles.length > 0 &&
        !db.prepare('SELECT 1 FROM messages WHERE id = ?').get(messageId)
      ) {
        await rm(directory, { recursive: true, force: true })
      }
      throw error
    }
  })

  // PATCH /channels/:channelId/messages/:messageId — Edit a message
  app.patch('/channels/:channelId/messages/:messageId', async (c) => {
    const { channelId, messageId } = c.req.param()
    const bot = c.get('bot')

    const existing = requireEntity(
      c,
      getMessage(db, messageId, baseUrl),
      DiscordErrorCode.UNKNOWN_MESSAGE,
      'Unknown Message'
    )
    if (existing instanceof Response) return existing
    if (existing.channel_id !== channelId) {
      const err = discordError(
        DiscordErrorCode.UNKNOWN_MESSAGE,
        'Unknown Message',
        404
      )
      return c.json(err.body, 404)
    }

    if (bot && existing.author.id !== bot.user_id) {
      const err = discordError(
        DiscordErrorCode.CANNOT_EDIT_OTHER,
        'Cannot edit a message authored by another user',
        403
      )
      return c.json(err.body, 403)
    }

    const payload = (await parseJsonBody(c)) as Pick<
      MessageCreatePayload,
      'content' | 'embeds'
    >

    const errors = validateMessageCreate(payload)
    if (Object.keys(errors).length > 0) {
      return c.json(validationError(errors).body, 400)
    }

    const updated = updateMessage(db, messageId, payload, baseUrl)
    return c.json(updated)
  })

  // DELETE /channels/:channelId/messages/:messageId — Delete a message
  // Unlike PATCH (which enforces authorship), deletion is intentionally not
  // ownership-guarded: the mock does not model MANAGE_MESSAGES, and real
  // Discord permits deleting other users' messages with that permission.
  app.delete('/channels/:channelId/messages/:messageId', (c) => {
    const { channelId, messageId } = c.req.param()
    const deleted = deleteMessage(db, messageId, channelId)
    if (!deleted) {
      const err = discordError(
        DiscordErrorCode.UNKNOWN_MESSAGE,
        'Unknown Message',
        404
      )
      return c.json(err.body, 404)
    }
    return c.body(null, 204)
  })

  // POST /channels/:channelId/messages/bulk-delete — Bulk delete messages
  app.post('/channels/:channelId/messages/bulk-delete', async (c) => {
    const { channelId } = c.req.param()
    // JSON.parse converts 19-digit Snowflake integers to floating point and
    // loses precision (JavaScript number behavior). Libraries like discord.py
    // send Snowflakes as raw numbers, so extract them from the raw text with
    // a regex to preserve precision.
    const rawBody = await c.req.text()
    const messagesMatch = /"messages"\s*:\s*\[([^\]]*)\]/.exec(rawBody)
    const messages: string[] = messagesMatch
      ? (messagesMatch[1].match(/\d+/g) ?? [])
      : []

    if (messages.length < 2 || messages.length > 100) {
      const err = discordError(
        DiscordErrorCode.INVALID_BULK_DELETE,
        'Provided too many messages to delete',
        400
      )
      return c.json(err.body, 400)
    }

    for (const msgId of messages) {
      if (isTooOldForBulkDelete(db, msgId)) {
        const err = discordError(
          DiscordErrorCode.MESSAGE_TOO_OLD,
          'A message provided was too old to bulk delete',
          400
        )
        return c.json(err.body, 400)
      }
    }

    for (const msgId of messages) {
      // Scope deletion to this channel so IDs belonging to other channels are
      // not removed by a bulk-delete targeting a different channel.
      deleteMessage(db, msgId, channelId)
    }

    return c.body(null, 204)
  })

  // POST /channels/:channelId/messages/:messageId/crosspost — Crosspost an announcement channel message
  app.post('/channels/:channelId/messages/:messageId/crosspost', (c) => {
    const { channelId, messageId } = c.req.param()

    const channel = requireEntity(
      c,
      getChannel(db, channelId),
      DiscordErrorCode.UNKNOWN_CHANNEL,
      'Unknown Channel'
    )
    if (channel instanceof Response) return channel

    const existing = requireEntity(
      c,
      getMessage(db, messageId, baseUrl),
      DiscordErrorCode.UNKNOWN_MESSAGE,
      'Unknown Message'
    )
    if (existing instanceof Response) return existing

    if (channel.type !== 5) {
      const err = discordError(
        DiscordErrorCode.CANNOT_EXECUTE_ON_THIS_CHANNEL_TYPE,
        'Cannot execute action on this channel type',
        400
      )
      return c.json(err.body, 400)
    }

    const updated = updateMessage(
      db,
      messageId,
      { flags: existing.flags | MESSAGE_FLAGS.CROSSPOSTED },
      baseUrl
    )
    return c.json(updated)
  })

  return app
}
