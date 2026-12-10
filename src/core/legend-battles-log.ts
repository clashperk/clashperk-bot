import { Collections } from '@app/constants';
import { ClanLogsEntity, ClanLogType } from '@app/entities';
import { APIPlayer, ArmyLinkUnit, parseArmyLink } from 'clashofclans.js';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  Collection,
  MediaGalleryBuilder,
  MessageFlags,
  PermissionsString,
  WebhookClient
} from 'discord.js';
import { ObjectId, WithId } from 'mongodb';
import { api, encode } from '../api/axios.js';
import {
  BattleCardUnit,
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
import { Season } from '../util/toolkit.js';
import { Enqueuer } from './enqueuer.js';
import { RootLog } from './root-log.js';

// radar's battle-logs appends each Legend League battle of a clan with this log here, once.
const STREAM_KEY = 'legend-battles';
// radar sends updates for 30 minutes after a battle. A little longer covers a slow stream.
const UPDATE_WINDOW_MS = 35 * 60_000;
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

export class LegendBattlesLog extends RootLog {
  declare public cached: Collection<string, Cache>;
  /** Recent posts by battle hash, so an update from radar can edit them. */
  private readonly posted = new Map<string, Post>();

  public constructor(private enqueuer: Enqueuer) {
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
      const message = await this.sendMessage(cache, webhook, {
        ...cardMessage(card),
        flags: MessageFlags.IsComponentsV2,
        withComponents: true,
        threadId: cache.threadId
      });
      this.posted
        .get(card.battle.battleHash)
        ?.messages.push({ logId: cache._id.toHexString(), messageId: message.id });
    } catch (error) {
      this.client.logger.error(`${error.toString()} {${cache._id.toString()}}`, {
        label: LegendBattlesLog.name
      });
    }
  }

  /** One message per battle. The card is built once, then sent to every channel that logs this clan. */
  private async post(battle: LegendBattle) {
    const clanTag = battle.clan.tag;
    if (!this.cached.some((cache) => cache.tag === clanTag)) return;

    const card = await this.card(battle);
    if (!card) return;
    this.forgetOldPosts();
    this.posted.set(battle.battleHash, { battle, messages: [], postedAt: Date.now() });
    await this.exec(clanTag, { card } satisfies Feed);
  }

  /** radar sends new trophies for a battle already posted: a defense before it showed up late, or its count was confirmed. */
  private async update({ battleHash, trophies }: LegendBattleUpdate) {
    const post = this.posted.get(battleHash);
    if (!post?.messages.length) return;

    post.battle = { ...post.battle, trophies };
    const card = await this.card(post.battle);
    if (!card) return;

    for (const { logId, messageId } of post.messages) {
      const cache = this.cached.get(logId);
      if (!cache?.webhook) continue;
      await cache.webhook
        .editMessage(messageId, {
          ...cardMessage(card),
          attachments: [],
          withComponents: true,
          threadId: cache.threadId
        })
        .catch((error) =>
          this.client.logger.error(`${error.toString()} {${logId}}`, {
            label: LegendBattlesLog.name
          })
        );
    }
  }

  private forgetOldPosts() {
    const cutoff = Date.now() - UPDATE_WINDOW_MS;
    for (const [hash, { postedAt }] of this.posted) {
      if (postedAt < cutoff) this.posted.delete(hash);
    }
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
      const payload = cardPayload(battle, player, opponent, rank);
      const url = legendBattleCardURL(payload);
      if (url) return { battle, url };

      const file = await createLegendBattleCard(payload);
      return { battle, file, name: `legend-battle-${battle.battleHash.slice(0, 12)}.jpeg` };
    } catch (error) {
      this.client.logger.error(`${error.toString()} {${battle.player.tag}}`, {
        label: LegendBattlesLog.name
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
    this.client.changeStreams.onStream(STREAM_KEY, ({ battle, update }) => {
      if (battle) return this.post(JSON.parse(battle) as LegendBattle);
      if (update) return this.update(JSON.parse(update) as LegendBattleUpdate);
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

/** The card and its buttons, for a new post or an edit. */
function cardMessage(card: Card) {
  return {
    components: [
      new MediaGalleryBuilder().addItems((item) =>
        item.setURL('url' in card ? card.url : `attachment://${card.name}`)
      ),
      buttons(card.battle)
    ],
    files: 'file' in card ? [new AttachmentBuilder(card.file, { name: card.name })] : []
  };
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
      leagueIconURL: player?.leagueTier?.iconUrls.small ?? null
    },
    clan: battle.clan,
    day: battle.day,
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

type LegendBattle = {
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
  day: { date: string; net: number; attacks: number; defenses: number };
  /** Trophies after the battle, from radar's running count. Missing until that count is confirmed. */
  trophies?: number;
};

type LegendBattleUpdate = {
  player: { tag: string; name: string };
  battleHash: string;
  trophies: number;
};

type Post = {
  battle: LegendBattle;
  /** Each channel's message for this battle, by its log's id. */
  messages: { logId: string; messageId: string }[];
  postedAt: number;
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
