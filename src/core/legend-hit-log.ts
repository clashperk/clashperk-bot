import { Collections } from '@app/constants';
import { ClanLogsEntity, ClanLogType } from '@app/entities';
import { parseArmyLink } from 'clashofclans.js';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Collection,
  EmbedBuilder,
  escapeMarkdown,
  PermissionsString,
  WebhookClient
} from 'discord.js';
import { ObjectId, WithId } from 'mongodb';
import {
  DARK_ELIXIR_TROOPS,
  DARK_SPELLS,
  ELIXIR_SPELLS,
  ELIXIR_TROOPS,
  EMOJIS,
  HOME_HEROES,
  SIEGE_MACHINES,
  SUPER_TROOPS,
  TOWN_HALLS
} from '../util/emojis.js';
import { Enqueuer } from './enqueuer.js';
import { RootLog } from './root-log.js';

const UNIT_EMOJIS: Record<string, string> = {
  ...ELIXIR_TROOPS,
  ...DARK_ELIXIR_TROOPS,
  ...SUPER_TROOPS,
  ...SIEGE_MACHINES,
  ...ELIXIR_SPELLS,
  ...DARK_SPELLS
};
const COLORS = { gain: 0x23a55a, loss: 0xda373c, none: 0x80848e };
const MAX_DAY_BATTLES = 8;
// radar's battle-logs appends each Legend League battle of a clan with this log here, once.
const STREAM_KEY = 'legend-hits';

export class LegendHitLog extends RootLog {
  declare public cached: Collection<string, Cache>;

  public constructor(private enqueuer: Enqueuer) {
    super(enqueuer.client);
    this.client = enqueuer.client;
  }

  public override get permissions(): PermissionsString[] {
    return ['SendMessages', 'EmbedLinks', 'UseExternalEmojis', 'ViewChannel'];
  }

  public override get collection() {
    return this.client.db.collection<ClanLogsEntity>(Collections.CLAN_LOGS);
  }

  public override async handleMessage(cache: Cache, webhook: WebhookClient, hit: LegendHit) {
    try {
      await this.sendMessage(cache, webhook, {
        embeds: [this.embed(hit)],
        components: [this.buttons(hit)],
        threadId: cache.threadId
      });
    } catch (error) {
      this.client.logger.error(`${error.toString()} {${cache._id.toString()}}`, {
        label: LegendHitLog.name
      });
    }
  }

  private embed(hit: LegendHit) {
    const stars = EMOJIS.STAR.repeat(hit.stars) + EMOJIS.EMPTY_STAR.repeat(3 - hit.stars);
    const change = hit.trophyChange > 0 ? `+${hit.trophyChange}` : `${hit.trophyChange}`;
    const opponent = `[${escapeMarkdown(hit.opponent.name)} (${hit.opponent.tag})](${this.client.coc.getPlayerURL(hit.opponent.tag)})`;
    const army = armyLine(hit.armyShareCode);

    const lines = [
      `${stars} ${hit.destruction}% · **${change}**`,
      `Today ${signed(hit.day.net)} · ${hit.day.attacks} of ${MAX_DAY_BATTLES} attacks, ${hit.day.defenses} of ${MAX_DAY_BATTLES} defenses`,
      `${hit.attack ? 'Opponent' : 'Attacker'} ${TOWN_HALLS[hit.opponent.townHallLevel] ?? ''} ${opponent}`
    ];
    if (army) lines.push(`${hit.attack ? 'Army' : 'Their army'} ${army}`);

    return new EmbedBuilder()
      .setColor(
        hit.trophyChange > 0 ? COLORS.gain : hit.trophyChange < 0 ? COLORS.loss : COLORS.none
      )
      .setTitle(
        `${hit.attack ? 'Attack' : 'Defense'} · ${escapeMarkdown(hit.player.name)} (${hit.player.tag})`
      )
      .setURL(this.client.coc.getPlayerURL(hit.player.tag))
      .setDescription(lines.join('\n'))
      .setFooter({ text: hit.clan.name })
      .setTimestamp(new Date(hit.endedAt));
  }

  private buttons(hit: LegendHit) {
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setLabel(`${hit.player.name}'s day`.slice(0, 80))
        .setStyle(ButtonStyle.Primary)
        .setCustomId(JSON.stringify({ cmd: 'legend-days', tag: hit.player.tag })),
      new ButtonBuilder()
        .setLabel(hit.attack ? "Opponent's day" : "Attacker's day")
        .setStyle(ButtonStyle.Secondary)
        .setCustomId(JSON.stringify({ cmd: 'legend-days', tag: hit.opponent.tag }))
    );
    if (hit.armyShareCode) {
      row.addComponents(
        new ButtonBuilder()
          .setLabel(hit.attack ? 'Copy army' : 'Copy their army')
          .setStyle(ButtonStyle.Link)
          .setURL(armyUrl(hit.armyShareCode))
      );
    }
    return row;
  }

  public async init() {
    this.client.changeStreams.onStream(STREAM_KEY, ({ hit }) => {
      const data = JSON.parse(hit) as LegendHit;
      return this.exec(data.clan.tag, data);
    });

    const guildIds = this.client.guilds.cache.map((guild) => guild.id);
    for await (const data of this.collection.find({
      guildId: { $in: guildIds },
      logType: ClanLogType.LEGEND_HITS_LOG,
      isEnabled: true
    })) {
      this.setCache(data);
    }
  }

  public async add(guildId: string) {
    for await (const data of this.collection.find({
      guildId,
      logType: ClanLogType.LEGEND_HITS_LOG,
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
      retries: 0,
      webhook: data.webhook?.id ? new WebhookClient(data.webhook) : null
    });
  }
}

const signed = (value: number) => (value > 0 ? `+${value}` : `${value}`);

const armyUrl = (code: string) =>
  `https://link.clashofclans.com/en?action=CopyArmy&army=${encodeURIComponent(code)}`;

/** Heroes, then troops and spells as emoji with counts. Units without an emoji are left out. */
const armyLine = (code: string) => {
  const army = code ? parseArmyLink(armyUrl(code)) : null;
  if (!army) return null;

  const heroes = army.heroes.map((en) => HOME_HEROES[en.unit.name]).filter(Boolean);
  const units = [...army.troops, ...army.spells]
    .filter((en) => en.unit.name in UNIT_EMOJIS)
    .map((en) => `${UNIT_EMOJIS[en.unit.name]}${en.count}`);
  return [...heroes, ...units].join(' ') || null;
};

type LegendHit = {
  player: { tag: string; name: string };
  clan: { tag: string; name: string };
  opponent: { tag: string; name: string; townHallLevel: number };
  attack: boolean;
  stars: number;
  destruction: number;
  trophyChange: number;
  armyShareCode: string;
  endedAt: string;
  day: { date: string; net: number; attacks: number; defenses: number };
};

interface Cache {
  _id: ObjectId;
  tag: string;
  webhook: WebhookClient | null;
  deleted?: boolean;
  channel: string;
  guild: string;
  threadId?: string;
  retries: number;
}
