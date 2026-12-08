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
import { Enqueuer } from './enqueuer.js';
import { RootLog } from './root-log.js';

// radar's battle-logs appends each Legend League battle of a clan with this log here, once.
const STREAM_KEY = 'legend-battles';
// Back-to-back battles of a clan within this window go out as one message.
const GROUP_MS = 60_000;
// A battle takes an image and 5 components: up to 7 fit Discord's 10 images and 40 components.
const MAX_GROUP = 7;
// Discord rejects a message whose components pass about 10.7k characters of JSON (tested 2026-12-08).
// Card URLs are 1.1–1.5k each, so a big group goes out as more than one message.
const MAX_COMPONENTS_JSON = 9_500;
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
  private readonly pending = new Map<string, { battles: LegendBattle[]; timer: NodeJS.Timeout }>();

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

  public override async handleMessage(cache: Cache, webhook: WebhookClient, { cards }: Feed) {
    for (const part of messageParts(cards)) {
      try {
        await this.sendMessage(cache, webhook, {
          flags: MessageFlags.IsComponentsV2,
          withComponents: true,
          components: part.flatMap(({ components }) => components),
          files: part.flatMap(({ card }) =>
            'file' in card ? [new AttachmentBuilder(card.file, { name: card.name })] : []
          ),
          threadId: cache.threadId
        });
      } catch (error) {
        this.client.logger.error(`${error.toString()} {${cache._id.toString()}}`, {
          label: LegendBattlesLog.name
        });
      }
    }
  }

  /** Holds a clan's battles for GROUP_MS, so a burst goes out as one message. */
  private queue(battle: LegendBattle) {
    const clanTag = battle.clan.tag;
    if (!this.cached.some((cache) => cache.tag === clanTag)) return;

    const group = this.pending.get(clanTag);
    if (!group) {
      const timer = setTimeout(() => this.flush(clanTag), GROUP_MS).unref();
      this.pending.set(clanTag, { battles: [battle], timer });
      return;
    }
    group.battles.push(battle);
    if (group.battles.length >= MAX_GROUP) return this.flush(clanTag);
  }

  private async flush(clanTag: string) {
    const group = this.pending.get(clanTag);
    if (!group) return;
    this.pending.delete(clanTag);
    clearTimeout(group.timer);

    // Rendered once, then sent to every channel that logs this clan.
    const battles = group.battles.sort((a, b) => a.endedAt.localeCompare(b.endedAt));
    const rendered = await Promise.all(battles.map((battle) => this.card(battle)));
    const cards = rendered.filter((card) => card !== null);
    if (cards.length) await this.exec(clanTag, { cards } satisfies Feed);
  }

  private async card(battle: LegendBattle): Promise<Card | null> {
    try {
      const [player, opponent] = await Promise.all([
        this.profile(battle.player.tag),
        this.profile(battle.opponent.tag)
      ]);
      const payload = cardPayload(battle, player, opponent);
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

  private async profile(tag: string) {
    const { body, res } = await this.client.coc.getPlayer(tag);
    return res.ok ? body : null;
  }

  public async init() {
    this.client.changeStreams.onStream(STREAM_KEY, ({ battle }) =>
      this.queue(JSON.parse(battle) as LegendBattle)
    );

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

/** Splits a group into messages under Discord's size limit, keeping each card's image and buttons together. */
function messageParts(cards: Card[]) {
  const parts: {
    card: Card;
    components: [MediaGalleryBuilder, ActionRowBuilder<ButtonBuilder>];
  }[][] = [];
  let size = 0;
  cards.forEach((card, i) => {
    const components: [MediaGalleryBuilder, ActionRowBuilder<ButtonBuilder>] = [
      new MediaGalleryBuilder().addItems((item) =>
        item.setURL('url' in card ? card.url : `attachment://${card.name}`)
      ),
      buttons(card.battle, i)
    ];
    const cardSize = JSON.stringify(components.map((component) => component.toJSON())).length;
    if (!parts.length || size + cardSize > MAX_COMPONENTS_JSON) {
      parts.push([]);
      size = 0;
    }
    parts.at(-1)!.push({ card, components });
    size += cardSize;
  });
  return parts;
}

/** Attacker and Defender open that player's legend day, Army copies the attacker's army. */
function buttons(battle: LegendBattle, index: number) {
  const [attacker, defender] = battle.attack
    ? [battle.player.tag, battle.opponent.tag]
    : [battle.opponent.tag, battle.player.tag];
  // `n` keeps the custom IDs unique when one message holds the same player twice.
  const side = (label: string, style: ButtonStyle, tag: string) =>
    new ButtonBuilder()
      .setLabel(label)
      .setStyle(style)
      .setCustomId(JSON.stringify({ cmd: 'legend-days', tag, ephemeral: true, n: index }));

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
  opponent: APIPlayer | null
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
};

/** A card Discord fetches from its URL, or an uploaded image when it can't have one. */
type Card =
  { battle: LegendBattle; url: string } | { battle: LegendBattle; file: Buffer; name: string };

type Feed = { cards: Card[] };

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
