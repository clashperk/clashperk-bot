import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  CommandInteraction,
  EmbedBuilder
} from 'discord.js';
import moment from 'moment';
import {
  getClanCapitalContributions,
  monthRaidWeeks,
  raidWeekStart
} from '../../helper/capital-contributions.helper.js';
import { Args, Command } from '../../lib/handlers.js';
import { EMOJIS } from '../../util/emojis.js';
import { padStart } from '../../util/helper.js';
import { Season, Util } from '../../util/toolkit.js';

export default class SummaryCapitalContributionCommand extends Command {
  public constructor() {
    super('summary-capital-contribution', {
      category: 'none',
      channel: 'guild',
      clientPermissions: ['EmbedLinks'],
      defer: true
    });
  }

  public args(): Args {
    return {
      week: {
        match: 'ENUM',
        enums: Util.getRaidWeekEnums()
      }
    };
  }

  public async exec(
    interaction: CommandInteraction<'cached'>,
    args: { season?: string; week?: string; clans?: string; clans_only?: boolean }
  ) {
    const season = args.season ?? Season.monthId;
    const week = args.week;

    const { clans, resolvedArgs } = await this.client.storage.handleSearch(interaction, {
      args: args.clans
    });
    if (!clans) return;

    const [startDate, endDate] = week
      ? [raidWeekStart(week), raidWeekStart(week)]
      : monthRaidWeeks(season);
    const perClan = await Promise.all(
      clans.map((clan) => getClanCapitalContributions(clan.tag, startDate, endDate))
    );

    const clansGroup = clans
      .map((clan, i) => ({
        name: clan.name,
        tag: clan.tag,
        total: perClan[i].reduce((sum, item) => sum + item.contributed, 0)
      }))
      .filter((clan) => clan.total > 0)
      .sort((a, b) => b.total - a.total);

    const members = new Map<string, { name: string; tag: string; total: number }>();
    for (const item of perClan.flat()) {
      const member = members.get(item.tag) ?? { name: item.name, tag: item.tag, total: 0 };
      member.total += item.contributed;
      members.set(item.tag, member);
    }
    const membersGroup = [...members.values()].sort((a, b) => b.total - a.total).slice(0, 99);
    const maxPad = Math.max(...clansGroup.map((clan) => clan.total.toString().length));

    const embed = new EmbedBuilder();
    embed.setColor(this.client.embed(interaction));

    if (args.clans_only) {
      embed.setAuthor({ name: `Capital Contribution Leaderborad` });
      embed.setDescription(
        [
          '```',
          `\u200e #  ${padStart('TOTAL', maxPad)}  NAME`,
          clansGroup
            .map(
              (clan, i) => `${padStart(i + 1, 2)}  ${padStart(clan.total, maxPad)}  ${clan.name}`
            )
            .join('\n'),
          '```'
        ].join('\n')
      );
    } else {
      embed
        .setAuthor({ name: `Capital Contribution Leaderborad` })
        .setDescription(
          [
            `**${this.i18n('command.capital.contribution.title', { lng: interaction.locale })} (${season})**`,
            '```',
            '\u200e #  TOTAL  NAME',
            membersGroup
              .map(
                (mem, i) => `\u200e${padStart(i + 1, 2)}  ${this.padding(mem.total)}  ${mem.name}`
              )
              .join('\n'),
            '```'
          ].join('\n')
        );
    }

    if (week) {
      embed.setFooter({
        text: `Week ${Util.raidWeekDateFormat(startDate, moment(startDate).add(7, 'd').toDate())}`
      });
    } else {
      embed.setFooter({ text: `Season ${season}` });
    }

    const payload = {
      cmd: this.id,
      season: args.season,
      week: args.week,
      clans: resolvedArgs,
      clans_only: args.clans_only
    };

    const customIds = {
      refresh: this.createId(payload),
      toggle: this.createId({ ...payload, clans_only: !args.clans_only })
    };

    const row = new ActionRowBuilder<ButtonBuilder>().setComponents(
      new ButtonBuilder()
        .setEmoji(EMOJIS.REFRESH)
        .setStyle(ButtonStyle.Secondary)
        .setCustomId(customIds.refresh),
      new ButtonBuilder()
        .setLabel(args.clans_only ? 'Players Summary' : 'Clans Summary')
        .setStyle(ButtonStyle.Secondary)
        .setCustomId(customIds.toggle)
    );

    return interaction.editReply({ embeds: [embed], components: [row] });
  }

  private padding(num: number) {
    return num.toString().padStart(5, ' ');
  }
}
