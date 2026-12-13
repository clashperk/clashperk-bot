import { Settings } from '@app/constants';
import { ButtonInteraction, CommandInteraction, EmbedBuilder, User } from 'discord.js';
import moment from 'moment';
import { Command } from '../../lib/handlers.js';
import { CreateGoogleSheet, createGoogleSheet } from '../../struct/google.js';
import { getExportComponents, padStart } from '../../util/helper.js';
import { handlePagination } from '../../util/pagination.js';
import { Util } from '../../util/toolkit.js';
import { cluster, group } from 'radash';
import { getPlayersClanGamesPoints, totalClanGamesPoints } from '../../helper/clan-games.helper.js';

export default class ClanGamesHistoryCommand extends Command {
  public constructor() {
    super('clan-games-history', {
      category: 'activity',
      channel: 'guild',
      clientPermissions: ['EmbedLinks', 'UseExternalEmojis'],
      defer: true
    });
  }

  public async exec(
    interaction: CommandInteraction<'cached'>,
    args: { clans?: string; player?: string; user?: User }
  ) {
    if (args.user) {
      const playerTags = await this.client.resolver.getLinkedPlayerTags(args.user.id);
      const { embeds, result } = await this.getHistory(interaction, playerTags);
      if (!result.length) {
        return interaction.editReply(this.i18n('common.no_data', { lng: interaction.locale }));
      }
      return handlePagination(interaction, embeds, (action) => this.export(action, result));
    }

    if (args.player) {
      const player = await this.client.resolver.resolvePlayer(interaction, args.player);
      if (!player) return null;
      const playerTags = [player.tag];
      const { embeds, result } = await this.getHistory(interaction, playerTags);
      if (!result.length) {
        return interaction.editReply(this.i18n('common.no_data', { lng: interaction.locale }));
      }
      return handlePagination(interaction, embeds, (action) => this.export(action, result));
    }

    const { clans } = await this.client.storage.handleSearch(interaction, { args: args.clans });
    if (!clans) return;

    const _clans = await this.client.redis.getClans(clans.map((clan) => clan.tag));
    const playerTags = _clans.flatMap((clan) => clan.memberList.map((member) => member.tag));
    const { embeds, result } = await this.getHistory(interaction, playerTags);
    if (!result.length) {
      return interaction.editReply(this.i18n('common.no_data', { lng: interaction.locale }));
    }
    return handlePagination(interaction, embeds, (action) => this.export(action, result));
  }

  private async getHistory(interaction: CommandInteraction<'cached'>, playerTags: string[]) {
    const rows = await getPlayersClanGamesPoints(playerTags, Util.clanGamesSeasonId(), 12);
    const totals = totalClanGamesPoints(rows).sort((a, b) => b.season.localeCompare(a.season));
    const result: AggregatedResult[] = Object.values(group(totals, (total) => total.tag)).map(
      (seasons) => ({
        name: seasons![0].name,
        tag: seasons![0].tag,
        seasons: seasons!.map(({ points, season, clan }) => ({ points, season, clan }))
      })
    );

    result.sort((a, b) => b.seasons.length - a.seasons.length);

    const displayClanTag = this.client.settings.get<boolean>(
      interaction.guild,
      Settings.DISPLAY_CLAN_TAG,
      false
    );

    const embeds: EmbedBuilder[] = [];
    for (const chunk of cluster(result, 10)) {
      const embed = new EmbedBuilder();
      embed.setColor(this.client.embed(interaction));
      embed.setTitle('Clan Games History (last 12 months)');

      chunk.forEach((player) => {
        const total = player.seasons.reduce((a, b) => a + b.points, 0);
        embed.addFields({
          name: `${player.name} (${player.tag})`,
          value: [
            `\`\`\`\n\u200e # POINTS  SEASON  CLAN`,
            player.seasons
              .slice(0, 12)
              .map((m, n) => {
                const season = moment(m.season).format('MMM YY');
                return `\u200e${padStart(n + 1, 2)} ${padStart(m.points, 6)}  ${season}  ${displayClanTag ? m.clan.tag : m.clan.name}`;
              })
              .join('\n'),
            `\`\`\`Total: ${total} (Avg: ${(total / player.seasons.length).toFixed(2)})`
          ].join('\n')
        });
      });

      embeds.push(embed);
    }

    return { embeds, result };
  }

  private async export(interaction: ButtonInteraction<'cached'>, result: AggregatedResult[]) {
    const chunks = result
      .map((r) => {
        const seasons = r.seasons.reduce<
          Record<
            string,
            {
              clan: {
                name: string;
                tag: string;
              };
              points: number;
              season: string;
            }
          >
        >((prev, acc) => {
          prev[acc.season] ??= acc;
          return prev;
        }, {});
        return { name: r.name, tag: r.tag, seasons };
      })
      .flat();

    const seasonIds = Util.getMonthIds();
    const sheets: CreateGoogleSheet[] = [
      {
        title: `Clan Games History`,
        columns: [
          { name: 'NAME', align: 'LEFT', width: 160 },
          { name: 'TAG', align: 'LEFT', width: 160 },
          ...seasonIds.map((s) => ({ name: Util.monthLabel(s), align: 'RIGHT', width: 100 }))
        ],

        rows: chunks.map((r) => [
          r.name,
          r.tag,
          ...seasonIds.map((id) => r.seasons[id]?.points ?? 0)
        ])
      }
    ];

    const spreadsheet = await createGoogleSheet(
      `[${interaction.guild.name}] Clan Games History`,
      sheets
    );
    return interaction.editReply({
      content: '**Clan Games History**',
      components: getExportComponents(spreadsheet)
    });
  }
}

interface AggregatedResult {
  name: string;
  tag: string;
  seasons: {
    points: number;
    season: string;
    clan: {
      name: string;
      tag: string;
    };
  }[];
}
