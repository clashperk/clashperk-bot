import { APIClan } from 'clashofclans.js';
import { ButtonInteraction, CommandInteraction, EmbedBuilder, User } from 'discord.js';
import moment from 'moment';
import {
  getClanCapitalContributions,
  getPlayerCapitalContributions
} from '../../helper/capital-contributions.helper.js';
import { Command } from '../../lib/handlers.js';
import { CreateGoogleSheet, createGoogleSheet } from '../../struct/google.js';
import { getExportComponents } from '../../util/helper.js';
import { handlePagination } from '../../util/pagination.js';
import { Util } from '../../util/toolkit.js';
import { cluster } from 'radash';

const HISTORY_WEEKS = 14;

/** The last 14 raid weeks, this one included. */
const historyRange = (): [Date, Date] => [
  moment()
    .subtract(HISTORY_WEEKS - 1, 'weeks')
    .toDate(),
  new Date()
];

export default class CapitalContributionHistoryCommand extends Command {
  public constructor() {
    super('capital-contribution-history', {
      category: 'none',
      channel: 'guild',
      clientPermissions: ['EmbedLinks'],
      defer: true
    });
  }

  public async exec(
    interaction: CommandInteraction<'cached'>,
    args: { clans?: string; player?: string; user?: User }
  ) {
    const result = await this.getHistory(interaction, args);
    if (!result) return null;
    if (!result.length) {
      return interaction.editReply(this.i18n('common.no_data', { lng: interaction.locale }));
    }

    result.sort((a, b) => b.weeks.length - a.weeks.length || b.total - a.total);
    return handlePagination(interaction, this.getEmbeds(interaction, result), (action) =>
      this.export(action, result)
    );
  }

  private async getHistory(
    interaction: CommandInteraction<'cached'>,
    args: { clans?: string; player?: string; user?: User }
  ) {
    if (args.user) {
      return this.playersHistory(await this.client.resolver.getLinkedPlayerTags(args.user.id));
    }

    if (args.player) {
      const player = await this.client.resolver.resolvePlayer(interaction, args.player);
      return player ? this.playersHistory([player.tag]) : null;
    }

    const { clans } = await this.client.storage.handleSearch(interaction, { args: args.clans });
    if (!clans) return null;
    return this.clansHistory(await this.client.redis.getClans(clans.map((clan) => clan.tag)));
  }

  /** Each player's gold per raid week, across every clan they gave to. */
  private async playersHistory(playerTags: string[]): Promise<AggregatedResult[]> {
    const [startDate, endDate] = historyRange();
    const players = await Promise.all(
      playerTags.map((tag) => getPlayerCapitalContributions(tag, startDate, endDate))
    );
    return players
      .filter((player) => player.items.length)
      .map((player) => ({
        name: player.name ?? player.tag,
        tag: player.tag,
        total: player.items.reduce((sum, item) => sum + item.contributed, 0),
        weeks: player.items.map((item) => ({ week: item.weekId, total: item.contributed }))
      }));
  }

  /** Each current member's gold per raid week, given to these clans. */
  private async clansHistory(clans: APIClan[]): Promise<AggregatedResult[]> {
    const [startDate, endDate] = historyRange();
    const perClan = await Promise.all(
      clans.map((clan) => getClanCapitalContributions(clan.tag, startDate, endDate))
    );
    const memberTags = new Set(
      clans.flatMap((clan) => clan.memberList.map((member) => member.tag))
    );

    const players = new Map<string, AggregatedResult>();
    for (const item of perClan.flat()) {
      if (!memberTags.has(item.tag)) continue;
      const player = players.get(item.tag) ?? {
        name: item.name,
        tag: item.tag,
        total: 0,
        weeks: []
      };
      const week = player.weeks.find(({ week }) => week === item.weekId);
      if (week) week.total += item.contributed;
      else player.weeks.push({ week: item.weekId, total: item.contributed });
      player.total += item.contributed;
      players.set(item.tag, player);
    }

    for (const player of players.values())
      player.weeks.sort((a, b) => b.week.localeCompare(a.week));
    return [...players.values()];
  }

  private getEmbeds(interaction: CommandInteraction<'cached'>, result: AggregatedResult[]) {
    const embeds: EmbedBuilder[] = [];
    for (const chunk of cluster(result, 15)) {
      const embed = new EmbedBuilder();
      embed.setColor(this.client.embed(interaction));
      embed.setTitle('Capital Contribution History (last 3 months)');

      chunk.forEach(({ name, tag, weeks }) => {
        embed.addFields({
          name: `${name} (${tag})`,
          value: [
            '```',
            '\u200e #   LOOT   WEEKEND',
            weeks
              .slice(0, HISTORY_WEEKS)
              .map(
                (week, i) =>
                  `\u200e${(i + 1).toString().padStart(2, ' ')}  ${this.padding(week.total)}  ${moment(
                    week.week
                  )
                    .format('D MMM')
                    .padStart(7, ' ')}`
              )
              .join('\n'),
            '```'
          ].join('\n')
        });
      });

      embeds.push(embed);
    }

    return embeds;
  }

  private async export(interaction: ButtonInteraction<'cached'>, result: AggregatedResult[]) {
    const chunks = result
      .map((r) => {
        const records = r.weeks.reduce<Record<string, IWeek>>((prev, acc) => {
          const weekId = moment(acc.week).format('YYYY-MM-DD');
          prev[weekId] ??= acc;
          return prev;
        }, {});
        return { name: r.name, tag: r.tag, records };
      })
      .flat();

    const weekendIds = Util.getWeekIds(HISTORY_WEEKS);
    const sheets: CreateGoogleSheet[] = [
      {
        title: `Capital Donations History`,
        columns: [
          { name: 'NAME', align: 'LEFT', width: 160 },
          { name: 'TAG', align: 'LEFT', width: 160 },
          ...weekendIds.map((s) => ({ name: s, align: 'RIGHT', width: 100 }))
        ],

        rows: chunks.map((r) => [
          r.name,
          r.tag,
          ...weekendIds.map((id) => r.records[id]?.total ?? 0)
        ])
      }
    ];

    const spreadsheet = await createGoogleSheet(
      `${interaction.guild.name} [Capital Contribution History]`,
      sheets
    );
    return interaction.editReply({
      content: '**Capital Contribution History**',
      components: getExportComponents(spreadsheet)
    });
  }

  private padding(num: number) {
    return num.toString().padStart(6, ' ');
  }
}

interface IWeek {
  week: string;
  total: number;
}

interface AggregatedResult {
  name: string;
  tag: string;
  total: number;
  weeks: IWeek[];
}
