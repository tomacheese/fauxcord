/**
 * Test control service
 *
 * Handles test environment setup and reset.
 */

import { randomBytes } from 'node:crypto'
import type { Database } from '../db'
import { generateSnowflake } from '../snowflake'
import { gatewayBus } from '../gateway/bus'
import { buildGuildCreatePayload } from './guilds'
import { getGuildMember } from './guild-members'
import { getChannel } from './channels'
import {
  createMessage,
  getGuildIdForChannel,
  type MessageObject,
} from './messages'
import { createInteraction } from './interactions'
import { deleteInteractionEndpoint } from './interaction-endpoints'
import type { InteractionObject } from './interactions'

/** Test setup request type */
export interface SetupRequest {
  token: string
  user?: {
    id?: string
    username?: string
    discriminator?: string
  }
  guilds?: SetupGuildRequest[]
}

/** Guild information type for test setup */
export interface SetupGuildRequest {
  id?: string
  name: string
  channels?: SetupChannelRequest[]
}

/** Channel information type for test setup */
export interface SetupChannelRequest {
  id?: string
  name: string
  type?: number
}

/** Test setup response type */
export interface SetupResponse {
  token: string
  user: { id: string; username: string }
  guilds: {
    id: string
    name: string
    channels: { id: string; name: string; type: number }[]
  }[]
}

/**
 * Sets up the test environment.
 * @param db - Database
 * @param request - Setup request
 * @returns Setup result
 * @throws Error if the token is already registered
 */
export function setupTestEnvironment(
  db: Database,
  request: SetupRequest
): SetupResponse {
  // Duplicate token check
  const existing = db
    .prepare('SELECT token FROM bots WHERE token = ?')
    .get(request.token)
  if (existing) {
    throw new Error('CONFLICT')
  }

  const userId = request.user?.id ?? generateSnowflake()
  const username = request.user?.username ?? 'MockBot'
  const discriminator = request.user?.discriminator ?? '0'

  // Gateway events to broadcast once the transaction below commits. Collecting
  // them here (instead of emitting inline) avoids broadcasting state that a
  // later statement in the same transaction could still roll back.
  const pendingEvents: (() => void)[] = []

  // Run inside a transaction so that a partial setup state
  // (e.g. only the Bot registered) is not left behind if an error occurs midway
  const setup = db.transaction((): SetupResponse => {
    // Create the user. ON CONFLICT forces bot=1 rather than leaving the
    // existing row untouched -- POST /_test/users can register this same id
    // beforehand as a non-bot user (bot=0), and this row is now the bot's
    // own account, so it must win regardless of what existed before.
    db.prepare(
      `INSERT INTO users (id, username, discriminator, bot) VALUES (?, ?, ?, 1)
       ON CONFLICT(id) DO UPDATE SET bot = 1`
    ).run(userId, username, discriminator)

    // Create the bot
    db.prepare(
      'INSERT INTO bots (token, user_id, username, discriminator) VALUES (?, ?, ?, ?)'
    ).run(request.token, userId, username, discriminator)

    const guildsResponse: SetupResponse['guilds'] = []

    const guildRequests = request.guilds ?? []
    for (const guildReq of guildRequests) {
      const guildId = guildReq.id ?? generateSnowflake()

      // Create the guild (if the same ID still exists, overwrite its contents and reuse it = idempotent)
      db.prepare(
        `INSERT INTO guilds (id, name, owner_id, bot_token) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           owner_id = excluded.owner_id,
           bot_token = excluded.bot_token`
      ).run(guildId, guildReq.name, userId, request.token)

      pendingEvents.push(() => {
        // The guild row was just inserted/updated above within this same
        // transaction, so `buildGuildCreatePayload` should never actually
        // return null here -- but it's still guarded explicitly (rather than
        // cast past the type checker) so a future refactor that breaks that
        // invariant fails loudly instead of broadcasting a null payload.
        const guild = buildGuildCreatePayload(db, guildId)
        if (!guild) return
        gatewayBus.emit('guild.create', {
          guild: guild as unknown as Record<string, unknown>,
        })
      })

      // Auto-create the @everyone role (Discord API spec: every guild always has @everyone)
      // The @everyone role ID is identical to the guild ID
      db.prepare(
        `INSERT OR IGNORE INTO roles (id, guild_id, name, permissions, position, color, hoist, mentionable)
         VALUES (?, ?, '@everyone', '1071698660929', 0, 0, 0, 0)`
      ).run(guildId, guildId)

      // Register the bot as a member of the guild it owns. On real Discord, a
      // bot present in a guild always shows up in that guild's member list;
      // without this row, GET/PATCH/PUT/DELETE /guilds/{id}/members/{bot_id}*
      // 404 for the bot itself, breaking any client library flow that
      // manages the bot's own guild member (e.g. self role assignment).
      db.prepare(
        'INSERT OR IGNORE INTO guild_members (guild_id, user_id) VALUES (?, ?)'
      ).run(guildId, userId)

      pendingEvents.push(() => {
        gatewayBus.emit('guild.member.add', {
          guildId,
          member: getGuildMember(db, guildId, userId) as unknown as Record<
            string,
            unknown
          >,
        })
      })

      const channelsResponse: { id: string; name: string; type: number }[] = []

      const channelRequests = guildReq.channels ?? []
      for (const channelReq of channelRequests) {
        const channelId = channelReq.id ?? generateSnowflake()
        const channelType = channelReq.type ?? 0

        // Create the channel (if the same ID still exists, overwrite its contents and reuse it = idempotent)
        db.prepare(
          `INSERT INTO channels (id, guild_id, name, type) VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             guild_id = excluded.guild_id,
             name = excluded.name,
             type = excluded.type`
        ).run(channelId, guildId, channelReq.name, channelType)

        channelsResponse.push({
          id: channelId,
          name: channelReq.name,
          type: channelType,
        })
      }

      guildsResponse.push({
        id: guildId,
        name: guildReq.name,
        channels: channelsResponse,
      })
    }

    return {
      token: request.token,
      user: { id: userId, username },
      guilds: guildsResponse,
    }
  })

  const result = setup()
  // Emit only after the transaction has committed successfully.
  for (const emit of pendingEvents) emit()
  return result
}

