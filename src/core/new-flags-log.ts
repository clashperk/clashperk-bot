import { Collections, DiscordErrorCodes, Settings } from '@app/constants';
import { FlagsEntity } from '@app/entities';
import { captureException } from '@sentry/node';
import { EmbedBuilder, WebhookClient, time } from 'discord.js';
import pluralize from 'pluralize';
import { cluster, sift, unique } from 'radash';
import type { Enqueuer } from './enqueuer.js';

// Flags written together (one command, one rule run) arrive a few ms apart, so wait for the whole batch.
const WAIT_MS = 5_000;
const FLAGS_PER_MESSAGE = 25;

type FlagSource = NonNullable<FlagsEntity['source']>;

const TRIGGER_LABELS: Record<FlagSource['trigger'], string> = {
  war_missed_attacks: 'Missed war attacks',
  cwl_missed_attacks: 'Missed CWL attacks',
  raid_attacks: 'Raid weekend',
  clan_games_points: 'Clan Games'
};

interface LogConfig {
  channelId: string;
  webhook: { id: string; token: string } | null;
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

    for (const batch of cluster(flags, FLAGS_PER_MESSAGE)) {
      const mentioned = unique(sift(batch.map((flag) => userIds.get(flag.tag))));
      try {
        await webhook.send({
          content: mentioned.map((id) => `<@${id}>`).join(' ') || undefined,
          embeds: [this.embed(batch, userIds)],
          allowedMentions: { users: mentioned },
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

  private embed(flags: FlagsEntity[], userIds: Map<string, string>) {
    const [first] = flags;
    const kind = first.flagType === 'ban' ? 'ban' : 'strike';
    const title = first.source
      ? `${TRIGGER_LABELS[first.source.trigger]}${first.source.eventName ? ` against ${first.source.eventName}` : ''}`
      : `${flags.length} new ${pluralize(kind, flags.length)}`;

    const players = flags.map((flag) => {
      const userId = userIds.get(flag.tag);
      const points = kind === 'strike' && flag.flagImpact > 1 ? ` · ${flag.flagImpact} points` : '';
      return `‎[${flag.name} (${flag.tag})](http://cprk.us/p/${flag.tag.replace('#', '')})${userId ? ` <@${userId}>` : ''}${points}`;
    });

    return new EmbedBuilder()
      .setColor(0xeb3508)
      .setTitle(title)
      .setDescription(
        [
          ...players,
          '',
          '**Reason**',
          first.reason,
          ...(first.expiresAt ? ['', `Expires ${time(first.expiresAt, 'R')}`] : [])
        ].join('\n')
      )
      .setFooter({
        text: first.source
          ? `Auto ${pluralize(kind, flags.length)}`
          : `Added by ${first.displayName || first.username}`
      });
  }
}
