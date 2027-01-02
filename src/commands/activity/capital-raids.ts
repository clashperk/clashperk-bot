import { Collections, RAID_WEEK_OPTIONS } from '@app/constants';
import { APICapitalRaidSeason, APIClan } from 'clashofclans.js';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  CommandInteraction,
  EmbedBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
  User
} from 'discord.js';
import moment from 'moment';
import { Args, Command } from '../../lib/handlers.js';
import { cardGallery, raidCard, raidPerformanceCardURL } from '../../struct/image-helper.js';
import { EMOJIS } from '../../util/emojis.js';
import { padStart } from '../../util/helper.js';
import { Season, Util } from '../../util/toolkit.js';

export default class CapitalRaidsCommand extends Command {
  public constructor() {
    super('capital-raids', {
      category: 'activity',
      channel: 'guild',
      clientPermissions: ['EmbedLinks'],
      defer: true
    });
  }

  public args(): Args {
    return {
      clan: {
        id: 'tag',
        match: 'STRING'
      },
      week: {
        match: 'ENUM',
        enums: Util.getRaidWeekEnums()
      }
    };
  }

  public async exec(
    interaction: CommandInteraction<'cached'>,
    args: { tag?: string; week?: string; card?: boolean; user?: User }
  ) {
    // The cards button skips the handler's deferUpdate: Discord drops the V2 flag on that follow-up.
    if (!interaction.deferred && !interaction.replied) await interaction.deferReply();

    const clan = await this.client.resolver.resolveClan(interaction, args.tag ?? args.user?.id);
    if (!clan) return;

    const currentWeekId = this.raidWeek().weekId;
    const weekId = args.week ?? currentWeekId;

    // An older week needs more raid seasons than the 6 the stats use.
    const weeksBack = Util.getWeekIds(RAID_WEEK_OPTIONS).indexOf(weekId) + 1;
    const { res, body: raid } = await this.client.coc.getRaidSeasons(
      clan.tag,
      Math.max(6, weeksBack)
    );
    if (!res.ok || !raid.items.length) {
      return interaction.followUp({
        content: `Raid weekend info isn't available for ${clan.name} (${clan.tag})`
      });
    }
    const data = raid.items.find((item) => moment(item.startTime).format('YYYY-MM-DD') === weekId);

    if (args.card) {
      const season = await this.client.db
        .collection(Collections.CAPITAL_RAID_SEASONS)
        .findOne({ weekId, tag: clan.tag });

      if (!data) {
        return interaction.followUp({
          content: `Raid weekend info isn't available for ${clan.name} (${clan.tag})`
        });
      }

      const offensiveReward = this.client.coc.calcRaidMedals(data);
      const raidsCompleted = this.client.coc.calcRaidCompleted(data.attackLog);

      const hasTrophyCard = Boolean(
        season?.clanCapitalPoints &&
        season._clanCapitalPoints &&
        season._clanCapitalPoints !== season.clanCapitalPoints
      );

      const medals: Record<string, string> = {
        clanName: clan.name,
        clanBadgeUrl: clan.badgeUrls.large,
        startDate: moment(data.startTime).toDate().toUTCString(),
        endDate: moment(data.endTime).toDate().toUTCString(),
        offensiveReward: offensiveReward.toString(),
        defensiveReward: data.defensiveReward.toString(),
        totalLoot: data.capitalTotalLoot.toString(),
        totalAttacks: data.totalAttacks.toString(),
        enemyDistrictsDestroyed: data.enemyDistrictsDestroyed.toString(),
        raidsCompleted: raidsCompleted.toString()
      };

      const cards = [await raidCard('medals', 'capital-raid-weekend-card', medals)];

      if (hasTrophyCard && season) {
        const { globalRank, countryRank } = await this.rankings(clan.tag);
        const type =
          season._capitalLeague!.id > season.capitalLeague!.id
            ? 'Promoted'
            : season._capitalLeague!.id === season.capitalLeague!.id
              ? 'Stayed'
              : 'Demoted';
        const trophiesEarned = season._clanCapitalPoints! - season.clanCapitalPoints!;

        const trophies = {
          ...medals,
          type,
          remark: type === 'Stayed' ? 'Stayed in the same League' : type,
          leagueId: season._capitalLeague!.id.toString(),
          trophiesEarned: `${trophiesEarned < 0 ? '' : '+'}${trophiesEarned}`,
          trophies: season._clanCapitalPoints!.toString(),
          globalRank: globalRank ? `Global Rank: ${globalRank}` : '',
          localRank: countryRank
            ? `Local Rank: ${countryRank.clans.rank} (${countryRank.country})`
            : ''
        };
        cards.push(await raidCard('trophies', 'capital-raid-trophy-card', trophies));
      }

      const { gallery, files } = cardGallery(cards);
      return interaction.editReply({
        flags: MessageFlags.IsComponentsV2,
        components: [gallery],
        files
      });
    }

    const refreshButton = new ButtonBuilder()
      .setStyle(ButtonStyle.Secondary)
      .setEmoji(EMOJIS.REFRESH)
      .setCustomId(JSON.stringify({ cmd: this.id, tag: clan.tag, week: weekId }));

    const downloadButton = new ButtonBuilder()
      .setStyle(ButtonStyle.Success)
      .setLabel('Raid Weekend Cards')
      .setCustomId(
        JSON.stringify({ cmd: this.id, tag: clan.tag, week: weekId, card: true, defer: false })
      );

    const menu = new StringSelectMenuBuilder()
      .setPlaceholder('Select a card...')
      .setCustomId(JSON.stringify({ cmd: this.id, tag: clan.tag, week: weekId, _card: true }))
      .setOptions([
        {
          label: 'Raid Weekend Card',
          value: 'medals-card'
        },
        {
          label: 'Raid Trophy Card',
          value: 'trophies-card'
        },
        {
          label: 'Raid Performance Card',
          value: 'performance-card'
        }
      ]);

    const row = new ActionRowBuilder<ButtonBuilder>()
      .addComponents(refreshButton)
      .addComponents(downloadButton);
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
    if (interaction.isButton()) row.setComponents(refreshButton);

    const raidSeason = await this.aggregateCapitalRaids(clan, weekId);

    const members = raidSeason?.members ?? data?.members ?? [];
    if (!members.length || !data) {
      return interaction.followUp({
        content: this.i18n('command.capital.raids.no_data', {
          weekId,
          clan: clan.name,
          lng: interaction.locale
        })
      });
    }

    const previousAttacks = raid.items
      .filter((raid) => raid.state !== 'ongoing')
      .map((item) => item.totalAttacks)
      .slice(0, 10);
    const embed = this.getCapitalRaidEmbed({
      clan,
      weekId,
      members,
      locale: interaction.locale,
      raidSeason: data,
      previousAttacks
    });

    const cardURL = raidPerformanceCardURL({
      clanName: clan.name,
      clanBadgeUrl: clan.badgeUrls.large,
      trophies: clan.clanCapitalPoints || 0,
      startDate: moment(data.startTime).toDate(),
      endDate: moment(data.endTime).toDate(),
      ...this.calculateStats(data)
    });
    if (cardURL) embed.setImage(cardURL);

    await interaction.editReply({ embeds: [embed], components: [row] });
  }

