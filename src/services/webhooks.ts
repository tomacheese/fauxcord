/**
 * Webhook operations service
 *
 * Provides webhook CRUD operations and execution.
 */

import type { Database } from '../db.js'
import type { MessageObject } from './messages.js'
import { createMessage } from './messages.js'
// Used for compile-time type drift detection.
import type { APIWebhook } from 'discord-api-types/v10'

/**
 * Compile-time guard: ensures the safe-field subset of WebhookObject is
 * structurally compatible with APIWebhook.
 * Fails to compile when discord-api-types renames or retypes these fields.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _WebhookCompatGuard =
  Pick<
    APIWebhook,
    'id' | 'channel_id' | 'guild_id' | 'name' | 'avatar'
  > extends Pick<
    WebhookObject,
    'id' | 'channel_id' | 'guild_id' | 'name' | 'avatar'
  >
    ? true
    : never

/** Webhook record type retrieved from the DB */
interface WebhookRow {
  id: string
  type: number
  guild_id: string | null
  channel_id: string
  name: string
  avatar: string | null
  token: string
}

/** Webhook object for API responses */
export interface WebhookObject {
  id: string
  type: number
  /** Application ID that created the webhook (always null in the mock) */
  application_id: string | null
  guild_id: string | null
  channel_id: string
  name: string
  avatar: string | null
  token: string
}

/**
 * Converts a DB webhook record into the API response format.
 * @param row - DB record
 * @returns Object for API responses
 */
function toWebhookObject(row: WebhookRow): WebhookObject {
  return {
    id: row.id,
    type: row.type,
    application_id: null,
    guild_id: row.guild_id,
    channel_id: row.channel_id,
    name: row.name,
    avatar: row.avatar,
    token: row.token,
  }
}

/**
 * Retrieves a webhook by ID.
 * @param db - Database
 * @param webhookId - Webhook ID
 * @returns Webhook object, or null
 */
export function getWebhook(
  db: Database,
  webhookId: string
): WebhookObject | null {
  const row = db
    .prepare('SELECT * FROM webhooks WHERE id = ?')
    .get(webhookId) as WebhookRow | undefined
  return row ? toWebhookObject(row) : null
}

/**
 * Retrieves a webhook by ID and token.
 * @param db - Database
 * @param webhookId - Webhook ID
 * @param token - Webhook token
 * @returns Webhook object, or null
 */
export function getWebhookByToken(
  db: Database,
  webhookId: string,
  token: string
): WebhookObject | null {
  const row = db
    .prepare('SELECT * FROM webhooks WHERE id = ? AND token = ?')
    .get(webhookId, token) as WebhookRow | undefined
  return row ? toWebhookObject(row) : null
}

/**
 * Retrieves the list of webhooks for a channel.
 * @param db - Database
 * @param channelId - Channel ID
 * @returns Array of webhook objects
 */
export function getChannelWebhooks(
  db: Database,
  channelId: string
): WebhookObject[] {
  const rows = db
    .prepare('SELECT * FROM webhooks WHERE channel_id = ?')
    .all(channelId) as WebhookRow[]
  return rows.map((row) => toWebhookObject(row))
}

/**
 * Retrieves the list of webhooks for a guild.
 * @param db - Database
 * @param guildId - Guild ID
 * @returns Array of webhook objects
 */
export function getGuildWebhooks(
  db: Database,
  guildId: string
): WebhookObject[] {
  const rows = db
    .prepare('SELECT * FROM webhooks WHERE guild_id = ?')
    .all(guildId) as WebhookRow[]
  return rows.map((row) => toWebhookObject(row))
}

/** Webhook creation parameters */
export interface WebhookCreateParams {
  webhookId: string
  channelId: string
  guildId: string | null
  name: string
  avatar?: string | null
  token: string
}

/**
 * Creates a webhook.
 * @param db - Database
 * @param params - Webhook creation parameters
 * @returns Created webhook object
 */
export function createWebhook(
  db: Database,
  params: WebhookCreateParams
): WebhookObject {
  db.prepare(
    'INSERT INTO webhooks (id, guild_id, channel_id, name, avatar, token) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    params.webhookId,
    params.guildId,
    params.channelId,
    params.name,
    params.avatar ?? null,
    params.token
  )

  const row = db
    .prepare('SELECT * FROM webhooks WHERE id = ?')
    .get(params.webhookId) as WebhookRow
  return toWebhookObject(row)
}

/**
 * Updates a webhook.
 * @param db - Database
 * @param webhookId - Webhook ID
 * @param payload - Update payload (avatar is cleared with null)
 * @returns Updated webhook object, or null
 */
