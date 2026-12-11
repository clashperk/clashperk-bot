import { BattlesPerWeek, Collections } from '@app/constants';
import { ClanLogsEntity, ClanLogType } from '@app/entities';
import { APIPlayer, ArmyLinkUnit, parseArmyLink } from 'clashofclans.js';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Collection,
  MessageFlags,
  PermissionsString,
  WebhookClient
} from 'discord.js';
import { ObjectId, WithId } from 'mongodb';
import { api, encode } from '../api/axios.js';
import { getTournament, Tournament } from '../helper/legends.helper.js';
import {
  BattleCardUnit,
  cardGallery,
  createLegendBattleCard,
  LegendBattleCardPayload,
  legendBattleCardURL
} from '../struct/image-helper.js';
import {
  DARK_ELIXIR_TROOPS,
  DARK_SPELLS,
  ELIXIR_SPELLS,
  ELIXIR_TROOPS,
  SIEGE_MACHINES,
  SQUADS,
  SUPER_TROOPS
} from '../util/emojis.js';
import { Season, Util } from '../util/toolkit.js';
import { Enqueuer } from './enqueuer.js';
import { RootLog } from './root-log.js';

// radar's battle-logs appends each legend or ranked battle of a clan with either log here, once.
export const BATTLE_STREAM = 'legend-battles';
const LEAGUE_TIER_ICONS = 'https://assets.clashperk.com/league_tiers';
// The league group is a few minutes behind the battle log on about a third of ranked battles.
const GROUP_RETRY_MS = 60_000;
const GROUP_RETRIES = 5;
// The game's order, which the bot's emoji maps follow: elixir, dark, super, siege, squads, then spells.
const GAME_ORDER = new Map(
  [
    ELIXIR_TROOPS,
    DARK_ELIXIR_TROOPS,
    SUPER_TROOPS,
    SIEGE_MACHINES,
    SQUADS,
    ELIXIR_SPELLS,
    DARK_SPELLS
  ]
    .flatMap((map) => Object.keys(map))
    .map((name, i) => [name, i])
);

/** The Legend or Ranked Battles Log: one card per battle of the clan's players. */
export class LegendBattlesLog extends RootLog {
  declare public cached: Collection<string, Cache>;

  public constructor(
    private enqueuer: Enqueuer,
    private logType: ClanLogType.LEGEND_BATTLES_LOG | ClanLogType.RANKED_BATTLES_LOG
  ) {
    super(enqueuer.client);
    this.client = enqueuer.client;
  }

  public override get permissions(): PermissionsString[] {
    return ['SendMessages', 'AttachFiles', 'ViewChannel'];
  }

  public override get collection() {
    return this.client.db.collection<ClanLogsEntity>(Collections.CLAN_LOGS);
  }

  public override async handleMessage(cache: Cache, webhook: WebhookClient, { card }: Feed) {
    try {
      const { gallery, files } = cardGallery([card]);
      await this.sendMessage(cache, webhook, {
        flags: MessageFlags.IsComponentsV2,
        withComponents: true,
        components: [gallery, buttons(card.battle)],
        files,
        threadId: cache.threadId
      });
    } catch (error) {
      this.client.logger.error(`${error.toString()} {${cache._id.toString()}}`, {
        label: this.logType
      });
    }
  }

  /** One message per battle. The card is built once, then sent to every channel that logs this clan. */
  public async post(battle: LegendBattle) {
    const clanTag = battle.clan.tag;
    if (!this.cached.some((cache) => cache.tag === clanTag)) return;

    const card = await this.card(battle);
    if (card) await this.exec(clanTag, { card } satisfies Feed);
  }

  private async card(battle: LegendBattle): Promise<Card | null> {
    try {
      const [player, opponent, rank] = await Promise.all([
        this.profile(battle.player.tag),
        this.profile(battle.opponent.tag),
        battle.trophies === undefined
          ? null
          : this.globalRank(battle.player.tag, battle.trophies).catch(() => null)
      ]);
      const week = battle.type === 'ranked' && player ? await rankedWeek(player, battle) : null;
      const payload = { ...cardPayload(battle, player, opponent, rank), ...week };
      const url = legendBattleCardURL(payload);
      if (url) return { battle, url };

      const card = await createLegendBattleCard(
        payload,
        `legend-battle-${battle.battleHash.slice(0, 12)}`
      );
      return { battle, ...card };
    } catch (error) {
      this.client.logger.error(`${error.toString()} {${battle.player.tag}}`, {
        label: this.logType
      });
      return null;
    }
  }

