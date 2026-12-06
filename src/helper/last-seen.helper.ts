import { APIClan } from 'clashofclans.js';
import { EmbedBuilder } from 'discord.js';
import { api, encode } from '../api/axios.js';
import { lastSeenTimestampFormat, padStart } from '../util/helper.js';

export const lastSeenEmbedMaker = async (
  clan: APIClan,
  { color, scoreView }: { color?: number | null; scoreView?: boolean }
) => {
  const { data } = await api.clans.getClanLastSeen({ clanTag: encode(clan.tag) });
  const seen = new Map(data.items.map((item) => [item.tag, item]));

  const _members = clan.memberList.map((m) => {
    const mem = seen.get(m.tag);
    return {
      tag: m.tag,
      name: m.name,
      townHallLevel: m.townHallLevel.toString(),
      count: (scoreView ? mem?.scores.last30d : mem?.scores.last24h) ?? 0,
      lastSeen: mem ? Date.now() - new Date(mem.lastSeen).getTime() : 0
    };
  });

  _members.sort((a, b) => a.lastSeen - b.lastSeen);
  const members = _members
    .filter((m) => m.lastSeen > 0)
    .concat(_members.filter((m) => m.lastSeen === 0));

  const embed = new EmbedBuilder();
  embed.setAuthor({ name: `${clan.name} (${clan.tag})`, iconURL: clan.badgeUrls.medium });
  if (color) embed.setColor(color);

  if (scoreView) {
    members.sort((a, b) => b.count - a.count);
    embed.setDescription(
      [
        '**Clan member activity scores (last 30d)**',
        '```',
        `TH  TOTAL AVG  NAME`,
        members
          .map((m) => {
            const townHallLevel = padStart(m.townHallLevel, 2);
            const count = padStart(Math.floor(m.count / 30), 3);
            return `${townHallLevel}  ${padStart(m.count, 4)}  ${count}  ${m.name}`;
          })
          .join('\n'),
        '```'
      ].join('\n')
    );
  } else {
    embed.setDescription(
      [
        `**[Last seen and last 24h activity scores](https://docs.clashperk.com/faq)**`,
        '```',
        `TH  LAST-ON 24H  NAME`,
        members
          .map((m) => {
            const townHallLevel = padStart(m.townHallLevel, 2);
            return `${townHallLevel}  ${lastSeenTimestampFormat(m.lastSeen)}  ${padStart(Math.min(m.count, 99), 2)}  ${m.name}`;
          })
          .join('\n'),
        '```'
      ].join('\n')
    );
  }

  embed.setFooter({ text: `Synced [${members.length}/${clan.members}]` });
  embed.setTimestamp();
  return embed;
};
