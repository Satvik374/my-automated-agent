/**
 * Discord side.
 *
 * HOW IT AVOIDS WASTING TOKENS: the bot holds a Gateway websocket. Discord
 * pushes MESSAGE_CREATE frames the instant a message is posted, so there is no
 * polling loop and the AI is only called for messages that pass the rules below.
 *
 * Default behaviour: every DM is answered, and in servers only messages that
 * @mention the bot (that single rule removes most of the token spend).
 */
import { ChannelType, Client, Events, GatewayIntentBits, Partials } from 'discord.js';
import { buildDiscordSystemPrompt } from './llm.js';
import { chunk } from './util.js';

/** AI text is untrusted (prompt injection): it must never ping @everyone, roles or users. */
export const DISCORD_ALLOWED_MENTIONS = Object.freeze({ parse: [], repliedUser: false });

export function stripBotMention(content, botUserId) {
  return String(content ?? '')
    .replace(new RegExp(`<@!?${botUserId}>`, 'g'), ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isDm(channel) {
  return channel?.type === ChannelType.DM || channel?.type === ChannelType.GroupDM;
}

/**
 * Decides whether a Discord message should reach the AI at all.
 * Pure function - no network, no tokens - so it is easy to test.
 */
export function classifyMessage(message, { config, botUserId }) {
  const channelId = message.channel?.id ?? '';
  const dm = isDm(message.channel);

  if (message.author?.bot) return { respond: false, reason: 'author-is-bot' };
  if (message.author?.id === botUserId || message.system) return { respond: false, reason: 'from-self' };
  if (config.discord.ignoredChannelIds.includes(channelId)) return { respond: false, reason: 'ignored-channel' };

  const restricted = config.discord.allowedChannelIds.length > 0;
  if (dm) {
    if (!config.discord.replyToDms) return { respond: false, reason: 'dms-disabled' };
    return { respond: true, dm: true, channelId };
  }

  if (restricted && !config.discord.allowedChannelIds.includes(channelId)) {
    return { respond: false, reason: 'channel-not-allowed' };
  }
  if (config.discord.requireMention) {
    const mentionsBot = message.mentions?.users?.has?.(botUserId) ?? false;
    if (!mentionsBot) return { respond: false, reason: 'no-mention' };
  }
  return { respond: true, dm: false, channelId };
}

export function buildDiscordPrompt({ message, botUserId, dm }) {
  const author = message.author?.globalName || message.author?.username || 'unknown user';
  const content = stripBotMention(message.content, botUserId) || '(no text)';
  const attachments = [...(message.attachments?.values?.() ?? [])].map((a) => a.name ?? 'file');
  return [
    dm ? 'Direct message on Discord.' : `Message in ${message.channel?.name ? `#${message.channel.name}` : 'a channel'} on Discord, where the bot was mentioned.`,
    `Author: ${author}`,
    attachments.length ? `Attachments you cannot read: ${attachments.join(', ')}` : '',
    '',
    content,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Local per-channel rate limit so a spam burst cannot drain the AI budget. */
export function createRateLimiter(maxPerMinute) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= maxPerMinute) {
      hits.set(key, recent);
      return false;
    }
    recent.push(now);
    hits.set(key, recent);
    return true;
  };
}

export function startDiscordBot({ config, logger, queue, llm, memory, stats }) {
  const state = { ready: false, tag: null, ping: null, lastError: null, reconnects: 0 };
  stats.discord = Object.assign({ messages: 0, replies: 0, skipped: 0, errors: 0 }, stats.discord);

  const allowed = createRateLimiter(config.discord.maxRepliesPerChannelPerMinute);
  const systemPrompt = buildDiscordSystemPrompt(config);

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel, Partials.Message],
  });

  const replyToChannel = async (message, text) => {
    const parts = chunk(text, config.discord.maxChars);
    await message.reply({ content: parts[0], allowedMentions: DISCORD_ALLOWED_MENTIONS });
    for (const part of parts.slice(1)) {
      await message.channel.send({ content: part, allowedMentions: DISCORD_ALLOWED_MENTIONS });
    }
  };

  async function answer(message, { dm }) {
    const key = `discord:${message.channel.id}:${message.author.id}`;
    const history = memory.get(key);

    logger.info(`answering Discord message from ${message.author.username}`, {
      dm,
      channel: message.channel.id,
      historyTurns: history.length,
    });

    try {
      await message.channel.sendTyping().catch(() => {});
    } catch {
      /* typing indicator is best effort */
    }

    const result = await llm.complete({
      system: systemPrompt,
      history,
      prompt: buildDiscordPrompt({ message, botUserId: client.user.id, dm }),
      label: `discord:${message.author.username}`,
    });

    if (result.skipped) {
      stats.discord.skipped += 1;
      return;
    }

    const text = result.text;
    await replyToChannel(message, text);
    stats.discord.replies += 1;

    memory.append(key, 'user', `${message.author.username}: ${stripBotMention(message.content, client.user.id)}`);
    memory.append(key, 'assistant', text);
  }

  client.on(Events.MessageCreate, (message) => {
    try {
      stats.discord.messages += 1;
      if (!client.user) return;

      const verdict = classifyMessage(message, { config, botUserId: client.user.id });
      if (!verdict.respond) {
        stats.discord.skipped += 1;
        logger.debug(`ignored Discord message (${verdict.reason})`);
        return;
      }
      if (!allowed(verdict.channelId)) {
        stats.discord.skipped += 1;
        logger.warn(`channel ${verdict.channelId} hit the reply rate limit; ignoring message`);
        return;
      }

      queue.push({
        id: `discord:${message.id}`,
        key: `discord:${message.channel.id}`,
        source: 'discord',
        run: () => answer(message, { dm: verdict.dm }),
      });
    } catch (error) {
      stats.discord.errors += 1;
      state.lastError = error.message;
      logger.error(`Discord handler error: ${error.message}`);
    }
  });

  client.on(Events.ClientReady, (ready) => {
    state.ready = true;
    state.tag = ready.user.tag;
    state.lastError = null;
    logger.info(`Discord bot online as ${ready.user.tag}`, {
      guilds: ready.guilds.cache.size,
      requireMention: config.discord.requireMention,
      replyToDms: config.discord.replyToDms,
    });
  });

  client.on(Events.ShardDisconnect, (_event, id) => {
    state.ready = false;
    logger.warn(`Discord shard ${id} disconnected; discord.js will reconnect`);
  });
  client.on(Events.ShardReconnect, (_event, id) => {
    state.reconnects += 1;
    logger.info(`Discord shard ${id} reconnected`);
  });
  client.on(Events.ShardResume, (_event, id) => {
    state.ready = true;
    logger.info(`Discord shard ${id} resumed`);
  });
  client.on(Events.Error, (error) => {
    stats.discord.errors += 1;
    state.lastError = error.message;
    logger.error(`Discord client error: ${error.message}`);
  });
  client.on(Events.Invalidated, () => {
    state.lastError = 'token invalidated - generate a new DISCORD_TOKEN';
    logger.error('Discord token was invalidated. Generate a new one in the Developer Portal.');
  });
  client.on(Events.Warn, (message) => logger.warn(`Discord warning: ${message}`));

  const login = async (attempt = 0) => {
    try {
      await client.login(config.discord.token);
    } catch (error) {
      stats.discord.errors += 1;
      state.lastError = error.message;
      const fatal = /invalid token|unauthorized|disallowed intents/i.test(error.message);
      logger.error(`Discord login failed: ${error.message}`);
      if (/disallowed intents/i.test(error.message)) {
        logger.error(
          'Enable "Message Content Intent" (and Server Members) for your bot at https://discord.com/developers/applications -> Bot -> Privileged Gateway Intents.',
        );
      }
      if (fatal) return;
      const delay = Math.min(60_000, 5_000 * 2 ** attempt);
      setTimeout(() => void login(attempt + 1), delay).unref?.();
    }
  };

  void login();

  const pingTimer = setInterval(() => {
    state.ping = client.isReady() ? client.ws.ping : null;
    if (client.isReady()) state.ready = true;
  }, 30_000);
  pingTimer.unref?.();

  return {
    state,
    client,
    async stop() {
      clearInterval(pingTimer);
      try {
        await client.destroy();
      } catch {
        /* already gone */
      }
    },
  };
}
