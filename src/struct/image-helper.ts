import { BattlesPerWeek, WAR_LEAGUE_MAP } from '@app/constants';
import { APIPlayer } from 'clashofclans.js';
import { AttachmentBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder } from 'discord.js';
import moment from 'moment';
import { createHmac } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { LegendArmiesDto, LegendTripleRatesDto } from '../api/generated.js';
import { CWLRankCard } from '../helper/cwl.helper.js';
import type { Tournament } from '../helper/legends.helper.js';
import { Util } from '../util/toolkit.js';

// Discord rejects a media URL longer than this.
const MAX_MEDIA_URL = 2048;

const ACCEPT_CARD = 'image/webp, image/jpeg';

/** The attachment name for a card, by the format image-service sent, so either side can deploy first. */
const cardFileName = (res: Response, name: string) =>
  `${name}.${res.headers.get('content-type') === 'image/webp' ? 'webp' : 'jpeg'}`;

/** Fetches a card from image-service as WebP, POSTing `body` when there is one. */
export const fetchCard = async (path: string, name: string, body?: object) => {
  const res = await fetch(`${process.env.IMAGE_GEN_API_BASE_URL}/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: body
      ? { 'Content-Type': 'application/json', 'Accept': ACCEPT_CARD }
      : { Accept: ACCEPT_CARD },
    body: body && JSON.stringify(body)
  });
  const file = cardFileName(res, name);
  return {
    file: Buffer.from(await res.arrayBuffer()),
    name: file,
    attachmentKey: `attachment://${file}`
  };
};

function formatNumber(num: number) {
  return `${num > 0 ? '+' : ''}${num.toFixed(0)}`;
}

export interface LegendCardStats {
  rank?: { rank: number };
  /** One per season day, null for a day with nothing tracked. */
  days: ({ offense: number; defense: number; attacks: number } | null)[];
  /** Counts of 0★ to 3★ results. */
  attackStars: number[];
  defenseStars: number[];
  mostUsed?: MostUsed;
}

type MostUsed = Pick<LegendArmiesDto, 'attacks' | 'heroes' | 'army'>;

