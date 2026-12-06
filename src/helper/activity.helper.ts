import { api, encode } from '../api/axios.js';

/** A clan's daily activity averages over the last 30 days; null when the API can't say. */
export const getClanDailyAverage = async (clanTag: string) => {
  const result = await api.clans
    .getClanActivityStats({ clanTag: encode(clanTag), days: 30 })
    .catch(() => null);
  return result?.data.dailyAverage ?? null;
};
