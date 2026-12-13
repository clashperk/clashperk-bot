import {
  ActionRowBuilder,
  BaseInteraction,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  CommandInteraction,
  EmbedBuilder
} from 'discord.js';
import moment from 'moment';
import { group, sum } from 'radash';
import { getClansClanGamesPoints } from '../../helper/clan-games.helper.js';
import { Command } from '../../lib/handlers.js';
import { CreateGoogleSheet, createGoogleSheet } from '../../struct/google.js';
import { EMOJIS } from '../../util/emojis.js';
import {
  clanGamesMaxPoints,
  clanGamesSortingAlgorithm,
  clanGamesWindow,
  getExportComponents,
  padStart
} from '../../util/helper.js';
import { Util } from '../../util/toolkit.js';

export default class SummaryClanGamesCommand extends Command {
  public constructor() {
    super('summary-clan-games', {
      category: 'none',
      channel: 'guild',
      clientPermissions: ['EmbedLinks', 'UseExternalEmojis'],
      defer: true
    });
  }

  public async exec(
    interaction: CommandInteraction<'cached'> | ButtonInteraction<'cached'>,
    args: {
      season?: string;
      clans?: string;
      max_points?: boolean;
      clans_only?: boolean;
      show_time?: boolean;
      export_disabled?: boolean;
      export?: boolean;
    }
  ) {
    const { clans, resolvedArgs } = await this.client.storage.handleSearch(interaction, {
      args: args.clans
    });
    if (!clans) return;

    const seasonId = this.getSeasonId(args.season);
    const queried = await this.query(
      clans.map((clan) => clan.tag),
      seasonId
    );

    const clansEmbed = this.clanScoreboard({
      clans: queried?.clans ?? [],
      seasonId
    });
    const playersEmbed = this.playerScoreboard(interaction, {
      members: queried?.members ?? [],
      maxPoints: args.max_points,
      seasonId,
      showTime: args.show_time
    });
    const embed = args.clans_only ? clansEmbed : playersEmbed;

    const payload = {
      cmd: this.id,
      clans: resolvedArgs,
      season: args.season,
      max_points: args.max_points,
      clans_only: args.clans_only,
      show_time: args.show_time,
      export_disabled: args.export_disabled
    };

    const customIds = {
      refresh: this.createId({ ...payload, export_disabled: false }),
      toggle: this.createId({ ...payload, clans_only: !args.clans_only }),
      show_time: this.createId({ ...payload, show_time: !args.show_time }),
      export: this.createId({ ...payload, defer: false, export: true, export_disabled: true })
    };

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setEmoji(EMOJIS.REFRESH)
        .setStyle(ButtonStyle.Secondary)
        .setCustomId(customIds.refresh),
      new ButtonBuilder()
        .setLabel(args.clans_only ? 'Players Summary' : 'Clans Summary')
        .setStyle(ButtonStyle.Secondary)
        .setCustomId(customIds.toggle)
    );