/**
 * Deletes a bot token and all of its related data.
 * @param db - Database
 * @param token - Bot token to delete
 * @returns true on successful deletion
 */
export function deleteTestSetup(db: Database, token: string): boolean {
  const bot = db
    .prepare('SELECT user_id FROM bots WHERE token = ?')
    .get(token) as { user_id: string } | undefined
  if (!bot) return false

  // Related Guilds/Channels/Messages, plus guild-scoped
  // application_commands/application_command_permissions rows, are also
  // deleted via cascade delete (guilds.bot_token -> bots ON DELETE CASCADE,
  // application_commands.guild_id -> guilds ON DELETE CASCADE). Global-scope
  // application_commands and every interactions row have no FK to bots
  // (there is no applications table), so they are cleaned up explicitly.
  db.prepare('DELETE FROM bots WHERE token = ?').run(token)
  db.prepare(
    'DELETE FROM application_commands WHERE application_id = ? AND guild_id IS NULL'
  ).run(bot.user_id)
  db.prepare('DELETE FROM interactions WHERE application_id = ?').run(
    bot.user_id
  )
  deleteInteractionEndpoint(db, bot.user_id)
  return true
}

/**
 * Resets test data (tokens, guilds, and channels are kept).
 * @param db - Database
 * @param token - Bot token to reset (all tokens if omitted)
 */
export function resetTestData(db: Database, token?: string): void {
  if (token) {
    const bot = db
      .prepare('SELECT user_id FROM bots WHERE token = ?')
      .get(token) as { user_id: string } | undefined

    // Reset only the messages and webhooks of the specified token
    db.prepare('DELETE FROM messages WHERE author_token = ?').run(token)
    db.prepare(
      `DELETE FROM webhooks WHERE channel_id IN (
         SELECT c.id FROM channels c
         JOIN guilds g ON g.id = c.guild_id
         WHERE g.bot_token = ?
       )`
    ).run(token)
    db.prepare(
      `DELETE FROM invites WHERE channel_id IN (
         SELECT c.id FROM channels c
         JOIN guilds g ON g.id = c.guild_id
         WHERE g.bot_token = ?
       )`
    ).run(token)
    // application_commands/application_command_permissions are persistent
    // registration data and are deliberately NOT reset here.
    if (bot) {
      db.prepare('DELETE FROM interactions WHERE application_id = ?').run(
        bot.user_id
      )
    }
  } else {
    // Reset all data (the tables themselves are kept)
    db.exec('DELETE FROM messages')
    db.exec('DELETE FROM webhooks')
    db.exec('DELETE FROM invites')
    db.exec('DELETE FROM reactions')
    db.exec('DELETE FROM pins')
    db.exec('DELETE FROM embeds')
    db.exec('DELETE FROM attachments')
    db.exec('DELETE FROM interactions')
  }
}

