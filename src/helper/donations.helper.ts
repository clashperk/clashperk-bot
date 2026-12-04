import { api, encode } from '../api/axios.js';

/** Each player's donations in a clan between two times, keyed by tag. */
export const getClanDonations = async (clanTag: string, startDate: Date, endDate: Date) => {
  const { data } = await api.clans.getClanDonations({
    clanTag: encode(clanTag),
    startDate: startDate.toISOString(),
    endDate: endDate.toISOString()
  });
  return new Map(data.items.map((item) => [item.tag, item]));
};
