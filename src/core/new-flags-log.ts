import { Collections, DiscordErrorCodes, Settings } from '@app/constants';
import { FlagsEntity } from '@app/entities';
import { captureException } from '@sentry/node';
import { ContainerBuilder, MessageFlags, WebhookClient, escapeMarkdown, time } from 'discord.js';
import pluralize from 'pluralize';
import { flagSourceDetail, flagSourceHeading } from '../helper/flags.helper.js';
import { cluster, sift, unique } from 'radash';
import type { Enqueuer } from './enqueuer.js';

// Flags written together (one command, one rule run) arrive a few ms apart, so wait for the whole batch.
const WAIT_MS = 5_000;
// Components V2 allow about 4,000 characters of text in a message, and a player line runs up to ~140.
const FLAGS_PER_MESSAGE = 20;

interface LogConfig {
  channelId: string;
  webhook: { id: string; token: string } | null;
  strikePing?: { roleId: string; points: number } | null;
}

/** Flags from the same rule and event, or from one person's batch, post as one message. */
const batchKey = (flag: FlagsEntity) =>
  flag.source
    ? `rule:${flag.source.ruleId.toString()}:${flag.source.eventId}`
    : `user:${flag.user}:${flag.flagType}:${flag.reason}`;

/** Posts every new flag, from the bot, the dashboard or an auto strike rule, in the new flags log. */
export class NewFlagsLog {
  private pending = new Map<string, { flags: FlagsEntity[]; timer: NodeJS.Timeout }>();

  public constructor(private readonly enqueuer: Enqueuer) {}

  private get client() {
    return this.enqueuer.client;
  }

  /** Holds a new flag briefly, so one event or batch posts as one message. */
  public queue(flag: FlagsEntity) {
    // Every shard reads the change stream. Only the shard holding the server posts.
    if (!this.client.guilds.cache.has(flag.guild) || !this.config(flag.guild)) return;

    const key = `${flag.guild}:${batchKey(flag)}`;
    const pending = this.pending.get(key);
    if (pending) clearTimeout(pending.timer);
    const flags = [...(pending?.flags ?? []), flag];
    const timer = setTimeout(() => {
      this.pending.delete(key);
      this.post(flag.guild, flags).catch((error) => captureException(error));
    }, WAIT_MS);
    this.pending.set(key, { flags, timer });
  }

  private config(guildId: string) {
    return this.client.settings.get<LogConfig | null>(guildId, Settings.NEW_FLAGS_LOG, null);
  }

  private async post(guildId: string, flags: FlagsEntity[]) {
    const config = this.config(guildId);
    if (!config) return;
    // double posting prevention for custom bots
    if (this.client.settings.hasCustomBot(guildId) && !this.client.isCustom()) return;

    // A webhook sends to a thread only with threadId. A forum itself would get a new post per batch.
    const channel = await this.client.util.fetchChannel(config.channelId);
    if (!channel || channel.isThreadOnly()) return;
    const webhook = await this.webhook(guildId, config);
    if (!webhook) return;

    const links = await this.client.db
      .collection(Collections.PLAYER_LINKS)
      .find({ tag: { $in: flags.map((flag) => flag.tag) } }, { projection: { tag: 1, userId: 1 } })
      .toArray();
    const userIds = new Map(links.map((link) => [link.tag, link.userId]));
    const reached = config.strikePing
      ? await this.reachedStrikePoints(guildId, flags, config.strikePing.points)
      : new Map<string, number>();

    for (const batch of cluster(flags, FLAGS_PER_MESSAGE)) {
      const mentioned = unique(sift(batch.map((flag) => userIds.get(flag.tag))));
      const ping = config.strikePing && this.strikePingText(batch, reached, config.strikePing);
      try {
        // Mentions inside a Components V2 message ping the players, so no separate content line.
        await webhook.send({
          flags: MessageFlags.IsComponentsV2,
          withComponents: true,
          components: [this.message(batch, userIds, ping || null)],
          allowedMentions: { users: mentioned, roles: ping ? [config.strikePing!.roleId] : [] },
          threadId: channel.isThread() ? channel.id : undefined
        });
      } catch (error) {
        if (error.code === DiscordErrorCodes.UNKNOWN_WEBHOOK) {
          await this.client.settings.set(guildId, Settings.NEW_FLAGS_LOG, {
            ...config,
            webhook: null
          });
        }
        throw error;
      }
    }
  }

