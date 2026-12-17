import { APIClan } from 'clashofclans.js';
import {
  ActionRowBuilder,
  BaseInteraction,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  CommandInteraction,
  EmbedBuilder,
  StringSelectMenuBuilder,
  embedLength
} from 'discord.js';
import { Command } from '../../lib/handlers.js';
import { BLUE_NUMBERS, EMOJIS, ORANGE_NUMBERS } from '../../util/emojis.js';
import { getClanDonations } from '../../helper/donations.helper.js';
import { Season, Util } from '../../util/toolkit.js';

type ClanTotals = Awaited<ReturnType<typeof getClanDonations>>;

const withRatio = <T extends Pick<DonationStats, 'donations' | 'donationsReceived'>>(row: T) => ({
  ...row,
  difference: row.donations - row.donationsReceived,
  ratio: row.donationsReceived === 0 ? 0 : +(row.donations / row.donationsReceived).toFixed(2),
  total: row.donations + row.donationsReceived
});

const sortRows = <T extends DonationStats>(rows: T[], keys: (keyof T)[], orderBy?: OrderType) => {
  for (const key of keys) {
    rows.sort((a, b) => {
      const diff = (a[key] as number) - (b[key] as number);
      return orderBy === 'asc' ? diff : -diff;
    });
  }
  return rows;
};

export default class DonationSummaryCommand extends Command {
  public constructor() {
    super('summary-donations', {
      category: 'none',
      channel: 'guild',
      clientPermissions: ['EmbedLinks'],
      defer: true
    });
  }

  public async exec(
    interaction: CommandInteraction<'cached'> | ButtonInteraction<'cached'>,
    args: {
      season?: string;
      clans?: string;
      sort_by?: SortType[];
      order_by?: OrderType;
      clans_only?: boolean;
    }
  ) {
    const season = args.season ?? Season.leagueId;

    const { clans, resolvedArgs } = await this.client.storage.handleSearch(interaction, {
      args: args.clans
    });
    if (!clans) return;

    const fetched = await this.client.coc._getClans(clans);
    if (!fetched.length) {
      return interaction.editReply(this.i18n('common.fetch_failed', { lng: interaction.locale }));
    }

    const { startTime, endTime } = Season.getLeagueSeasonById(season);
    const totals = await Promise.all(
      fetched.map((clan) => getClanDonations(clan.tag, startTime, endTime))
    );
    const topClansEmbed = this.clanDonations(interaction, {
      clans: fetched,
      totals,
      sortBy: args.sort_by,
      orderBy: args.order_by
    });
    const topPlayersEmbed = this.playerDonations(interaction, {
      clans: fetched,
      totals,
      seasonId: season,
      sortBy: args.sort_by,
      orderBy: args.order_by
    });

    const payload = {
      cmd: this.id,
      clans: resolvedArgs,
      season: args.season,
      sort_by: args.sort_by,
      order_by: args.order_by,
      clans_only: args.clans_only
    };

    const customId = {
      orderBy: this.createId({ ...payload, string_key: 'order_by' }),
      sortBy: this.createId({ ...payload, array_key: 'sort_by' }),
      refresh: this.createId(payload),
      toggle: this.createId({ ...payload, clans_only: !args.clans_only })
    };

    const buttonRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setStyle(ButtonStyle.Secondary)
        .setCustomId(customId.refresh)
        .setEmoji(EMOJIS.REFRESH)
    );