    const optionalRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setLabel(args.show_time ? 'Scoreboard' : 'Fastest Completion')
        .setStyle(ButtonStyle.Secondary)
        .setCustomId(customIds.show_time)
    );
    const components = args.clans_only ? [] : [optionalRow];

    row.addComponents(
      new ButtonBuilder()
        .setEmoji(EMOJIS.EXPORT)
        .setLabel('Export')
        .setStyle(ButtonStyle.Secondary)
        .setCustomId(customIds.export)
        .setDisabled(typeof args.export_disabled === 'boolean' && args.export_disabled)
    );

    if (args.export && interaction.isButton()) {
      await interaction.editReply({
        embeds: [embed],
        components: [...components, row],
        message: interaction.message.id
      });
      await this.export(interaction, queried?.members ?? []);
    } else {
      await interaction.editReply({ embeds: [embed], components: [...components, row] });
    }
  }

  private async export(interaction: ButtonInteraction<'cached'>, members: ClanGamesMember[]) {
    const sheets: CreateGoogleSheet[] = [
      {
        title: Util.escapeSheetName(`Members`),
        columns: [
          { name: 'NAME', width: 160, align: 'LEFT' },
          { name: 'TAG', width: 120, align: 'LEFT' },
          { name: 'CLAN', width: 160, align: 'LEFT' },
          { name: 'POINTS', width: 100, align: 'RIGHT' },
          { name: 'FINISHED', width: 160, align: 'RIGHT' }
        ],
        rows: members.map((m) => [m.name, m.tag, m.clan.name, m.points, m.finishedAt])
      }
    ];

    const spreadsheet = await createGoogleSheet(`${interaction.guild.name} [Clan Games]`, sheets);
    return interaction.editReply({ components: getExportComponents(spreadsheet) });
  }

  private clanScoreboard({
    clans,
    seasonId
  }: {
    clans: { name: string; tag: string; points: number; players: number }[];
    seasonId: string;
  }) {
    const embed = new EmbedBuilder();
    embed.setAuthor({ name: `Clan Games Scoreboard (${seasonId})` });
    embed.setDescription(
      [
        `\` # PLAYERS POINTS\` \u200b **CLANS**`,
        ...clans.slice(0, 99).map((clan, idx) => {
          const points = padStart(clan.points, 6);
          const players = padStart(`${Math.min(clan.players, 50)}/50`, 6);
          return `\`${padStart(++idx, 2)} ${players}  ${points}\` \u200b \u200e[${clan.name}](http://cprk.us/c/${clan.tag.replace('#', '')})`;
        })
      ].join('\n')
    );
    embed.setFooter({ text: `Season ${seasonId}` });
    embed.setTimestamp();
    return embed;
  }

  private playerScoreboard(
    interaction: BaseInteraction,
    {
      members,
      maxPoints = false,
      seasonId,
      showTime
    }: {
      members: {
        name: string;
        tag: string;
        points: number;
        finishedAt?: Date;
        timeTaken?: number;
      }[];
      maxPoints?: boolean;
      seasonId: string;
      showTime?: boolean;
    }
  ) {
    const maxSeasonPoints = clanGamesMaxPoints(seasonId);
    const total = members.reduce(
      (prev, mem) => prev + (maxPoints ? mem.points : Math.min(mem.points, maxSeasonPoints)),
      0
    );
    members
      .sort((a, b) => b.points - a.points)
      .sort((a, b) =>
        clanGamesSortingAlgorithm(a.finishedAt?.getTime() ?? 0, b.finishedAt?.getTime() ?? 0)
      );

    const embed = new EmbedBuilder()
      .setAuthor({
        name: `${interaction.guild!.name} Clan Games Scoreboard`,
        iconURL: interaction.guild!.iconURL()!
      })
      .setDescription(
        [
          `**[${this.i18n('command.clan_games.title', { lng: interaction.locale })} (${seasonId})](https://docs.clashperk.com/faq)**`,
          showTime
            ? `\`\`\`\n\u200e\u2002# ${' '.padEnd(7, ' ')}  ${'NAME'.padEnd(20, ' ')}`
            : `\`\`\`\n\u200e\u2002# POINTS  ${'NAME'.padEnd(20, ' ')}`,
          members
            .slice(0, 99)
            // TODO: fix timing issues
            .filter((d) =>
              showTime ? d.points >= maxSeasonPoints && d.timeTaken && d.timeTaken > 0 : true
            )
            .map((m, i) => {
              const completionTime = this._formatTime(m.timeTaken).padStart(7, ' ');
              const points = m.points.toString().padStart(5, ' ');
              if (showTime) {
                return `\u200e${(++i).toString().padStart(2, '\u2002')} ${completionTime}  ${m.name}`;
              }
              return `\u200e${(++i).toString().padStart(2, '\u2002')}  ${points}  ${m.name}`;
            })
            .join('\n'),
          '```'
        ].join('\n')
      );

    embed.setFooter({ text: `Points: ${total} [Avg: ${(total / members.length).toFixed(2)}]` });
    embed.setTimestamp();
    return embed;
  }

  private getSeasonId(seasonId?: string) {
    if (seasonId) return seasonId;
    return this.latestSeason;
  }

  private get latestSeason() {
    const now = new Date();
    if (now.getDate() < 20) now.setMonth(now.getMonth() - 1);
    return now.toISOString().slice(0, 7);
  }

  private async query(clanTags: string[], seasonId: string) {
    const maxPoints = clanGamesMaxPoints(seasonId);
    const { startTime } = clanGamesWindow(seasonId);
    const rows = await getClansClanGamesPoints(clanTags, seasonId);

    const clans = Object.values(group(rows, (row) => row.clanTag))
      .map((clanRows) => ({
        name: clanRows![0].clanName,
        tag: clanRows![0].clanTag,
        points: sum(clanRows!, (row) => Math.min(row.points, maxPoints)),
        players: clanRows!.filter((row) => row.points >= 1).length
      }))
      .sort((a, b) => b.points - a.points);

    const members: ClanGamesMember[] = rows
      .map((row) => ({
        name: row.name,
        tag: row.tag,
        points: row.points,
        finishedAt: row.maxedAt ?? undefined,
        timeTaken: row.maxedAt ? row.maxedAt.getTime() - startTime.getTime() : undefined,
        clan: { name: row.clanName, tag: row.clanTag }
      }))
      .sort((a, b) => b.points - a.points);

    return { clans, members };
  }

  private _formatTime(diff?: number) {
    if (!diff) return '';
    if (diff >= 24 * 60 * 60 * 1000) {
      return moment.duration(diff).format('d[d] h[h]', { trim: 'both mid' });
    }
    return moment.duration(diff).format('h[h] m[m]', { trim: 'both mid' });
  }
}

interface ClanGamesMember {
  name: string;
  tag: string;
  points: number;
  finishedAt?: Date;
  timeTaken?: number;
  clan: {
    name: string;
    tag: string;
  };
}