export const createLegendGraph = async ({
  datasets,
  labels,
  data,
  season,
  seasonStart,
  seasonEnd,
  lastSeason,
  prevFinalTrophies,
  stats
}: {
  datasets: any[];
  labels: Date[];
  data: {
    name: string;
    townHallLevel: number;
    trophies: number;
    clan?: {
      name: string;
      badgeUrls: {
        large: string;
      };
    };
  };
  season: any;
  seasonStart: Date;
  seasonEnd: Date;
  lastSeason?: any;
  prevFinalTrophies: number | string;
  stats?: LegendCardStats;
}) => {
  return fetchCard('legends/graph', 'legend-rank-card', {
    datasets,
    labels,
    name: data.name,
    avgNetGain: formatNumber(season.avgGain),
    avgOffense: formatNumber(season.avgOffense),
    avgDefense: formatNumber(season.avgDefense),
    prevAvgNetGain: lastSeason ? formatNumber(lastSeason.avgGain) : '',
    prevAvgOffense: lastSeason ? formatNumber(lastSeason.avgOffense) : '',
    prevAvgDefense: lastSeason ? formatNumber(lastSeason.avgDefense) : '',
    townHall: data.townHallLevel.toString(),
    prevFinalTrophies,
    prevSeason: lastSeason
      ? moment.utc(Util.getLeagueSeasonById(lastSeason._id).startTime).format('D MMM')
      : '',
    currentTrophies: data.trophies.toFixed(0),
    clanName: data.clan?.name,
    clanBadgeURL: data.clan?.badgeUrls.large,
    season: `${moment.utc(seasonStart).format('D MMM')} – ${moment.utc(seasonEnd).format('D MMM YYYY')}`,
    ...stats
  });
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Trophies and battles per game day of a tournament week, Monday first, up to the latest day played. */
const rankedDays = (tournament: Tournament) => {
  const days = Array.from({ length: 7 }, () => ({
    offense: 0,
    defense: 0,
    attacks: 0,
    defenses: 0
  }));
  let latest = -1;
  for (const battle of tournament.battles) {
    const index = Math.floor(
      (new Date(battle.ingestedAt).getTime() - tournament.weekStart.getTime()) / DAY_MS
    );
    const day = days[index];
    if (!day) continue;
    latest = Math.max(latest, index);
    if (battle.isAttack) {
      day.offense += battle.trophyChange;
      day.attacks++;
    } else {
      day.defense += battle.trophyChange;
      day.defenses++;
    }
  }
  return days.slice(0, latest + 1);
};

const starCounts = (battles: Tournament['battles']) => {
  const counts = [0, 0, 0, 0];
  for (const battle of battles) counts[battle.stars]++;
  return counts;
};

export const createRankedGraph = async ({
  player,
  tournament,
  lastTournament,
  mostUsed
}: {
  player: APIPlayer;
  tournament: Tournament;
  lastTournament: Tournament | null;
  mostUsed?: MostUsed;
}) => {
  const league = tournament.league!;
  const leagueId = String(league.id);
  const lastDays = lastTournament ? rankedDays(lastTournament) : [];
  const lastAttacks = lastDays.reduce((sum, day) => sum + day.attacks, 0);
  const lastOffense = lastDays.reduce((sum, day) => sum + day.offense, 0);

  return fetchCard('legends/ranked-graph', 'ranked-week-card', {
    name: player.name,
    townHall: player.townHallLevel.toString(),
    clanName: player.clan?.name,
    clanBadgeURL: player.clan?.badgeUrls.large,
    league: { id: league.id, name: league.name, iconUrl: league.iconUrls.large },
    weekStart: tournament.weekStart.toISOString(),
    trophies: tournament.member.leagueTrophies,
    rank: tournament.rank,
    promotion: tournament.promotionZone,
    demotion: tournament.demotionZone,
    attacksAllowed: BattlesPerWeek[leagueId] ?? 0,
    members: tournament.members,
    days: rankedDays(tournament),
    lastWeek: lastDays.length
      ? {
          days: lastDays.map((day) => day.offense + day.defense),
          perAttack: lastAttacks ? Math.round(lastOffense / lastAttacks) : undefined
        }
      : undefined,
    attackStars: starCounts(tournament.battles.filter((b) => b.isAttack)),
    defenseStars: starCounts(tournament.battles.filter((b) => !b.isAttack)),
    defenseWins: tournament.member.defenseWinCount,
    mostUsed
  });
};

export const getCWLSummaryImage = async ({
  ranks,
  activeRounds,
  leagueId,
  medals,
  rankIndex,
  season,
  totalRounds
}: {
  ranks: CWLRankCard[];
  rankIndex: number;
  season: string;
  medals: number;
  leagueId: number;
  activeRounds: number;
  totalRounds: number;
}) => {
  return fetchCard('wars/cwl-ranks', 'clan-war-league-ranking', {
    ranks,
    rankIndex,
    season,
    medals,
    leagueName: WAR_LEAGUE_MAP[leagueId],
    rounds: `${activeRounds}/${totalRounds}`
  });
};

export const createTrophyThresholdsGraph = async ({
  datasets,
  labels,
  title
}: {
  datasets: any[];
  labels: string[];
  title: string;
}) => {
  return fetchCard('clans/activity', 'legend-ranking-threshold', {
    labels: labels,
    datasets,
    offset: 0,
    unit: 'day',
    title
  });
};

export const createTripleRateCard = async (data: LegendTripleRatesDto) => {
  return fetchCard('legends/triple-rate', 'legend-triple-rate', data);
};

export interface BattleCardUnit {
  name: string;
  count: number;
  type: 'troop' | 'super' | 'siege' | 'squad' | 'spell';
}

/** What image-service's `POST /legends/battle-card` draws: one Legend League attack or defense. */
export interface LegendBattleCardPayload {
  player: { name: string; tag: string; leagueIconURL: string | null };
  clan: { name: string; tag: string } | null;
  /** A legend battle's day. A ranked battle has `week` and `group` instead. */
  day: {
    net: number;
    attacks: number;
    defenses: number;
    offense?: number;
    defense?: number;
  } | null;
  week: {
    trophies: number;
    offense: number;
    defense: number;
    attacks: number;
    defenses: number;
    battles: number;
  } | null;
  group: { rank: number; size: number; zone: 'promotion' | 'stay' | 'demotion' } | null;
  battle: { attack: boolean; stars: number; destruction: number; trophyChange: number };
  /** The trophies after the battle and the player's global rank there. */
  rank: { trophies: number; estimate: number } | null;
  opponent: {
    name: string;
    tag: string;
    townHall: number;
    clanName: string | null;
    clanBadgeURL: string | null;
  };
  army: {
    heroes: { name: string; equipment: string[]; pet: string | null }[];
    troops: BattleCardUnit[];
    spells: BattleCardUnit[];
    clanCastle: BattleCardUnit[];
  };
}

/**
 * A signed image-service URL that renders `card`, so Discord fetches it and nothing is uploaded.
 * It ends in `<card>.jpeg` because phones save the image under the last segment, and a long name fails to save.
 * Null without CARD_URL_SECRET, or when the URL would be too long for Discord.
 */
const signedCardURL = (group: 'capital' | 'legends', card: string, payload: object) => {
  const secret = process.env.CARD_URL_SECRET;
  if (!secret) return null;

  const signed = `v1.${deflateRawSync(JSON.stringify(payload), { level: 9 }).toString('base64url')}`;
  const signature = createHmac('sha256', secret).update(signed).digest('base64url').slice(0, 22);
  const url = `${process.env.IMAGE_GEN_API_BASE_URL!}/${group}/${signed}.${signature}/${card}.jpeg`;
  return url.length <= MAX_MEDIA_URL ? url : null;
};

export const legendBattleCardURL = (payload: LegendBattleCardPayload) =>
  signedCardURL('legends', 'battle-card', payload);

interface RaidStats {
  totalLoot: number;
  totalAttacks: number;
  attacksPerRaid: number | string;
  lootPerRaid: number | string;
  lootPerAttack: number | string;
}

/** What image-service's raid performance card draws: a clan's raid weekend, offense and defense. */
export interface RaidPerformanceCardPayload {
  clanName: string;
  clanBadgeUrl: string;
  trophies: number;
  startDate: Date;
  endDate: Date;
  offensive: RaidStats & { projectedLoot: number | string };
  defensive: RaidStats;
}

export const raidPerformanceCardURL = (payload: RaidPerformanceCardPayload) =>
  signedCardURL('capital', 'raid-performance-card', payload);

/** A card Discord fetches from a signed URL, or one to upload when there's no URL. */
export type CardImage = { url: string } | { file: Buffer; name: string };

/** The raid medals or trophies card, as a signed URL, or uploaded when card URLs are off. */
export const raidCard = async (
  kind: 'medals' | 'trophies',
  name: string,
  payload: Record<string, string>
): Promise<CardImage> => {
  const url = signedCardURL('capital', `raid-${kind}-card`, payload);
  if (url) return { url };

  const card = await fetchCard(
    `capital/raid-${kind}-card?${new URLSearchParams(payload).toString()}`,
    name
  );
  return { file: card.file, name: card.name };
};

/** A media gallery of cards, and the files for those that must be uploaded. */
export const cardGallery = (cards: CardImage[]) => ({
  gallery: new MediaGalleryBuilder().addItems(
    cards.map((card) =>
      new MediaGalleryItemBuilder().setURL('url' in card ? card.url : `attachment://${card.name}`)
    )
  ),
  files: cards.flatMap((card) =>
    'file' in card ? [new AttachmentBuilder(card.file, { name: card.name })] : []
  )
});

export const createLegendBattleCard = async (payload: LegendBattleCardPayload, name: string) => {
  const res = await fetch(`${process.env.IMAGE_GEN_API_BASE_URL!}/legends/battle-card`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': ACCEPT_CARD },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000)
  });
  if (!res.ok) throw new Error(`Battle card failed with ${res.status}`);
  return { file: Buffer.from(await res.arrayBuffer()), name: cardFileName(res, name) };
};