  private async aggregateCapitalRaids(clan: APIClan, weekId: string) {
    const season = await this.client.db
      .collection(Collections.CAPITAL_RAID_SEASONS)
      .findOne({ weekId, tag: clan.tag });
    if (!season) return null;
    if (!season.members.length) return null;

    const members = season.members.map((m) => ({
      ...m,
      attackLimit: m.attackLimit + m.bonusAttackLimit
    }));
    clan.memberList.forEach((member) => {
      const raidMember = members.find((mem) => mem.tag === member.tag);
      if (!raidMember) {
        members.push({
          name: member.name,
          tag: member.tag,
          capitalResourcesLooted: 0,
          attacks: 0,
          attackLimit: 5,
          bonusAttackLimit: 0
        });
      }
    });

    return {
      members: members.sort((a, b) => b.capitalResourcesLooted - a.capitalResourcesLooted),
      data: season as unknown as APICapitalRaidSeason
    };
  }

  private getCapitalRaidEmbed({
    clan,
    weekId,
    members,
    locale
  }: {
    clan: APIClan;
    weekId: string;
    locale: string;
    raidSeason: APICapitalRaidSeason;
    previousAttacks: number[];
    members: {
      name: string;
      capitalResourcesLooted: number;
      attacks: number;
      attackLimit: number;
    }[];
  }) {
    const startDate = moment(weekId).toDate();
    const endDate = moment(weekId).clone().add(3, 'days').toDate();

    const weekend = Util.raidWeekDateFormat(startDate, endDate);
    const embed = new EmbedBuilder()
      .setAuthor({
        name: `${clan.name} (${clan.tag})`,
        iconURL: clan.badgeUrls.small
      })
      .setTimestamp()
      .setFooter({
        text: [`Week of ${weekend}`].join('\n')
      });

    embed.setDescription(
      [
        `**${this.i18n('command.capital.raids.title', { lng: locale })}**`,
        '```',
        '\u200e # LOOTED HITS  NAME',
        members
          .map((mem, i) => {
            const rank = (i + 1).toString().padStart(2, ' ');
            const looted = padStart(mem.capitalResourcesLooted, 6);
            const attacks = `${mem.attacks}/${mem.attackLimit}`.padStart(4, ' ');
            return `\u200e${rank} ${looted} ${attacks}  ${mem.name}`;
          })
          .join('\n'),
        '```'
      ].join('\n')
    );

    return embed;
  }

