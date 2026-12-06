import { ATTACK_COUNTS, Collections } from '@app/constants';
import { ClanLogsEntity, ClanLogType } from '@app/entities';
import {
  Collection,
  EmbedBuilder,
  escapeMarkdown,
  PermissionsString,
  WebhookClient,
  WebhookMessageCreateOptions
} from 'discord.js';
import moment from 'moment';
import { ObjectId, WithId } from 'mongodb';
import { api, encode } from '../api/axios.js';
import { padStart } from '../util/helper.js';
import { Season, Util } from '../util/toolkit.js';
import { Enqueuer } from './enqueuer.js';
import { RootLog } from './root-log.js';

// Battles started before the reset end up to ~3.5 min after it and are stored a minute or two later.
const DAY_SETTLE_MS = 10 * 60 * 1000;
// The day's last battles can be ingested a little after the reset, so an empty day is final only after this.
const EMPTY_DAY_SETTLE_MS = 60 * 60 * 1000;
const NOTHING_TO_POST = Symbol('nothing-to-post');

export class LegendLog extends RootLog {
  declare public cached: Collection<string, Cache>;
  private readonly refreshRate: number;
  private readonly queued = new Set<string>();
  private timeout!: NodeJS.Timeout | null;

  public constructor(private enqueuer: Enqueuer) {
    super(enqueuer.client);
    this.client = enqueuer.client;
    this.refreshRate = 30 * 60 * 1000;
  }

  public override get permissions(): PermissionsString[] {
    return ['SendMessages', 'EmbedLinks', 'UseExternalEmojis', 'ReadMessageHistory', 'ViewChannel'];
  }

  public override get collection() {
    return this.client.db.collection<ClanLogsEntity>(Collections.CLAN_LOGS);
  }

  public override async handleMessage(cache: Cache, webhook: WebhookClient, data: Feed) {
    if (cache.logType !== data.logType) return null;

    const { startTime } = Util.getCurrentLegendTimestamp();
    if (Date.now() - startTime < DAY_SETTLE_MS) return null;

    const embed = await this.embed(cache);
    if (embed === NOTHING_TO_POST) {
      if (Date.now() - startTime < EMPTY_DAY_SETTLE_MS) return null;
      // Marked as posted so the refresh stops fetching this clan until the next day.
      await this.collection.updateOne({ _id: cache._id }, { $set: { lastPostedAt: new Date() } });
      return null;
    }
    if (!embed) return null;

    const msg = await this.send(cache, webhook, {
      embeds: [embed],
      threadId: cache.threadId
    });
    if (!msg) return null;
    await this.collection.updateOne({ _id: cache._id }, { $set: { lastPostedAt: new Date() } });
  }

  private async send(cache: Cache, webhook: WebhookClient, payload: WebhookMessageCreateOptions) {
    try {
      return await super.sendMessage(cache, webhook, payload);
    } catch (error) {
      this.client.logger.error(`${error.toString()} {${cache._id.toString()}}`, {
        label: LegendLog.name
      });
      return null;
    }
  }

  private async embed(cache: Cache) {
    const { body: clan, res } = await this.client.coc.getClan(cache.tag);
    if (!res.ok) return null;

    const { startTime, endTime } = Util.getPreviousLegendTimestamp();
    const season = Season.getLeagueSeason(new Date(endTime));
    const battleDate = new Date(startTime).toISOString().slice(0, 10);

    const result = await api.clans
      .getClanDailyLegendBattles({ clanTag: encode(clan.tag), battleDate })
      .catch(() => null);
    // A failed read is retried on the next refresh, while an empty day is final.
    if (!result) return null;

    const members = result.data.items;
    if (!members.length) return NOTHING_TO_POST;

    const embed = new EmbedBuilder()
      .setTitle(`${escapeMarkdown(clan.name)} (${clan.tag})`)
      .setURL(
        `https://link.clashofclans.com/en?action=OpenClanProfile&tag=${encodeURIComponent(clan.tag)}`
      )
      .setColor(this.client.embed(cache.guild));

    embed.setDescription(
      [
        '**Legend League Attacks**',
        `\`GAIN  LOSS  FINAL \` **NAME**`,
        ...members.slice(0, 99).map((mem) => {
          const attacks = padStart(
            `+${mem.offenseTrophies}${ATTACK_COUNTS[Math.min(8, mem.attackCount)]}`,
            5
          );
          const defense = padStart(
            `-${Math.abs(mem.defenseTrophies)}${ATTACK_COUNTS[Math.min(8, mem.defenseCount)]}`,
            5
          );
          return `\`${attacks} ${defense}  ${padStart(mem.trophies, 4)} \` \u200e${escapeMarkdown(mem.name)}`;
        })
      ].join('\n')
    );

    embed.setFooter({
      text: `End of Day ${Util.getPreviousLegendDay()}/${moment(season.endTime).diff(season.startTime, 'days')} (${Util.leagueSeasonLabel(season.id)})`
    });

    return embed;
  }

  private async _refresh() {
    if (this.timeout) clearTimeout(this.timeout);
    try {
      const { startTime } = Util.getCurrentLegendTimestamp();
      const logs = await this.collection
        .find({
          isEnabled: true,
          lastPostedAt: { $lt: new Date(startTime) },
          logType: ClanLogType.LEGEND_ATTACKS_DAILY_SUMMARY_LOG
        })
        .toArray();

      for (const log of logs) {
        if (!this.client.guilds.cache.has(log.guildId)) continue;
        if (this.queued.has(log._id.toHexString())) continue;

        this.queued.add(log._id.toHexString());
        await this.exec(log.clanTag, {
          logType: log.logType,
          channel: log.channelId
        } satisfies Feed);
        this.queued.delete(log._id.toHexString());
        await Util.delay(3000);
      }
    } finally {
      this.timeout = setTimeout(this._refresh.bind(this), this.refreshRate).unref();
    }
  }

  public async init() {
    const guildIds = this.client.guilds.cache.map((guild) => guild.id);
    for await (const data of this.collection.find({
      guildId: { $in: guildIds },
      logType: ClanLogType.LEGEND_ATTACKS_DAILY_SUMMARY_LOG,
      isEnabled: true
    })) {
      this.setCache(data);
    }
    (async () => {
      await this._refresh();
    })();
  }

  public async add(guildId: string) {
    for await (const data of this.collection.find({
      guildId,
      logType: ClanLogType.LEGEND_ATTACKS_DAILY_SUMMARY_LOG,
      isEnabled: true
    })) {
      this.setCache(data);
    }
  }

  private setCache(data: WithId<ClanLogsEntity>) {
    this.cached.set(data._id.toHexString(), {
      _id: data._id,
      guild: data.guildId,
      channel: data.channelId,
      tag: data.clanTag,
      deepLink: data.deepLink,
      logType: data.logType,
      color: data.color,
      retries: 0,
      webhook: data.webhook?.id ? new WebhookClient(data.webhook) : null
    });
  }
}

interface Feed {
  logType: ClanLogType;
  channel: string;
}

interface Cache {
  _id: ObjectId;
  tag: string;
  webhook: WebhookClient | null;
  deleted?: boolean;
  role?: string;
  channel: string;
  guild: string;
  color?: number | null;
  threadId?: string;
  logType: string;
  deepLink?: string;
  retries: number;
}
