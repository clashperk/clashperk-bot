import { APIClan } from 'clashofclans.js';
import { EmbedBuilder } from 'discord.js';
import { cluster, unique } from 'radash';
import { container } from 'tsyringe';
import { api } from '../api/axios.js';
import { ClanGamesPointsDto } from '../api/generated.js';
import { Client } from '../struct/client.js';
import { EMOJIS } from '../util/emojis.js';
import { clanGamesMaxPoints, clanGamesWindow, padStart } from '../util/helper.js';

const TAGS_PER_REQUEST = 100;

export interface ClanGamesPoints {
  season: string;
  clanTag: string;
  clanName: string;
  tag: string;
  name: string;
  /** Points the player earned in this clan. */
  points: number;
  completedAt: Date | null;
  maxedAt: Date | null;
}

const toClanGamesPoints = (row: ClanGamesPointsDto): ClanGamesPoints => ({
  season: row.season,
  clanTag: row.clanTag,
  clanName: row.clanName,
  tag: row.tag,
  name: row.name,
  points: row.points,
  completedAt: row.completedAt ? new Date(row.completedAt) : null,
  maxedAt: row.maxedAt ? new Date(row.maxedAt) : null
});

/** Clan Games points per clan and player, for the players who scored in these clans. */
export const getClansClanGamesPoints = async (clanTags: string[], season: string) => {
  const pages = await Promise.all(
    cluster(unique(clanTags), TAGS_PER_REQUEST).map((tags) =>
      api.clans.getClansClanGames({ clanTags: tags.join(','), season })
    )
  );
  return pages.flatMap(({ data }) => data.items.map(toClanGamesPoints));
};

/** Clan Games points per season and clan for these players, `limit` seasons ending with `season`. */
export const getPlayersClanGamesPoints = async (
  playerTags: string[],
  season: string,
  limit = 1
) => {
  const pages = await Promise.all(
    cluster(unique(playerTags), TAGS_PER_REQUEST).map((tags) =>
      api.players.getPlayersClanGames({ playerTags: tags.join(','), season, limit })
    )
  );
  return pages.flatMap(({ data }) => data.items.map(toClanGamesPoints));
};

export interface ClanGamesTotal {
  season: string;
  tag: string;
  name: string;
  /** Points across the clans given. */
  points: number;
  /** The clan they scored most in. */
  clan: { tag: string; name: string };
  /** The earliest time they reached the max in one of these clans. */
  maxedAt: Date | null;
}

/** One total per season and player, from their points per clan. */
export const totalClanGamesPoints = (rows: ClanGamesPoints[]) => {
  const totals = new Map<string, ClanGamesTotal>();
  for (const row of [...rows].sort((a, b) => b.points - a.points)) {
    const key = `${row.season}:${row.tag}`;
    const total = totals.get(key);
    if (!total) {
      totals.set(key, {
        season: row.season,
        tag: row.tag,
        name: row.name,
        points: row.points,
        clan: { tag: row.clanTag, name: row.clanName },
        maxedAt: row.maxedAt
      });
      continue;
    }
    total.points += row.points;
    if (row.maxedAt && (!total.maxedAt || row.maxedAt < total.maxedAt)) total.maxedAt = row.maxedAt;
  }
  return [...totals.values()];
};

/**
 * Each member's points in `clanTag`. `points` on input is their Games Champion total now: a member
 * who scored only here these games gets it minus the worker's start, so the last pass counts too.
 */
export const getClanGamesLivePoints = async (
  clanTag: string,
  season: string,
  members: { tag: string; name: string; points: number }[]
) => {
  const tags = members.map((member) => member.tag);
  const [rows, starts] = await Promise.all([
    getPlayersClanGamesPoints(tags, season),
    container.resolve(Client).redis.getClanGamesStarts(tags, clanGamesWindow(season).startTime)
  ]);

  return members.map((member) => {
    const played = rows.filter((row) => row.tag === member.tag);
    const here = played.find((row) => row.clanTag === clanTag);
    const elsewhere = played.some((row) => row.clanTag !== clanTag);
    const stored = here?.points ?? 0;
    const start = starts.get(member.tag);
    return {
      tag: member.tag,
      name: member.name,
      points: elsewhere || start === undefined ? stored : Math.max(member.points - start, stored),
      maxedAt: here?.maxedAt ?? null,
      onlyElsewhere: elsewhere && !here
    };
  });
};

export const clanGamesEmbedMaker = (
  clan: APIClan,
  {
    color,
    seasonId,
    members,
    filters
  }: {
    color?: number | null;
    seasonId: string;
    filters?: { maxPoints?: boolean; minPoints?: boolean };
    members: { name: string; points: number }[];
  }
) => {
  const maxPoints = clanGamesMaxPoints(seasonId);
  const total = members.reduce((prev, mem) => prev + Math.min(mem.points, maxPoints), 0);
  const maxTotal = maxPoints === 5000 ? 75000 : 50000;
  const tiers = [3000, 7500, 12000, 18000, 30000, 50000, 75000];

  const embed = new EmbedBuilder();
  if (color) embed.setColor(color);
  embed.setAuthor({ name: `${clan.name} (${clan.tag})`, iconURL: clan.badgeUrls.medium });
  embed.setDescription(
    [
      `**[Clan Games Scoreboard (${seasonId})](https://docs.clashperk.com/faq)**`,
      `\`\`\`\n\u200e\u2002# POINTS \u2002 ${'NAME'.padEnd(20, ' ')}`,
      members
        .slice(0, 55)
        .filter((d) => (filters?.minPoints ? d.points > 0 : d.points >= 0))
        .map((m, i) => {
          const points = padStart(filters?.maxPoints ? m.points : Math.min(maxPoints, m.points), 6);
          return `\u200e${(++i).toString().padStart(2, '\u2002')} ${points} \u2002 ${m.name}`;
        })
        .join('\n'),
      '```'
    ].join('\n')
  );

  if (total <= maxTotal) {
    const maxBars = 38;
    const next = tiers.find((t) => t > total) ?? maxTotal;
    // const progress = Math.floor((total / next) * maxBars);
    // const progressBar = [...Array(progress).fill('■'), ...Array(maxBars - progress).fill('□')].join('');
    const text = `${total} && ${next} (Tier ${tiers.indexOf(next) + 1})`;

    embed.setDescription(
      [
        embed.data.description!,
        `${EMOJIS.CLAN_GAMES} \`${text.replace(/&&/g, '-'.padStart(maxBars - text.length - 1, '-'))}\``
        // `\`${progressBar}\``
      ].join('\n')
    );
  }

  embed.setFooter({ text: `Points: ${total} [Avg: ${(total / clan.members).toFixed(2)}]` });
  embed.setTimestamp();
  return embed;
};
