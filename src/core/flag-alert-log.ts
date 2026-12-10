import { Collections, UNRANKED_TIER_ID } from '@app/constants';
import { captureException } from '@sentry/node';
import { FlagsEntity } from '@app/entities';
import {
  APIMessage,
  Collection,
  EmbedBuilder,
  ForumChannel,
  MediaChannel,
  NewsChannel,
  PermissionsString,
  Snowflake,
  TextChannel,
  WebhookClient,
  WebhookMessageCreateOptions,
  time
} from 'discord.js';
import { ObjectId } from 'mongodb';
import pluralize from 'pluralize';
import { cluster, sift, unique } from 'radash';
import { Client } from '../struct/client.js';
import { HOME_BASE_LEAGUES, TOWN_HALLS } from '../util/emojis.js';
import { Util } from '../util/toolkit.js';
import { Enqueuer } from './enqueuer.js';

// Flags written together (one command, one rule run) arrive a few ms apart, so wait for the whole batch.
const NEW_FLAGS_WAIT_MS = 5_000;
const NEW_FLAGS_PER_MESSAGE = 25;

type FlagSource = NonNullable<FlagsEntity['source']>;

const TRIGGER_LABELS: Record<FlagSource['trigger'], string> = {
  war_missed_attacks: 'Missed war attacks',
  cwl_missed_attacks: 'Missed CWL attacks',
  raid_attacks: 'Raid weekend',
  clan_games_points: 'Clan Games'
};

/** Flags from the same rule and event, or from one person's batch, post as one message. */
const newFlagBatch = (flag: FlagsEntity) =>
  flag.source
    ? `rule:${flag.source.ruleId.toString()}:${flag.source.eventId}`
    : `user:${flag.user}:${flag.flagType}:${flag.reason}`;

export class FlagAlertLog {
  public cached: Collection<string, Cache> = new Collection();
  private client: Client;
  private pendingFlags = new Map<string, { flags: FlagsEntity[]; timer: NodeJS.Timeout }>();

  public constructor(private enqueuer: Enqueuer) {
    this.client = enqueuer.client;
  }

  public get collection() {
    return this.client.db.collection(Collections.FLAG_ALERT_LOGS);
  }

  public get permissions(): PermissionsString[] {
    return ['ReadMessageHistory', 'SendMessages', 'EmbedLinks', 'UseExternalEmojis', 'ViewChannel'];
  }

  public async exec(tag: string, payload: Feed) {
    const members = payload.members.filter((mem) => mem.op === 'JOINED');
    if (!members.length) return null;

    const clans = this.enqueuer.cached.get(tag) ?? [];
    for (const clan of clans) {
      const cache = this.cached.get(clan.guild);

      // double posting prevention for custom bots
      if (
        cache?.guildId &&
        this.client.settings.hasCustomBot(cache.guildId) &&
        !this.client.isCustom()
      )
        continue;

      if (cache) await this.permissionsFor(cache, payload);
    }
  }

  public async permissionsFor(cache: Cache, payload: Feed) {
    const channel = this.client.util.hasPermissions(cache.channelId, this.permissions);
    if (channel) {
      if (channel.isThread) cache.threadId = channel.channel.id;
      const webhook = await this.webhook(cache, channel.parent);
      if (webhook) return this.handleMessage(cache, webhook, payload);
    }
  }

  public async handleMessage(cache: Cache, webhook: WebhookClient, payload: Feed) {
    return this.send(cache, webhook, payload);
  }

  public updateWebhook(cache: Cache, webhook: WebhookClient, channelId: string) {
    return this.collection.updateOne(
      { _id: new ObjectId(cache._id) },
      { $set: { channelId, webhook: { id: webhook.id, token: webhook.token } } }
    );
  }

  public deleteWebhook(cache: Cache) {
    cache.webhook = null;
    cache.deleted = true;

    return this.collection.updateOne({ _id: new ObjectId(cache._id) }, { $set: { webhook: null } });
  }

