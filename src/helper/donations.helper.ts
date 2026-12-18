import { parallel } from 'radash';
import { container } from 'tsyringe';
import { api, encode } from '../api/axios.js';
import { Client } from '../struct/client.js';
import { errorStack } from '../util/logger.js';

type Totals = { donations: number; donationsReceived: number };

/** Season totals per player, then per season id. */
export type SeasonDonations = Map<string, Map<string, Totals>>;

/** Each player's donations in a clan between two times, keyed by tag. */
export const getClanDonations = async (clanTag: string, startDate: Date, endDate: Date) => {
  const { data } = await api.clans.getClanDonations({
    clanTag: encode(clanTag),
    startDate: startDate.toISOString(),
    endDate: endDate.toISOString()
  });
  return new Map(data.items.map((item) => [item.tag, item]));
};

/** Like getClanDonations, but null when the API fails, for replies that can go without donations. */
export const findClanDonations = (clanTag: string, startDate: Date, endDate: Date) =>
  getClanDonations(clanTag, startDate, endDate).catch((error: unknown) => {
    container.resolve(Client).logger.error(errorStack(error), { label: 'ClanDonations' });
    return null;
  });

const addSeason = (totals: SeasonDonations, tag: string, season: string, add: Totals) => {
  const seasons = totals.get(tag) ?? new Map<string, Totals>();
  const current = seasons.get(season) ?? { donations: 0, donationsReceived: 0 };
  seasons.set(season, {
    donations: current.donations + add.donations,
    donationsReceived: current.donationsReceived + add.donationsReceived
  });
  totals.set(tag, seasons);
};

/** What each player gave and got in these clans, per league season, for the latest seasons. */
export const getClansSeasonDonations = async (clanTags: string[], limit: number) => {
  const clans = await Promise.all(
    clanTags.map((clanTag) => api.clans.getClanDonationSeasons({ clanTag: encode(clanTag), limit }))
  );
  const totals: SeasonDonations = new Map();
  for (const { data } of clans) {
    for (const { season, items } of data.items) {
      for (const item of items) addSeason(totals, item.tag, season, item);
    }
  }
  return totals;
};

/** What these players gave and got per season, in every clan or only in `clanTags`. */
export const getPlayersSeasonDonations = async (
  playerTags: string[],
  clanTags: string[],
  limit: number
) => {
  const players = await parallel(5, playerTags, (playerTag) =>
    api.players.getPlayerSeasons({ playerTag: encode(playerTag), limit })
  );
  const totals: SeasonDonations = new Map();
  players.forEach(({ data }, i) => {
    for (const { season, clans } of data.items) {
      for (const clan of clans) {
        if (clanTags.length && !clanTags.includes(clan.tag)) continue;
        addSeason(totals, playerTags[i], season, clan);
      }
    }
  });
  return totals;
};