  /** The official rank when the game's top list has the player at these trophies, else the estimate. */
  private async globalRank(tag: string, trophies: number) {
    const [official] = await this.client.db
      .collection(Collections.PLAYER_RANKS)
      .aggregate<{ rank: number }>([
        { $match: { season: Season.leagueId, countryCode: 'global' } },
        { $unwind: '$players' },
        { $match: { 'players.tag': tag, 'players.trophies': trophies } },
        { $project: { _id: 0, rank: '$players.rank' } }
      ])
      .toArray();
    if (official) return official.rank;

    const estimate = await api.legends.getLegendRankAtTrophies({
      playerTag: encode(tag),
      trophies
    });
    return estimate.data.rank;
  }

  private async profile(tag: string) {
    const { body, res } = await this.client.coc.getPlayer(tag);
    return res.ok ? body : null;
  }

  public async init() {
    const guildIds = this.client.guilds.cache.map((guild) => guild.id);
    for await (const data of this.collection.find({
      guildId: { $in: guildIds },
      logType: this.logType,
      isEnabled: true
    })) {
      this.setCache(data);
    }
  }

  public async add(guildId: string) {
    for await (const data of this.collection.find({
      guildId,
      logType: this.logType,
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

/** The week as of this ranked battle, and the group. Waits for the group to have it, else adds it on top. */
async function rankedWeek(player: APIPlayer, battle: LegendBattle) {
  let tournament: Tournament | null = null;
  for (let attempt = 0; ; attempt++) {
    tournament = (await getTournament(player).catch(() => null)) ?? tournament;
    if ((tournament && groupBattle(tournament, battle)) || attempt === GROUP_RETRIES) break;
    await Util.delay(GROUP_RETRY_MS);
  }
  if (!tournament) return null;

  const { rank, total, isInPromotionZone, isInDemotionZone } = tournament;
  const battles = battlesUpTo(tournament, battle);
  const attacks = battles.filter((entry) => entry.isAttack);
  const defenses = battles.filter((entry) => !entry.isAttack);
  const sum = (list: typeof battles) =>
    list.reduce((trophies, entry) => trophies + entry.trophyChange, 0);
  return {
    week: {
      trophies: sum(battles),
      offense: sum(attacks),
      defense: sum(defenses),
      attacks: attacks.length,
      defenses: defenses.length,
      battles: BattlesPerWeek[String(tournament.league?.id)] ?? 0
    },
    group: {
      rank,
      size: total,
      zone: isInPromotionZone ? 'promotion' : isInDemotionZone ? 'demotion' : 'stay'
    } satisfies LegendBattleCardPayload['group']
  };
}

/** This battle in the group's log, the latest match when the same result happened twice. */
function groupBattle(tournament: Tournament, battle: LegendBattle) {
  return tournament.battles
    .filter(
      (entry) =>
        entry.isAttack === battle.attack &&
        entry.opponentTag === battle.opponent.tag &&
        entry.stars === battle.stars &&
        entry.destruction === battle.destruction
    )
    .at(-1);
}

/** The week's battles up to and including this one, or all of them plus this one when the group doesn't have it yet. */
function battlesUpTo(tournament: Tournament, battle: LegendBattle) {
  const match = groupBattle(tournament, battle);
  if (!match) {
    return [...tournament.battles, { isAttack: battle.attack, trophyChange: battle.trophyChange }];
  }
  return tournament.battles.filter((entry) => entry.ingestedAt <= match.ingestedAt);
}

/** The labelled tier icon for Legend League I to III and Electro League 31 to 33. */
function legendTierIcon(tierName?: string) {
  if (!tierName?.startsWith('Legend League') && !tierName?.startsWith('Electro League'))
    return null;
  return `${LEAGUE_TIER_ICONS}/${tierName.toLowerCase().replaceAll(' ', '_')}.webp`;
}

/** Attacker and Defender open that player's legend day, Army copies the attacker's army. */
function buttons(battle: LegendBattle) {
  const [attacker, defender] = battle.attack
    ? [battle.player.tag, battle.opponent.tag]
    : [battle.opponent.tag, battle.player.tag];
  const side = (label: string, style: ButtonStyle, tag: string) =>
    new ButtonBuilder()
      .setLabel(label)
      .setStyle(style)
      .setCustomId(JSON.stringify({ cmd: 'legend-days', tag, ephemeral: true }));

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    side('Attacker', ButtonStyle.Success, attacker),
    side('Defender', ButtonStyle.Danger, defender)
  );
  if (battle.armyShareCode) {
    row.addComponents(
      new ButtonBuilder()
        .setLabel('Army')
        .setStyle(ButtonStyle.Link)
        .setURL(armyUrl(battle.armyShareCode))
    );
  }
  return row;
}

function cardPayload(
  battle: LegendBattle,
  player: APIPlayer | null,
  opponent: APIPlayer | null,
  rank: number | null
): LegendBattleCardPayload {
  return {
    player: {
      name: battle.player.name,
      tag: battle.player.tag,
      leagueIconURL:
        legendTierIcon(player?.leagueTier?.name) ?? player?.leagueTier?.iconUrls.small ?? null
    },
    clan: battle.clan,
    day: battle.day ?? null,
    week: null,
    group: null,
    battle: {
      attack: battle.attack,
      stars: battle.stars,
      destruction: battle.destruction,
      trophyChange: battle.trophyChange
    },
    rank:
      battle.trophies !== undefined && rank ? { trophies: battle.trophies, estimate: rank } : null,
    opponent: {
      name: battle.opponent.name,
      tag: battle.opponent.tag,
      townHall: battle.opponent.townHallLevel,
      clanName: opponent?.clan?.name ?? null,
      clanBadgeURL: opponent?.clan?.badgeUrls.small ?? null
    },
    army: cardArmy(battle.armyShareCode)
  };
}

/** The army as the card draws it: each list in the game's order, each unit tagged for its tile colour. */
function cardArmy(code: string): LegendBattleCardPayload['army'] {
  const army = code ? parseArmyLink(armyUrl(code)) : null;
  if (!army) return { heroes: [], troops: [], spells: [], clanCastle: [] };

  const sorted = (units: ArmyLinkUnit[]) =>
    [...units].sort(
      (a, b) => (GAME_ORDER.get(a.unit.name) ?? 999) - (GAME_ORDER.get(b.unit.name) ?? 999)
    );
  const troops = (units: ArmyLinkUnit[]) => sorted(units).map((en) => unit(en, troopType(en)));
  const spells = (units: ArmyLinkUnit[]) => sorted(units).map((en) => unit(en, 'spell'));

  return {
    heroes: army.heroes.map((en) => ({
      name: en.unit.name,
      equipment: en.equipment.map((eq) => eq.name),
      pet: en.pet?.name ?? null
    })),
    troops: troops(army.troops),
    spells: spells(army.spells),
    clanCastle: [...troops(army.clanCastle.troops), ...spells(army.clanCastle.spells)]
  };
}

const unit = (en: ArmyLinkUnit, type: BattleCardUnit['type']): BattleCardUnit => ({
  name: en.unit.name,
  count: en.count,
  type
});

const troopType = (en: ArmyLinkUnit): BattleCardUnit['type'] => {
  if (en.unit.superTroop) return 'super';
  if (en.unit.subCategory === 'siege') return 'siege';
  if (en.unit.subCategory === 'squad') return 'squad';
  return 'troop';
};

const armyUrl = (code: string) =>
  `https://link.clashofclans.com/en?action=CopyArmy&army=${encodeURIComponent(code)}`;

export type LegendBattle = {
  /** Missing from older radar entries, which were all legend. */
  type?: 'legend' | 'ranked';
  player: { tag: string; name: string };
  clan: { tag: string; name: string };
  opponent: { tag: string; name: string; townHallLevel: number };
  attack: boolean;
  stars: number;
  destruction: number;
  trophyChange: number;
  armyShareCode: string;
  battleHash: string;
  endedAt: string;
  /** `offense` and `defense` are the trophies won on attacks and lost on defenses, missing from older radar entries. */
  /** Legend battles only. A ranked battle's week comes from the league group. */
  day?: {
    date: string;
    net: number;
    attacks: number;
    defenses: number;
    offense?: number;
    defense?: number;
  };
  /** Trophies after the battle, from radar's running count. Missing until that count is confirmed. */
  trophies?: number;
};

/** A card Discord fetches from its URL, or an uploaded image when it can't have one. */
type Card =
  { battle: LegendBattle; url: string } | { battle: LegendBattle; file: Buffer; name: string };

type Feed = { card: Card };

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