  public async updateMessageId(cache: Cache, msg: APIMessage | null) {
    if (msg) {
      await this.collection.updateOne(
        { _id: new ObjectId(cache._id) },
        {
          $set: {
            retries: 0,
            messageId: msg.id,
            channelId: msg.channel_id,
            updatedAt: new Date()
          }
        }
      );
      cache.channelId = msg.channel_id;
    } else {
      await this.collection.updateOne({ _id: new ObjectId(cache._id) }, { $inc: { retries: 1 } });
    }
    return msg;
  }

  public async _send(cache: Cache, webhook: WebhookClient, payload: WebhookMessageCreateOptions) {
    try {
      return await webhook.send(payload);
    } catch (error: any) {
      // Unknown Webhook / Unknown Channel
      if ([10015, 10003].includes(error.code)) {
        await this.deleteWebhook(cache);
      }
      throw error;
    }
  }

  private async send(cache: Cache, webhook: WebhookClient, data: Feed) {
    const members = data.members.filter((mem) => mem.op === 'JOINED');
    if (!members.length) return null;

    const delay = members.length >= 5 ? 2000 : 250;
    const messages = (
      await Promise.all(members.map((member) => this.embed(cache, data, member)))
    ).filter((m) => m);

    for (const message of messages) {
      if (!message) continue;

      const msg = await this._send(cache, webhook, {
        embeds: [message.embed],
        content: message.content!,
        threadId: cache.threadId
      });
      await this.updateMessageId(cache, msg);
      await Util.delay(delay);
    }

    return members.length;
  }

  /** Holds a new flag briefly, so one event or batch posts as one message. */
  public queueNewFlag(flag: FlagsEntity) {
    if (!this.cached.get(flag.guild)?.postNewFlags) return;

    const key = `${flag.guild}:${newFlagBatch(flag)}`;
    const pending = this.pendingFlags.get(key);
    if (pending) clearTimeout(pending.timer);
    const flags = [...(pending?.flags ?? []), flag];
    const timer = setTimeout(() => {
      this.pendingFlags.delete(key);
      this.postNewFlags(flag.guild, flags).catch((error) => captureException(error));
    }, NEW_FLAGS_WAIT_MS);
    this.pendingFlags.set(key, { flags, timer });
  }

  private async postNewFlags(guildId: string, flags: FlagsEntity[]) {
    const cache = this.cached.get(guildId);
    if (!cache?.postNewFlags) return;
    // double posting prevention for custom bots
    if (this.client.settings.hasCustomBot(guildId) && !this.client.isCustom()) return;

    const channel = this.client.util.hasPermissions(cache.channelId, this.permissions);
    if (!channel) return;
    if (channel.isThread) cache.threadId = channel.channel.id;
    const webhook = await this.webhook(cache, channel.parent);
    if (!webhook) return;

    const links = await this.client.db
      .collection(Collections.PLAYER_LINKS)
      .find({ tag: { $in: flags.map((flag) => flag.tag) } }, { projection: { tag: 1, userId: 1 } })
      .toArray();
    const userIds = new Map(links.map((link) => [link.tag, link.userId]));

    for (const batch of cluster(flags, NEW_FLAGS_PER_MESSAGE)) {
      const mentioned = unique(sift(batch.map((flag) => userIds.get(flag.tag))));
      const msg = await this._send(cache, webhook, {
        content: mentioned.map((id) => `<@${id}>`).join(' ') || undefined,
        embeds: [this.newFlagsEmbed(batch, userIds)],
        allowedMentions: { users: mentioned },
        threadId: cache.threadId
      });
      await this.updateMessageId(cache, msg);
    }
  }

