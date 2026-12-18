import { Collections } from '@app/constants';
import { achievements, PlayerSeasonsEntity, SheetType } from '@app/entities';
import { APIClan, APIClanMember } from 'clashofclans.js';
import { CommandInteraction } from 'discord.js';
import { Command } from '../../lib/handlers.js';
import { CreateGoogleSheet } from '../../struct/google.js';
import { getExportComponents } from '../../util/helper.js';
import { Season, Util } from '../../util/toolkit.js';
import { getPlayersClanGamesPoints, totalClanGamesPoints } from '../../helper/clan-games.helper.js';
import { getClanDonations } from '../../helper/donations.helper.js';

export default class ExportSeason extends Command {
  public constructor() {
    super('export-season', {
      category: 'export',
      channel: 'guild',
      clientPermissions: ['AttachFiles', 'EmbedLinks'],
      defer: true
    });
  }

  public async exec(
    interaction: CommandInteraction<'cached'>,
    args: { season?: string; clans?: string; include_past_members?: boolean }
  ) {
    const { clans } = await this.client.storage.handleSearch(interaction, { args: args.clans });
    if (!clans) return;

    const season = args.season ?? Season.leagueId;
    const _clans = await this.client.coc._getClans(clans);

    const _membersMap = new Map<string, string>();
    const _members: (APIClanMember & { clanTag: string })[] = [];

    for (const clan of _clans) {
      for (const member of clan.memberList) {
        _membersMap.set(member.tag, clan.tag);
      }
      _members.push(...clan.memberList.map((mem) => ({ ...mem, clanTag: clan.tag })));
    }

    const { startTime, endTime } = Season.getLeagueSeasonById(season);
    const [members, donations] = await Promise.all([
      Promise.all(
        _clans.map((clan) => this.aggregationQuery(clan, season, !!args.include_past_members))
      ).then((clans) => clans.flat()),
      Promise.all(_clans.map((clan) => getClanDonations(clan.tag, startTime, endTime)))
    ]);
    const donationsIn = (clanTag: string, tag: string) =>
      donations[_clans.findIndex((clan) => clan.tag === clanTag)]?.get(tag);

    const clanGames = totalClanGamesPoints(
      await getPlayersClanGamesPoints(
        members.map((member) => member.tag),
        Util.clanGamesMonthOf(season)
      )
    );
    for (const member of members) {
      const points = clanGames.find((total) => total.tag === member.tag)?.points ?? 0;
      member.clanGamesPoints = { initial: 0, current: points };
    }

    const linksMap = await this.client.resolver.getLinkedUsersMap(_members);
    const guildMembers = await this.client.util.getGuildMembers(interaction);

    for (const member of members) {
      const link = linksMap[member.tag];
      if (!link) continue;

      const guildMember = guildMembers.get(link.userId);
      member.userId = guildMember?.id ?? link.userId;
      member.username = guildMember?.user.username ?? link.username;
      member.displayName = guildMember?.user.displayName ?? link.displayName;
    }

    const __achievements = (
      [
        'War League Legend',
        'Gold Grab',
        'Elixir Escapade',
        'Heroic Heist',
        'Games Champion',
        'Aggressive Capitalism',
        'Most Valuable Clanmate'
      ] as const
    ).map((a) => achievements[a]);

    if (!members.length) {
      return interaction.editReply(this.i18n('common.no_data', { lng: interaction.locale }));
    }

    const sheets: CreateGoogleSheet[] = [
      {
        columns: [
          { name: 'Name', width: 160, align: 'LEFT' },
          { name: 'Tag', width: 120, align: 'LEFT' },
          { name: 'Discord', width: 160, align: 'LEFT' },
          { name: 'Username', width: 160, align: 'LEFT' },
          { name: 'ID', width: 160, align: 'LEFT' },
          { name: 'Current Clan', width: 160, align: 'LEFT' },
          { name: 'Town Hall', width: 100, align: 'RIGHT' },
          { name: 'Total Donated', width: 100, align: 'RIGHT' },
          { name: 'Total Received', width: 100, align: 'RIGHT' },
          { name: 'Total Attacks', width: 100, align: 'RIGHT' },
          { name: 'Versus Attacks', width: 100, align: 'RIGHT' },
          { name: 'Trophies Gained', width: 100, align: 'RIGHT' },
          { name: 'Season-End Trophies', width: 100, align: 'RIGHT' },
          { name: 'Versus-Trophies Gained', width: 100, align: 'RIGHT' },
          {
            name: 'War-Stars Gained',
            width: 100,
            align: 'RIGHT',
            note: "It's calculated from the player's War Hero achievement."
          },
          { name: 'CWL-Stars Gained', width: 100, align: 'RIGHT' },
          { name: 'Gold Looted', width: 100, align: 'RIGHT' },
          { name: 'Elixir Looted', width: 100, align: 'RIGHT' },
          { name: 'Dark Elixir Looted', width: 100, align: 'RIGHT' },
          { name: 'Clan Games', width: 100, align: 'RIGHT' },
          { name: 'Capital Gold Looted', width: 100, align: 'RIGHT' },
          { name: 'Capital Gold Contributed', width: 100, align: 'RIGHT' },
          { name: 'Activity Score', width: 100, align: 'RIGHT' }
        ],
        rows: members.map((m) => [
          m.name,
          m.tag,
          m.displayName,
          m.username,
          m.userId,
          _membersMap.get(m.tag) === m.clanTag ? m.clanName : '',
          m.townHallLevel,
          donationsIn(m.clanTag, m.tag)?.donations ?? 0,
          donationsIn(m.clanTag, m.tag)?.donationsReceived ?? 0,
          m.attackWins,
          m.versusBattleWins.current - m.versusBattleWins.initial,
          m.trophies.current - m.trophies.initial,
          m.trophies.current,
          m.versusTrophies.current - m.versusTrophies.initial,
          m.clanWarStars.current - m.clanWarStars.initial,

          ...__achievements.map((ac) => (m[ac]?.current ?? 0) - (m[ac]?.initial ?? 0)),
          m.score ?? 0
        ]),
        title: Util.leagueSeasonLabel(season)
      }
    ];

    const spreadsheet = await this.client.util.createOrUpdateSheet({
      clans,
      guild: interaction.guild,
      label: `Season Stats (${Util.leagueSeasonLabel(season)})`,
      sheets,
      sheetType: SheetType.SEASON
    });

    return interaction.editReply({
      content: `**Season Export (${Util.leagueSeasonLabel(season)})**`,
      components: getExportComponents(spreadsheet)
    });
  }

