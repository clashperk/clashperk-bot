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
const STREAM_KEY = 'legend-battles';

export class LegendBattlesLog extends RootLog {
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

  public override async handleMessage(cache: Cache, webhook: WebhookClient, battle: LegendBattle) {
    try {
      await this.sendMessage(cache, webhook, {
        embeds: [this.embed(battle)],
        components: [this.buttons(battle)],
        threadId: cache.threadId
      });
    } catch (error) {
      this.client.logger.error(`${error.toString()} {${cache._id.toString()}}`, {
        label: LegendBattlesLog.name
      });
    }
  }

  private embed(battle: LegendBattle) {
    const stars = EMOJIS.STAR.repeat(battle.stars) + EMOJIS.EMPTY_STAR.repeat(3 - battle.stars);
    const change = battle.trophyChange > 0 ? `+${battle.trophyChange}` : `${battle.trophyChange}`;
    const opponent = `[${escapeMarkdown(battle.opponent.name)} (${battle.opponent.tag})](${this.client.coc.getPlayerURL(battle.opponent.tag)})`;
    const army = armyLine(battle.armyShareCode);

    const lines = [
      `${stars} ${battle.destruction}% · **${change}**`,
      `Today ${signed(battle.day.net)} · ${battle.day.attacks} of ${MAX_DAY_BATTLES} attacks, ${battle.day.defenses} of ${MAX_DAY_BATTLES} defenses`,
      `${battle.attack ? 'Opponent' : 'Attacker'} ${TOWN_HALLS[battle.opponent.townHallLevel] ?? ''} ${opponent}`
    ];
    if (army) lines.push(`${battle.attack ? 'Army' : 'Their army'} ${army}`);

    return new EmbedBuilder()
      .setColor(
        battle.trophyChange > 0 ? COLORS.gain : battle.trophyChange < 0 ? COLORS.loss : COLORS.none
      )
      .setTitle(
        `${battle.attack ? 'Attack' : 'Defense'} · ${escapeMarkdown(battle.player.name)} (${battle.player.tag})`
      )
      .setURL(this.client.coc.getPlayerURL(battle.player.tag))
      .setDescription(lines.join('\n'))
      .setFooter({ text: battle.clan.name })
      .setTimestamp(new Date(battle.endedAt));
  }

  private buttons(battle: LegendBattle) {
    const [attacker, defender] = battle.attack
      ? [battle.player.tag, battle.opponent.tag]
      : [battle.opponent.tag, battle.player.tag];
    // The clan member's own side is highlighted.
    const side = (label: string, emoji: string, tag: string) =>
      new ButtonBuilder()
        .setLabel(label)
        .setEmoji(emoji)
        .setStyle(tag === battle.player.tag ? ButtonStyle.Primary : ButtonStyle.Secondary)
        .setCustomId(JSON.stringify({ cmd: 'legend-days', tag, ephemeral: true }));

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      side('Attacker', EMOJIS.SWORD, attacker),
      side('Defender', EMOJIS.SHIELD, defender)
    );
    if (battle.armyShareCode) {
      row.addComponents(
        new ButtonBuilder()
          .setLabel('Army')
          .setEmoji(ELIXIR_TROOPS.Barbarian)
          .setStyle(ButtonStyle.Link)
          .setURL(armyUrl(battle.armyShareCode))
      );
    }
    return row;
  }

  public async init() {
    this.client.changeStreams.onStream(STREAM_KEY, ({ battle }) => {
      const data = JSON.parse(battle) as LegendBattle;
      return this.exec(data.clan.tag, data);
    });

    const guildIds = this.client.guilds.cache.map((guild) => guild.id);
    for await (const data of this.collection.find({
      guildId: { $in: guildIds },
      logType: ClanLogType.LEGEND_BATTLES_LOG,
      isEnabled: true
    })) {
      this.setCache(data);
    }
  }

  public async add(guildId: string) {
    for await (const data of this.collection.find({
      guildId,
      logType: ClanLogType.LEGEND_BATTLES_LOG,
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

type LegendBattle = {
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
