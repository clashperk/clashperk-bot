import moment from 'moment';
import { api, encode } from '../api/axios.js';

/** Capital Gold given to a clan per raid week and player. A week is named by the Friday it starts on. */
export const getClanCapitalContributions = async (
  clanTag: string,
  startDate: Date,
  endDate = startDate
) => {
  const { data } = await api.clans.getClanCapitalContributionWeeks({
    clanTag: encode(clanTag),
    startDate: startDate.toISOString(),
    endDate: endDate.toISOString()
  });
  return data.items;
};

/** A player's Capital Gold per raid week, across every clan they gave to. */
export const getPlayerCapitalContributions = async (
  playerTag: string,
  startDate: Date,
  endDate: Date
) => {
  const { data } = await api.players.getPlayerCapitalContributions({
    playerTag: encode(playerTag),
    startDate: startDate.toISOString(),
    endDate: endDate.toISOString()
  });
  return data;
};

/** The start of the raid week named `weekId`: that Friday at 07:00 UTC. */
export const raidWeekStart = (weekId: string) => moment.utc(weekId).add(7, 'h').toDate();

/** The starts of the first and last raid weeks whose Friday falls in `monthId` (YYYY-MM). */
export const monthRaidWeeks = (monthId: string): [Date, Date] => {
  const first = moment.utc(monthId, 'YYYY-MM');
  first.add((12 - first.day()) % 7, 'd');
  const last = moment.utc(monthId, 'YYYY-MM').endOf('month').startOf('day');
  last.subtract((last.day() + 2) % 7, 'd');
  return [raidWeekStart(first.format('YYYY-MM-DD')), raidWeekStart(last.format('YYYY-MM-DD'))];
};
