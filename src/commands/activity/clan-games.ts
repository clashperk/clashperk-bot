import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  CommandInteraction,
  MessageType,
  User
} from 'discord.js';
import {
  clanGamesEmbedMaker,
  getClanGamesLivePoints,
  getClansClanGamesPoints
} from '../../helper/clan-games.helper.js';
import { Args, Command } from '../../lib/handlers.js';
import { EMOJIS } from '../../util/emojis.js';
import { clanGamesSortingAlgorithm } from '../../util/helper.js';

export default class ClanGamesCommand extends Command {
  public constructor() {
    super('clan-games', {
      category: 'activity',
      channel: 'guild',
      clientPermissions: ['EmbedLinks', 'UseExternalEmojis'],
      defer: true
    });
  }

  public args(): Args {
    return {
      clan: {
        id: 'tag',
        match: 'STRING'
      }
    };
  }

  public async exec(
    interaction: CommandInteraction<'cached'> | ButtonInteraction<'cached'>,
    args: { tag?: string; max: boolean; filter: boolean; season?: string; user?: User }
  ) {
    const clan = await this.client.resolver.resolveClan(interaction, args.tag ?? args.user?.id);
    if (!clan) return;
    const seasonId = this.getSeasonId(args.season);

    if (
      interaction.isButton() &&
      interaction.message.type === MessageType.Default &&
      this.latestSeason !== args.season
    ) {
      return interaction.editReply({ components: [] });
    }

    const isLinked = await this.client.storage.getClan({
      guildId: interaction.guild.id,
      clanTag: clan.tag
    });
    if (!isLinked && interaction.guild.id !== '509784317598105619') {
      return interaction.editReply(
        this.i18n('common.no_clans_found', {
          lng: interaction.locale,
          command: this.client.commands.SETUP_CLAN
        })
      );
    }

    const fetched = await this.client.coc._getPlayers(clan.memberList);
    const memberList = fetched.map((player) => {
      const value = player.achievements.find((a) => a.name === 'Games Champion')?.value ?? 0;
      return { tag: player.tag, name: player.name, points: value };
    });

    const members = await this.getMembers(clan.tag, memberList, seasonId);

    const embed = clanGamesEmbedMaker(clan, {
      members,
      filters: { maxPoints: args.max, minPoints: args.filter },
      seasonId
    });
    if (interaction.isButton() && interaction.message.type === MessageType.ChatInputCommand) {
      embed.setFooter({
        text: embed.data.footer!.text,
        iconURL: interaction.user.displayAvatarURL()
      });
    }
    if (this.latestSeason !== seasonId) embed.setTimestamp(null);

    const row = new ActionRowBuilder<ButtonBuilder>()
      .addComponents(
        new ButtonBuilder()
          .setCustomId(
            JSON.stringify({ cmd: this.id, max: false, tag: clan.tag, season: seasonId })
          )
          .setEmoji(EMOJIS.REFRESH)
          .setStyle(ButtonStyle.Secondary)
      )
      .addComponents(
        new ButtonBuilder()
          .setCustomId(
            JSON.stringify({
              cmd: this.id,
              max: !args.max,
              filter: false,
              tag: clan.tag,
              season: seasonId
            })
          )
          .setLabel(args.max ? 'Permissible Points' : 'Maximum Points')
          .setStyle(ButtonStyle.Primary)
      );
    return interaction.editReply({ embeds: [embed], components: [row], content: null });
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

  /** Stored points, with live points for current members in the latest games. */
  private async getMembers(clanTag: string, clanMembers: Member[], seasonId: string) {
    const [stored, live] = await Promise.all([
      getClansClanGamesPoints([clanTag], seasonId),
      seasonId === this.latestSeason ? getClanGamesLivePoints(clanTag, seasonId, clanMembers) : []
    ]);
    const members = live.map(({ tag, name, points, maxedAt }) => ({
      tag,
      name,
      points,
      endedAt: maxedAt
    }));
    const left = stored
      .filter((row) => !members.some((m) => m.tag === row.tag))
      .map(({ tag, name, points, maxedAt }) => ({ tag, name, points, endedAt: maxedAt }));

    return [...members, ...left]
      .sort((a, b) => b.points - a.points)
      .sort((a, b) =>
        clanGamesSortingAlgorithm(
          a.endedAt ? a.endedAt.getTime() : 0,
          b.endedAt ? b.endedAt.getTime() : 0
        )
      );
  }
}

interface Member {
  tag: string;
  name: string;
  points: number;
  endedAt?: Date | null;
}