  private calculateStats(raidSeason: APICapitalRaidSeason) {
    const offensive = {
      totalLoot: 0,
      totalAttacks: 0,
      attacksPerRaid: 0,
      lootPerRaid: 0,
      lootPerAttack: 0,
      projectedLoot: 0,
      lootPerClan: [] as number[],
      attacksPerClan: [] as number[]
    };
    const defensive = {
      totalLoot: 0,
      totalAttacks: 0,
      attacksPerRaid: 0,
      lootPerRaid: 0,
      lootPerAttack: 0,
      lootPerClan: [] as number[],
      attacksPerClan: [] as number[]
    };

    for (const defense of raidSeason.defenseLog) {
      defensive.totalAttacks += defense.attackCount;
      const loot = defense.districts.reduce((acc, cur) => acc + cur.totalLooted, 0);
      defensive.totalLoot += loot;

      if (defense.districtsDestroyed === defense.districtCount) {
        defensive.lootPerClan.push(loot);
        defensive.attacksPerClan.push(defense.attackCount);
      }
    }

    defensive.attacksPerRaid = Number(
      (
        defensive.attacksPerClan.reduce((acc, cur) => acc + cur, 0) /
        defensive.attacksPerClan.length
      ).toFixed(2)
    );

    defensive.lootPerRaid = Number(
      (
        defensive.lootPerClan.reduce((acc, cur) => acc + cur, 0) / defensive.lootPerClan.length
      ).toFixed(2)
    );
    defensive.lootPerAttack = Number((defensive.totalLoot / defensive.totalAttacks).toFixed(2));

    for (const attack of raidSeason.attackLog) {
      offensive.totalAttacks += attack.attackCount;
      const loot = attack.districts.reduce((acc, cur) => acc + cur.totalLooted, 0);
      offensive.totalLoot += loot;

      if (attack.districtsDestroyed === attack.districtCount) {
        offensive.lootPerClan.push(loot);
        offensive.attacksPerClan.push(attack.attackCount);
      }
    }

    offensive.attacksPerRaid = Number(
      (
        offensive.attacksPerClan.reduce((acc, cur) => acc + cur, 0) /
        offensive.attacksPerClan.length
      ).toFixed(2)
    );

    offensive.lootPerRaid = Number(
      (
        offensive.lootPerClan.reduce((acc, cur) => acc + cur, 0) / offensive.lootPerClan.length
      ).toFixed(2)
    );
    offensive.lootPerAttack = Number((offensive.totalLoot / offensive.totalAttacks).toFixed(2));
    offensive.projectedLoot = Number((offensive.lootPerAttack * 300).toFixed(2));

    return {
      offensive: { ...this.cardStats(offensive), projectedLoot: offensive.projectedLoot || '--' },
      defensive: this.cardStats(defensive)
    };
  }

  /** The card shows a dash for an average with nothing to average (NaN) or zero. */
  private cardStats(stats: {
    totalLoot: number;
    totalAttacks: number;
    attacksPerRaid: number;
    lootPerRaid: number;
    lootPerAttack: number;
  }) {
    return {
      totalLoot: stats.totalLoot,
      totalAttacks: stats.totalAttacks,
      attacksPerRaid: stats.attacksPerRaid || '--',
      lootPerRaid: stats.lootPerRaid || '--',
      lootPerAttack: stats.lootPerAttack || '--'
    };
  }

  private async rankings(tag: string) {
    const ranks = await this.client.db
      .collection(Collections.CAPITAL_RANKS)
      .aggregate<{ country: string; countryCode: string; clans: { rank: number } }>([
        {
          $match: {
            season: Season.leagueId
          }
        },
        {
          $unwind: {
            path: '$clans'
          }
        },
        {
          $match: {
            'clans.tag': tag
          }
        }
      ])
      .toArray();

    return {
      globalRank: ranks.find(({ countryCode }) => countryCode === 'global')?.clans.rank ?? null,
      countryRank: ranks.find(({ countryCode }) => countryCode !== 'global') ?? null
    };
  }

  private raidWeek() {
    const today = new Date();
    const weekDay = today.getUTCDay();
    const hours = today.getUTCHours();
    const isRaidWeek =
      (weekDay === 5 && hours >= 7) || [0, 6].includes(weekDay) || (weekDay === 1 && hours < 7);
    today.setUTCDate(today.getUTCDate() - today.getUTCDay());
    if (weekDay < 5 || (weekDay <= 5 && hours < 7)) today.setDate(today.getUTCDate() - 7);
    today.setUTCDate(today.getUTCDate() + 5);
    today.setUTCMinutes(0, 0, 0);
    return { weekDate: today, weekId: today.toISOString().slice(0, 10), isRaidWeek };
  }
}