    const splitted =
      embedLength(topPlayersEmbed.toJSON()) + embedLength(topClansEmbed.toJSON()) > 6000;
    if (splitted) {
      buttonRow.addComponents(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Secondary)
          .setCustomId(customId.toggle)
          .setLabel(args.clans_only ? 'Players Summary' : 'Clans Summary')
      );
    }

    const sortingRow = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(customId.sortBy)
        .setPlaceholder('Sort by')
        .setMaxValues(2)
        .addOptions([
          {
            label: 'Donations',
            description: 'Sorted by donations',
            value: 'donations',
            default: args.sort_by?.includes('donations')
          },
          {
            label: 'Donations Received',
            description: 'Sorted by donations received',
            value: 'donationsReceived',
            default: args.sort_by?.includes('donationsReceived')
          },
          {
            label: 'Donation Difference',
            description: 'Donation difference and ratio',
            value: 'difference',
            default: args.sort_by?.includes('difference')
          },
          {
            label: 'Donation Ratio',
            description: 'Donation ratio',
            value: 'ratio',
            default: args.sort_by?.includes('ratio')
          },
          {
            label: 'Town-Hall Level',
            description: 'Sorted by Town-Hall level',
            value: 'townHallLevel',
            default: args.sort_by?.includes('townHallLevel')
          },
          {
            label: 'Donations + Received',
            description: 'Sum of donations and donations received',
            value: 'total',
            default: args.sort_by?.includes('total')
          }
        ])
    );

    const orderingRow = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(customId.orderBy)
        .setPlaceholder('Order by')
        .addOptions([
          {
            label: 'Descending',
            description: 'High to Low',
            value: 'desc',
            default: args.order_by === 'desc'
          },
          {
            label: 'Ascending',
            description: 'Low to High',
            value: 'asc',
            default: args.order_by === 'asc'
          }
        ])
    );

    return interaction.editReply({
      embeds: splitted
        ? [args.clans_only ? topClansEmbed : topPlayersEmbed]
        : [topClansEmbed, topPlayersEmbed],
      components: [buttonRow, sortingRow, orderingRow]
    });
  }

  private predict(num: number) {
    return num > 999999 ? 7 : num > 99999 ? 6 : 5;
  }

  private columns(sortBy: SortType[] | undefined, rows: DonationStats[]) {
    const width = (values: (number | string)[], min: number) =>
      Math.max(min, ...values.map((value) => value.toString().length));
    const column = (label: string, value: (row: DonationStats) => number | string) => ({
      label,
      value,
      width: width(rows.map(value), label.length)
    });

    const ratio = column('RATIO', (row) => row.ratio);
    if (sortBy?.includes('ratio')) return [column('DON', (row) => row.donations), ratio];
    if (sortBy?.includes('difference')) return [column('DIFF', (row) => row.difference), ratio];
    if (sortBy?.includes('total')) return [column('D+R', (row) => row.total), ratio];

    return [
      {
        ...column('DON', (row) => row.donations),
        width: this.predict(Math.max(...rows.map((row) => row.donations)))
      },
      {
        ...column('REC', (row) => row.donationsReceived),
        width: this.predict(Math.max(...rows.map((row) => row.donationsReceived)))
      }
    ];
  }

  private formatColumns(
    columns: ReturnType<DonationSummaryCommand['columns']>,
    row?: DonationStats
  ) {
    return columns
      .map((col) => (row ? col.value(row) : col.label).toString().padStart(col.width, ' '))
      .join(' ');
  }

  private clanDonations(
    interaction: BaseInteraction<'cached'>,
    {
      clans,
      totals,
      sortBy,
      orderBy
    }: {
      clans: APIClan[];
      totals: ClanTotals[];
      sortBy?: SortType[];
      orderBy?: OrderType;
    }
  ) {
    const embed = new EmbedBuilder().setColor(this.client.embed(interaction)).setAuthor({
      name: `${interaction.guild.name} Top Donations`,
      iconURL: interaction.guild.iconURL({ forceStatic: false })!
    });

    const sum = (clan: ClanTotals, key: 'donations' | 'donationsReceived') =>
      [...clan.values()].reduce((total, player) => total + player[key], 0);
    const aggregated = sortRows(
      clans
        .map((clan, i) =>
          withRatio({
            tag: clan.tag,
            name: clan.name,
            donations: sum(totals[i], 'donations'),
            donationsReceived: sum(totals[i], 'donationsReceived')
          })
        )
        .filter((clan) => clan.total > 0),
      (sortBy ?? ['donations']).map((key) => (key === 'townHallLevel' ? 'donations' : key)),
      orderBy
    );

    const columns = this.columns(sortBy, aggregated);

    if (aggregated.length) {
      embed.setDescription(
        [
          '**Top Clans**',
          `${EMOJIS.HASH} \`\u200e${this.formatColumns(columns)}  ${'CLAN'.padEnd(15, ' ')}\u200f\``,
          Util.splitMessage(
            aggregated
              .map((clan, n) => {
                return `${BLUE_NUMBERS[++n]} \`\u200e${this.formatColumns(columns, clan)}  ${Util.escapeBackTick(clan.name).padEnd(15, ' ')}\u200f\``;
              })
              .join('\n'),
            { maxLength: 4000 }
          )[0]
        ].join('\n')
      );
    }

    return embed;
  }

  private playerDonations(
    interaction: BaseInteraction<'cached'>,
    {
      clans,
      totals,
      seasonId,
      sortBy,
      orderBy
    }: {
      clans: APIClan[];
      totals: ClanTotals[];
      seasonId: string;
      sortBy?: SortType[];
      orderBy?: OrderType;
    }
  ) {
    // Current members only, with what they gave in every listed clan this season.
    const current = new Map(clans.flatMap((clan) => clan.memberList).map((m) => [m.tag, m]));
    const players = new Map<string, DonationStats & { townHallLevel: number }>();
    for (const recorded of totals.flatMap((clan) => [...clan.values()])) {
      const member = current.get(recorded.tag);
      if (!member) continue;
      const player = players.get(member.tag);
      players.set(
        member.tag,
        withRatio({
          tag: member.tag,
          name: member.name,
          townHallLevel: member.townHallLevel,
          donations: (player?.donations ?? 0) + recorded.donations,
          donationsReceived: (player?.donationsReceived ?? 0) + recorded.donationsReceived
        })
      );
    }
    const members = sortRows([...players.values()], sortBy ?? ['donations'], orderBy).slice(0, 100);

    const columns = this.columns(sortBy, members);

    const embed = new EmbedBuilder()
      .setColor(this.client.embed(interaction))
      .setAuthor({ name: `Donation Leaderboard for ${Util.leagueSeasonLabel(seasonId)}` })
      .setFooter({ text: Util.leagueSeasonLabel(seasonId) });

    const isTH = sortBy?.includes('townHallLevel');
    if (members.length) {
      embed.setDescription(
        [
          `${EMOJIS.HASH} \u200e\`${this.formatColumns(columns)}  ${'PLAYER'.padEnd(15, ' ')}\u200f\``,
          Util.splitMessage(
            members
              .map((mem, i) => {
                const icon = (isTH ? ORANGE_NUMBERS : BLUE_NUMBERS)[
                  isTH ? mem.townHallLevel : i + 1
                ];
                return `${icon} \`\u200e${this.formatColumns(columns, mem)}  ${Util.escapeBackTick(mem.name).padEnd(15, ' ')}\u200f\``;
              })
              .join('\n'),
            { maxLength: 4000 }
          )[0]
        ].join('\n')
      );
    }
    return embed;
  }
}

interface DonationStats {
  tag: string;
  name: string;
  donations: number;
  donationsReceived: number;
  difference: number;
  ratio: number;
  total: number;
}

type SortType =
  'donations' | 'donationsReceived' | 'difference' | 'ratio' | 'townHallLevel' | 'total';
type OrderType = 'asc' | 'desc';