  /**
   * Players whose active strike points reached `points` with these flags, and their new total.
   * Comparing before and after the batch pings each crossing once, not on every later strike.
   */
  private async reachedStrikePoints(guildId: string, flags: FlagsEntity[], points: number) {
    const added = new Map<string, number>();
    for (const flag of flags) {
      if (flag.flagType !== 'strike') continue;
      added.set(flag.tag, (added.get(flag.tag) ?? 0) + (flag.flagImpact ?? 1));
    }
    if (!added.size) return new Map<string, number>();

    const totals = await this.client.db
      .collection<FlagsEntity>(Collections.FLAGS)
      .aggregate<{ _id: string; total: number }>([
        {
          $match: {
            guild: guildId,
            flagType: 'strike',
            tag: { $in: [...added.keys()] },
            $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }]
          }
        },
        { $group: { _id: '$tag', total: { $sum: { $ifNull: ['$flagImpact', 1] } } } }
      ])
      .toArray();

    return new Map(
      totals
        .filter(({ _id, total }) => total >= points && total - added.get(_id)! < points)
        .map(({ _id, total }) => [_id, total])
    );
  }

  /** The role ping for players in this message who reached the points, or null for none. */
  private strikePingText(
    flags: FlagsEntity[],
    reached: Map<string, number>,
    strikePing: { roleId: string; points: number }
  ) {
    const players = unique(
      flags.filter((flag) => reached.has(flag.tag)),
      (flag) => flag.tag
    );
    if (!players.length) return null;

    const heading = `**Reached ${pluralize('strike point', strikePing.points, true)}** <@&${strikePing.roleId}>`;
    const lines = players.map(
      (flag) =>
        `\u200e**${escapeMarkdown(flag.name)}** (${flag.tag}) · ${pluralize('point', reached.get(flag.tag), true)}`
    );
    return [heading, ...lines].join('\n');
  }

  /** The saved webhook, or one made now: the dashboard can save the log before the channel has one. */
  private async webhook(guildId: string, config: LogConfig) {
    if (config.webhook) return new WebhookClient(config.webhook);

    const channel = this.client.util.getTextBasedChannel(config.channelId);
    if (!channel) return null;
    const webhook = await this.client.storage.getWebhook(
      channel.isThread() ? channel.parent! : channel
    );
    if (!webhook?.token) return null;

    const saved = { id: webhook.id, token: webhook.token };
    await this.client.settings.set(guildId, Settings.NEW_FLAGS_LOG, { ...config, webhook: saved });
    return new WebhookClient(saved);
  }

  private message(flags: FlagsEntity[], userIds: Map<string, string>, ping: string | null) {
    const [first] = flags;
    const kind = first.flagType === 'ban' ? 'ban' : 'strike';
    const heading = first.source
      ? flagSourceHeading(first.source)
      : `${flags.length} new ${pluralize(kind, flags.length)}`;

    const players = flags.map((flag) => {
      const userId = userIds.get(flag.tag);
      const parts = [
        `\u200e[${escapeMarkdown(flag.name)} (${flag.tag})](http://cprk.us/p/${flag.tag.replace('#', '')})${userId ? ` <@${userId}>` : ''}`
      ];
      if (flag.source) parts.push(flagSourceDetail(flag.source));
      if (kind === 'strike' && flag.flagImpact > 1)
        parts.push(`counts as ${flag.flagImpact} strikes`);
      return parts.join(' · ');
    });

    const details = [`**Reason**`, first.reason];
    if (first.expiresAt) details.push('', `Expires ${time(first.expiresAt, 'R')}`);
    const footer = first.source
      ? `Auto ${pluralize(kind, flags.length)}`
      : `Added by ${first.displayName || first.username}`;

    const container = new ContainerBuilder()
      .setAccentColor(0xeb3508)
      .addTextDisplayComponents((text) => text.setContent(`### ${heading}`))
      .addTextDisplayComponents((text) => text.setContent(players.join('\n')));
    if (ping) {
      container
        .addSeparatorComponents((separator) => separator)
        .addTextDisplayComponents((text) => text.setContent(ping));
    }
    return container
      .addSeparatorComponents((separator) => separator)
      .addTextDisplayComponents((text) => text.setContent(details.join('\n')))
      .addTextDisplayComponents((text) => text.setContent(`-# ${footer}`));
  }
}