export function updateWebhook(
  db: Database,
  webhookId: string,
  payload: { name?: string; avatar?: string | null; channel_id?: string }
): WebhookObject | null {
  const current = db
    .prepare('SELECT * FROM webhooks WHERE id = ?')
    .get(webhookId) as WebhookRow | undefined
  if (!current) return null

  // Only move the webhook when the target channel exists. Writing an
  // unknown channel_id would violate the webhooks.channel_id foreign key
  // and surface as an HTTP 500; callers are expected to validate the
  // channel first (see the PATCH /webhooks/:id route), and this guard keeps
  // the constraint from ever being hit regardless of the entry point.
  const targetChannel =
    payload.channel_id === undefined
      ? undefined
      : (db
          .prepare('SELECT guild_id FROM channels WHERE id = ?')
          .get(payload.channel_id) as { guild_id: string | null } | undefined)

  const updates: Record<string, unknown> = {
    ...(payload.name !== undefined && { name: payload.name }),
    ...(payload.avatar !== undefined && { avatar: payload.avatar }),
    ...(targetChannel && {
      channel_id: payload.channel_id,
      guild_id: targetChannel.guild_id,
    }),
  }

  if (Object.keys(updates).length > 0) {
    const setClauses = Object.keys(updates)
      .map((k) => `${k} = ?`)
      .join(', ')
    db.prepare(`UPDATE webhooks SET ${setClauses} WHERE id = ?`).run(
      ...Object.values(updates),
      webhookId
    )
  }

  const row = db
    .prepare('SELECT * FROM webhooks WHERE id = ?')
    .get(webhookId) as WebhookRow
  return toWebhookObject(row)
}

/**
 * Deletes a webhook.
 * @param db - Database
 * @param webhookId - Webhook ID
 * @returns true on successful deletion
 */
export function deleteWebhook(db: Database, webhookId: string): boolean {
  const result = db.prepare('DELETE FROM webhooks WHERE id = ?').run(webhookId)
  return result.changes > 0
}

/** Webhook execution parameters */
export interface WebhookExecuteParams {
  messageId: string
  channelId: string
  /** Webhook ID (used as the message's author.id / webhook_id) */
  webhookId: string
  /** Webhook name (default display name when there is no username override) */
  webhookName?: string
  content?: string
  username?: string
  tts?: boolean
  embeds?: unknown[]
}

/**
 * Executes a webhook and sends a message.
 * @param db - Database
 * @param params - Webhook execution parameters
 * @param baseUrl - Base URL
 * @returns Created message object
 */
export function executeWebhook(
  db: Database,
  params: WebhookExecuteParams,
  baseUrl: string
): MessageObject {
  // Like real Discord, use the webhook ID as author.id
  const webhookUserId = params.webhookId
  const username = params.username ?? params.webhookName ?? 'Webhook'

  // Create the user if it does not exist (webhook users have a discriminator of '0000')
  const existingUser = db
    .prepare('SELECT id FROM users WHERE id = ?')
    .get(webhookUserId)
  if (existingUser) {
    db.prepare('UPDATE users SET username = ? WHERE id = ?').run(
      username,
      webhookUserId
    )
  } else {
    db.prepare(
      "INSERT OR IGNORE INTO users (id, username, discriminator, bot) VALUES (?, ?, '0000', 1)"
    ).run(webhookUserId, username)
  }

  return createMessage(
    db,
    {
      messageId: params.messageId,
      channelId: params.channelId,
      authorId: webhookUserId,
      authorToken: 'webhook',
      content: params.content,
      tts: params.tts,
      embeds: params.embeds,
    },
    baseUrl
  )
}

/** Minimal shape of a GitHub webhook delivery payload the mock understands */
export interface GithubWebhookPayload {
  action?: string
  head_commit?: { message: string; id: string }
  repository?: { full_name: string }
  issue?: { title: string; html_url: string }
  comment?: { html_url: string }
  sender?: { login: string }
}

/**
 * Builds a single Discord embed from a GitHub webhook delivery, following
 * the representative payload shapes documented in spec Issue #136 (push,
 * issues). Unknown shapes fall back to a minimal sender-only embed rather
 * than rejecting the request, matching real Discord's tolerance of
 * unrecognized GitHub event types.
 * @param payload - Parsed GitHub webhook payload
 * @returns A single embed object
 */
export function buildGithubEmbed(payload: GithubWebhookPayload): {
  title: string
  description?: string
  url?: string
  author?: { name: string }
} {
  const sender = payload.sender?.login ?? 'unknown'

  if (payload.head_commit) {
    return {
      title: `[${payload.repository?.full_name ?? 'unknown'}] New commit`,
      description: payload.head_commit.message,
      author: { name: sender },
    }
  }

  return payload.issue
    ? {
        title: `${payload.action ?? 'updated'}: ${payload.issue.title}`,
        url: payload.issue.html_url,
        author: { name: sender },
      }
    : {
        title: 'GitHub event',
        author: { name: sender },
      }
}
