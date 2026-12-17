import { Collections } from '@app/constants';
import { ButtonInteraction, CommandInteraction, EmbedBuilder, User } from 'discord.js';
import moment from 'moment';
import { cluster } from 'radash';
import { Command } from '../../lib/handlers.js';
import { CreateGoogleSheet, createGoogleSheet } from '../../struct/google.js';
import { getExportComponents } from '../../util/helper.js';
import { handlePagination } from '../../util/pagination.js';
import { Util } from '../../util/toolkit.js';
import {
  getClansSeasonDonations,
  getPlayersSeasonDonations,
  SeasonDonations
} from '../../helper/donations.helper.js';

const SEASONS = 12;

export default class DonationsHistoryCommand extends Command {
  public constructor() {
    super('donations-history', {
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
    const tags = await this.client.resolver.resolveArgs(args.clans);
    const clans = tags.length
      ? await this.client.storage.search(interaction.guildId, tags)
      : await this.client.storage.find(interaction.guildId);

    const includedClans = tags.length ? clans : [];

    if (args.user) {
      const playerTags = await this.client.resolver.getLinkedPlayerTags(args.user.id);
      return this.replyWithHistory(interaction, playerTags, includedClans);
    }

    if (args.player) {
      const player = await this.client.resolver.resolvePlayer(interaction, args.player);
      if (!player) return null;
      return this.replyWithHistory(interaction, [player.tag], includedClans);
    }

    if (!clans.length && tags.length)
      return interaction.editReply(
        this.i18n('common.no_clans_found', {
          lng: interaction.locale,
          command: this.client.commands.SETUP_CLAN
        })
      );
    if (!clans.length) {
      return interaction.editReply(
        this.i18n('common.no_clans_linked', {
          lng: interaction.locale,
          command: this.client.commands.SETUP_CLAN
        })
      );
    }

    const _clans = await this.client.redis.getClans(clans.map((clan) => clan.tag));
    const playerTags = _clans.flatMap((clan) => clan.memberList.map((member) => member.tag));
    const donations = await getClansSeasonDonations(
      clans.map((clan) => clan.tag),
      SEASONS
    );
    return this.replyWithHistory(interaction, playerTags, clans, donations);
  }

  /** `donations` defaults to the players' own season totals, in `clans` only when given. */
  private async replyWithHistory(
    interaction: CommandInteraction<'cached'>,
    playerTags: string[],
    clans: { name: string; tag: string }[],
    donations?: SeasonDonations
  ) {
    const totals =
      donations ??
      (await getPlayersSeasonDonations(
        playerTags,
        clans.map((clan) => clan.tag),
        SEASONS
      ));
    const { embeds, result } = await this.getHistory(interaction, playerTags, totals, clans);
    if (!result.length) {
      return interaction.editReply(this.i18n('common.no_data', { lng: interaction.locale }));
    }
    return handlePagination(interaction, embeds, (action) => this.export(action, result, totals));
  }

  private async getHistory(
    interaction: CommandInteraction<'cached'>,
    playerTags: string[],
    totals: SeasonDonations,
    clans: { name: string; tag: string }[]
  ) {
    const result = await this.client.db
      .collection(Collections.PLAYER_SEASONS)
      .aggregate<AggregatedResult>([
        { $match: { tag: { $in: playerTags } } },
        {
          $match: {
            createdAt: {
              $gte: moment().startOf('month').subtract(7, 'month').toDate()
            }
          }
        },
        { $sort: { _id: -1 } },
        {
          $set: {
            _troops: {
              $subtract: ['$troopsDonations.current', '$troopsDonations.initial']
            },
            _spells: {
              $subtract: ['$spellsDonations.current', '$spellsDonations.initial']
            },
            _sieges: {
              $multiply: [
                {
                  $subtract: ['$siegeMachinesDonations.current', '$siegeMachinesDonations.initial']
                },
                30
              ]
            }
          }
        },
        {
          $set: {
            donations: { $sum: ['$_troops', '$_spells', '$_sieges'] }
          }
        },
        {
          $group: {
            _id: '$tag',
            name: { $first: '$name' },
            tag: { $first: '$tag' },
            donations: {
              $sum: '$donations'
            },
            seasons: {
              $push: {
                season: '$season',
                donations: '$donations'
              }
            }
          }
        },
        {
          $sort: {
            donations: -1
          }
        }
      ])
      .toArray();

    const embeds: EmbedBuilder[] = [];
    for (const chunk of cluster(result, 15)) {
      const embed = new EmbedBuilder();
      embed.setColor(this.client.embed(interaction));
      embed.setTitle('Donation History (last 6 months)');
      if (clans.length)
        embed.setFooter({ text: clans.map((clan) => `${clan.name} (${clan.tag})`).join(', ') });

      chunk.forEach(({ name, tag, seasons }) => {
        embed.addFields({
          name: `${name} (${tag})`,
          value: [
            '```',
            `\u200e${'DON'.padStart(7, ' ')} ${'REC'.padStart(7, ' ')}    SEASON`,
            seasons
              .map((season) => {
                const recorded = totals.get(tag)?.get(season.season);
                const don = Util.formatNumber(recorded?.donations ?? 0).padStart(7, ' ');
                const rec = Util.formatNumber(recorded?.donationsReceived ?? 0).padStart(7, ' ');
                return `${don} ${rec}  ${Util.leagueSeasonShortLabel(season.season)}`;
              })
              .join('\n'),
            '```'
          ].join('\n')
        });
      });
      embeds.push(embed);
    }

    return { embeds, result };
  }

  private async export(
    interaction: ButtonInteraction<'cached'>,
    result: AggregatedResult[],
    totals: SeasonDonations
  ) {
    const seasonIds = Util.getLeagueSeasonIds(SEASONS);
    const sheet = (title: string, key: 'donations' | 'donationsReceived'): CreateGoogleSheet => ({
      title,
      columns: [
        { name: 'NAME', align: 'LEFT', width: 160 },
        { name: 'TAG', align: 'LEFT', width: 160 },
        ...seasonIds.map((s) => ({ name: Util.leagueSeasonLabel(s), align: 'RIGHT', width: 100 }))
      ],
      rows: result.map((r) => [
        r.name,
        r.tag,
        ...seasonIds.map((id) => totals.get(r.tag)?.get(id)?.[key] ?? 0)
      ])
    });
    const sheets = [sheet('Donated', 'donations'), sheet('Received', 'donationsReceived')];

    const spreadsheet = await createGoogleSheet(
      `${interaction.guild.name} [Donations History]`,
      sheets
    );
    return interaction.editReply({
      content: [`**Donations History**`].join('\n'),
      components: getExportComponents(spreadsheet)
    });
  }
}

interface ISeason {
  season: string;
  /** Donated by type, from the achievements */
  donations: number;
}

interface AggregatedResult {
  name: string;
  tag: string;
  seasons: ISeason[];
}