/**
 * Retrieves all messages in a channel in the test format.
 * @param db - Database
 * @param channelId - Channel ID
 * @returns List of messages
 */
export function getTestMessages(
  db: Database,
  channelId: string
): {
  id: string
  content: string
  author_token: string | null
  created_at: string
}[] {
  return db
    .prepare(
      'SELECT id, content, author_token, created_at FROM messages WHERE channel_id = ? ORDER BY id'
    )
    .all(channelId) as {
    id: string
    content: string
    author_token: string | null
    created_at: string
  }[]
}

/** Request payload for registering a non-bot test user */
export interface CreateTestUserRequest {
  id?: string
  username: string
  discriminator?: string
}

/** Response for a newly registered non-bot test user */
export interface CreateTestUserResponse {
  id: string
  username: string
  discriminator: string
}

/**
 * Registers a non-bot user for testing (e.g. to later author an injected
 * message via injectTestMessage). Unlike POST /_test/setup, an explicit ID
 * collision is a hard error -- this endpoint never silently reuses an
 * existing row, since callers are expected to track the users they create.
 * @param db - Database
 * @param request - User creation request
 * @returns Created user info
 * @throws Error with message 'CONFLICT' if the explicit ID already exists
 */
export function createTestUser(
  db: Database,
  request: CreateTestUserRequest
): CreateTestUserResponse {
  const id = request.id ?? generateSnowflake()
  const discriminator = request.discriminator ?? '0'

  if (request.id) {
    const existing = db
      .prepare('SELECT id FROM users WHERE id = ?')
      .get(request.id)
    if (existing) {
      throw new Error('CONFLICT')
    }
  }

  db.prepare(
    'INSERT INTO users (id, username, discriminator, bot) VALUES (?, ?, ?, 0)'
  ).run(id, request.username, discriminator)

  return { id, username: request.username, discriminator }
}

/** Request payload for injecting a message authored by a pre-registered user */
export interface InjectTestMessageRequest {
  content: string
  author: { id: string }
}

/**
 * Injects a message into a channel, authored by a pre-registered user
 * (typically a non-bot user created via createTestUser), letting a caller
 * pick an arbitrary non-bot author -- unlike the bot/webhook message paths,
 * which always resolve the author to a bot/webhook account.
 *
 * If the channel belongs to a guild, the author is also registered as a
 * guild member (INSERT OR IGNORE), matching how a real Discord member
 * would already be present before posting.
 * @param db - Database
 * @param channelId - Target channel ID
 * @param request - Message injection request
 * @param baseUrl - Base URL (for attachment URL generation)
 * @returns Created message object, or an error code when the channel or
 * author is unknown
 */
export function injectTestMessage(
  db: Database,
  channelId: string,
  request: InjectTestMessageRequest,
  baseUrl: string
): MessageObject | 'UNKNOWN_CHANNEL' | 'UNKNOWN_USER' {
  const channel = getChannel(db, channelId)
  if (!channel) return 'UNKNOWN_CHANNEL'

  const author = db
    .prepare('SELECT id FROM users WHERE id = ?')
    .get(request.author.id)
  if (!author) return 'UNKNOWN_USER'

  const guildId = getGuildIdForChannel(db, channelId)
  if (guildId) {
    db.prepare(
      'INSERT OR IGNORE INTO guild_members (guild_id, user_id) VALUES (?, ?)'
    ).run(guildId, request.author.id)
  }

  return createMessage(
    db,
    {
      channelId,
      authorId: request.author.id,
      // Neither a real bot token nor the webhook sentinel value, so this
      // message resolves to a plain, non-bot, non-webhook author.
      authorToken: '',
      messageId: generateSnowflake(),
      content: request.content,
    },
    baseUrl
  )
}

/** Request body accepted by POST /_test/interactions */
export interface TestInteractionRequest {
  application_id: string
  /**
   * Interaction type: 2 APPLICATION_COMMAND (default), 3 MESSAGE_COMPONENT,
   * 4 APPLICATION_COMMAND_AUTOCOMPLETE, 5 MODAL_SUBMIT
   */
  type?: number
  /** Command name (types 2 and 4) */
  command_name?: string
  guild_id?: string
  channel_id?: string
  user_id?: string
  /** Command option values (types 2 and 4) */
  options?: Record<string, unknown>[]
  /** custom_id of the clicked component or submitted modal (types 3 and 5) */
  custom_id?: string
  /** Component type for type 3 (default: 2, button) */
  component_type?: number
  /** Selected values for select-menu components (type 3) */
  values?: string[]
  /** Submitted modal components (type 5) */
  components?: Record<string, unknown>[]
  /** Message the component belongs to (type 3) */
  message_id?: string
}