  private newFlagsEmbed(flags: FlagsEntity[], userIds: Map<string, string>) {
    const [first] = flags;
    const kind = first.flagType === 'ban' ? 'ban' : 'strike';
    const title = first.source
      ? `${TRIGGER_LABELS[first.source.trigger]}${first.source.eventName ? ` against ${first.source.eventName}` : ''}`
      : `${flags.length} new ${pluralize(kind, flags.length)}`;

    const players = flags.map((flag) => {
      const userId = userIds.get(flag.tag);
      const points = kind === 'strike' && flag.flagImpact > 1 ? ` · ${flag.flagImpact} points` : '';
      return `\u200e[${flag.name} (${flag.tag})](http://cprk.us/p/${flag.tag.replace('#', '')})${userId ? ` <@${userId}>` : ''}${points}`;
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

  public async webhook(
    cache: Cache,
    channel: TextChannel | NewsChannel | ForumChannel | MediaChannel
  ): Promise<WebhookClient | null> {
    if (cache.webhook) return cache.webhook;
    if (cache.deleted) return null;

    const webhook = await this.client.storage.getWebhook(channel).catch(() => null);
    if (webhook) {
      cache.webhook = new WebhookClient({ id: webhook.id, token: webhook.token! });
      await this.updateWebhook(cache, cache.webhook, cache.channelId);
      return cache.webhook;
    }

    cache.webhook = null;
    cache.deleted = true;
    return null;
  }

  private async embed(cache: Cache, data: Feed, member: Member) {
    const guild = this.client.guilds.cache.get(cache.guildId);
    if (!guild) return null;

    let content: null | string = null;
    const embed = new EmbedBuilder().setColor(0xeb3508);

    const flag = await this.client.db.collection<FlagsEntity>(Collections.FLAGS).findOne(
      {
        guild: cache.guildId,
        tag: member.tag,
        flagType: 'ban',
        $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }]
      },
      { sort: { _id: -1 } }
    );
    if (!flag) return null;

    const { body: player, res } = await this.client.coc.getPlayer(member.tag);
    if (!res.ok) return null;

    embed.setTitle(`\u200e${player.name} (${player.tag})`);
    embed.setFooter({ text: `Joined ${data.clan.name}`, iconURL: data.clan.badge });

    const user = await this.client.users.fetch(flag.user, { cache: false }).catch(() => null);

    if (cache.useAutoRole) {
      const clan = await this.client.storage.collection.findOne({
        guild: cache.guildId,
        tag: data.clan.tag
      });
      const roles = [clan?.roles?.coLeader, clan?.roles?.leader].filter(
        (roleId) => roleId && guild.roles.cache.has(roleId)
      ) as string[];
      if (roles.length) content = `<@&${roles.join('> <@&')}>`;
    } else if (cache.roleId && guild.roles.cache.has(cache.roleId)) {
      content = `<@&${cache.roleId}>`;
    }

    embed.setDescription(
      [
        `${TOWN_HALLS[player.townHallLevel]!} **${player.townHallLevel}** ${HOME_BASE_LEAGUES[player.leagueTier?.id ?? UNRANKED_TIER_ID]!} **${
          player.trophies
        }**`,
        '',
        '**Flag**',
        `${flag.reason as string}`,
        '',
        `${user ? user.displayName : 'Unknown'} (${time(flag.createdAt, 'f')})`
      ].join('\n')
    );

    return { embed, content };
  }

  public async init() {
    for await (const data of this.collection.find({
      guildId: { $in: this.client.guilds.cache.map((guild) => guild.id) }
    })) {
      this.cached.set(data.guildId, {
        _id: data._id.toHexString(),
        guildId: data.guildId,
        roleId: data.roleId,
        useAutoRole: data.useAutoRole,
        postNewFlags: !!data.postNewFlags,
        channelId: data.channelId,
        updatedAt: data.updatedAt,
        webhook: data.webhook ? new WebhookClient(data.webhook) : null
      });
    }
  }

  public async add(guildId: string) {
    const data = await this.collection.findOne({ guildId });
    if (!data) return null;

    this.cached.set(guildId, {
      _id: data._id.toHexString(),
      guildId: data.guildId,
      roleId: data.roleId,
      useAutoRole: data.useAutoRole,
      postNewFlags: !!data.postNewFlags,
      channelId: data.channelId,
      updatedAt: data.updatedAt,
      webhook: data.webhook ? new WebhookClient(data.webhook) : null
    });
  }

  public del(guildId: string) {
    return this.cached.delete(guildId);
  }
}

interface Cache {
  _id: string;
  guildId: Snowflake;
  channelId: Snowflake;
  threadId?: string;
  roleId?: string | null;
  useAutoRole: boolean;
  postNewFlags: boolean;
  webhook: WebhookClient | null;
  updatedAt: Date;
  deleted?: boolean;
}

interface Member {
  op: string;
  tag: string;
}

interface Feed {
  clan: {
    tag: string;
    name: string;
    badge: string;
  };
  members: Member[];
}