  private async aggregationQuery(clan: APIClan, seasonId: string, includePastMembers: boolean) {
    const cursor = this.client.db
      .collection(Collections.PLAYER_SEASONS)
      .aggregate<PlayerSeasonModelAggregated>([
        {
          $match: {
            season: seasonId,
            __clans: clan.tag,
            ...(!includePastMembers && { tag: { $in: clan.memberList.map((mem) => mem.tag) } })
          }
        },
        {
          $lookup: {
            from: Collections.PLAYERS,
            localField: 'tag',
            foreignField: 'tag',
            as: 'lastSeen',
            pipeline: [{ $project: { seasons: 1 } }]
          }
        },
        {
          $unwind: {
            path: '$lastSeen',
            preserveNullAndEmptyArrays: true
          }
        },
        {
          $set: {
            score: `$lastSeen.seasons.${Util.activityMonthOf(seasonId)}`,
            clanTag: clan.tag,
            clanName: clan.name
          }
        },
        {
          $sort: {
            score: -1
          }
        },
        {
          $limit: 150
        },
        {
          $unset: ['lastSeen', 'clans']
        }
      ]);

    return cursor.toArray();
  }
}

type PlayerSeasonModelAggregated = PlayerSeasonsEntity & {
  score?: number;
  clanTag: string;
  clanName: string;
  displayName?: string;
  username?: string;
  userId?: string;
};