/** Interaction types that are tied to a registered command */
const COMMAND_INTERACTION_TYPES = new Set([2, 4])

/** Interaction types driven by a custom_id instead of a command */
const CUSTOM_ID_INTERACTION_TYPES = new Set([3, 5])

/** Result of a test-interaction creation attempt */
export type CreateTestInteractionResult =
  | { ok: true; interaction: InteractionObject }
  | {
      ok: false
      reason: 'unknown_command' | 'unknown_message' | 'invalid_request'
    }

/**
 * Simulates a component (type 3) or modal-submit (type 5) interaction.
 * @param db - Database
 * @param request - Test interaction request body
 * @param baseUrl - Base URL (for the embedded source message)
 * @returns The created interaction, or the reason it was rejected
 */
function createCustomIdInteraction(
  db: Database,
  request: TestInteractionRequest,
  baseUrl?: string
): CreateTestInteractionResult {
  if (typeof request.custom_id !== 'string' || request.custom_id === '') {
    return { ok: false, reason: 'invalid_request' }
  }
  if (
    request.message_id &&
    !db.prepare('SELECT 1 FROM messages WHERE id = ?').get(request.message_id)
  ) {
    return { ok: false, reason: 'unknown_message' }
  }
  const type = request.type ?? 3

  const data: Record<string, unknown> =
    type === 3
      ? {
          custom_id: request.custom_id,
          component_type: request.component_type ?? 2,
          ...(request.values && { values: request.values }),
        }
      : { custom_id: request.custom_id, components: request.components ?? [] }

  const interaction = createInteraction(db, {
    interactionId: generateSnowflake(),
    applicationId: request.application_id,
    token: randomBytes(48).toString('base64url'),
    type,
    guildId: request.guild_id,
    channelId: request.channel_id,
    data,
    userId: request.user_id ?? generateSnowflake(),
    messageId: type === 3 ? request.message_id : undefined,
    baseUrl,
  })
  return { ok: true, interaction }
}

/** Minimal row shape needed to resolve a command by name */
interface CommandIdRow {
  id: string
}

/**
 * Simulates an interaction against a registered command, without a real
 * Discord client. Prefers a guild-scoped command match (when `guild_id` is
 * given) and falls back to a global command of the same name; a request
 * with no `guild_id` only ever matches a global command.
 * Component (type 3) and modal-submit (type 5) interactions need no command
 * and are identified by `custom_id` instead.
 * @param db - Database
 * @param request - Test interaction request body
 * @param baseUrl - Base URL (for the embedded source message)
 * @returns The created interaction, or the reason it was rejected
 */
export function createTestInteraction(
  db: Database,
  request: TestInteractionRequest,
  baseUrl?: string
): CreateTestInteractionResult {
  const type = request.type ?? 2
  if (CUSTOM_ID_INTERACTION_TYPES.has(type)) {
    return createCustomIdInteraction(db, request, baseUrl)
  }
  if (!COMMAND_INTERACTION_TYPES.has(type) || !request.command_name) {
    return { ok: false, reason: 'invalid_request' }
  }

  const guildCommand = request.guild_id
    ? (db
        .prepare(
          'SELECT id FROM application_commands WHERE application_id = ? AND guild_id = ? AND name = ?'
        )
        .get(request.application_id, request.guild_id, request.command_name) as
        CommandIdRow | undefined)
    : undefined

  const globalCommand = guildCommand
    ? undefined
    : (db
        .prepare(
          'SELECT id FROM application_commands WHERE application_id = ? AND guild_id IS NULL AND name = ?'
        )
        .get(request.application_id, request.command_name) as
        CommandIdRow | undefined)

  const command = guildCommand ?? globalCommand
  if (!command) return { ok: false, reason: 'unknown_command' }

  const userId = request.user_id ?? generateSnowflake()
  const interactionId = generateSnowflake()
  // Interaction tokens authorize the callback/followup endpoints on their
  // own (no bot-token auth), so use a CSPRNG rather than a predictable
  // Snowflake-derived value, matching webhook token generation.
  const interactionToken = randomBytes(48).toString('base64url')

  const interaction = createInteraction(db, {
    interactionId,
    applicationId: request.application_id,
    token: interactionToken,
    type,
    guildId: request.guild_id,
    channelId: request.channel_id,
    commandId: command.id,
    data: { options: request.options ?? [] },
    userId,
  })

  return { ok: true, interaction }
}
