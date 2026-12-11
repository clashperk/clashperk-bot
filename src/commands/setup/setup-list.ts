import { Collections } from '@app/constants';
import { ClanLogType, ClanStoresEntity } from '@app/entities';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  CommandInteraction,
  EmbedBuilder,
  embedLength,
  MessageFlags
} from 'discord.js';
import { WithId } from 'mongodb';
import { title as toTitle } from 'radash';
import { Command } from '../../lib/handlers.js';
import { logActionsMap, logGroups } from './setup-clan-logs.js';
import { dashboardButton } from '../../util/helper.js';

function title(str: string) {
  return toTitle(str).replace(/cwl/i, 'CWL');
}

export default class SetupListCommand extends Command {
  public constructor() {
    super('setup-list', {
      category: 'setup',
      channel: 'guild',
      clientPermissions: ['EmbedLinks'],
      defer: true,
      ephemeral: true
    });
  }

  public async exec(
    interaction: CommandInteraction<'cached'>,
    args: { clans?: string; list?: boolean; logs?: boolean }
  ) {
    const { clans, resolvedArgs } = await this.client.storage.handleSearch(interaction, {
      args: args.clans
    });
    if (!clans) return;

    const customIds = {
      clans: this.createId({ cmd: this.id, list: true, clans: resolvedArgs }),
      logs: this.createId({ cmd: this.id, logs: true })
    };

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(customIds.clans)
        .setStyle(ButtonStyle.Primary)
        .setLabel('Linked Clans'),
      new ButtonBuilder()
        .setCustomId(customIds.logs)
        .setStyle(ButtonStyle.Primary)
        .setLabel('Enabled Logs'),
      dashboardButton('/clans', 'setup')
    );

    if ((args.clans && clans.length) || args.logs) {
      const embeds = await this.getFeatures(interaction, clans);
      if (!embeds.length) return interaction.editReply('No clans are linked.');

      const [firstChunk, ...chunksGroup] = embedMessages(embeds);
      await interaction.editReply({ embeds: firstChunk });

      for (const chunks of chunksGroup) {
        await interaction.followUp({ embeds: chunks, flags: MessageFlags.Ephemeral });
      }
      return;
    }

    if (args.list) {
      const embeds = await this.getClanList(interaction);
      if (!embeds.length) return interaction.editReply('No clans are linked.');

      return interaction.editReply({ embeds });
    }

    const _clans = await this.client.storage.find(interaction.guildId);
    return interaction.editReply({
      components: [row],
      content: [
        `${_clans.length} clans are linked. Click the buttons below to see **Enabled Features** and **Linked Clans**`,
        '',
        `Visit <https://docs.clashperk.com/overview/getting-set-up> for a detailed guide on how to setup the bot.`
      ].join('\n')
    });
  }

  private async getClanList(interaction: CommandInteraction) {
    const clans = await this.client.storage.find(interaction.guild!.id);
    const clanList = await this.client.coc._getClans(clans);
    if (!clans.length) return [];

    const nameLen = Math.max(...clanList.map((clan) => clan.name.length)) + 1;
    const tagLen = Math.max(...clanList.map((clan) => clan.tag.length)) + 1;
    const embed = new EmbedBuilder()
      .setColor(this.client.embed(interaction))
      .setAuthor({ name: 'Linked Clans', iconURL: interaction.guild!.iconURL()! })
      .setDescription(
        clanList
          .map(
            (clan) =>
              `\`\u200e${clan.name.padEnd(nameLen, ' ')} ${clan.tag.padStart(tagLen, ' ')}  ${clan.members
                .toString()
                .padStart(2, ' ')}/50 \u200f\``
          )
          .join('\n')
      );

    return [embed];
  }

  // One field per log group, listing only enabled logs, so new log types never reach Discord's 25-field cap.
  private async getFeatures(
    interaction: CommandInteraction<'cached'>,
    clans: WithId<ClanStoresEntity>[]
  ) {
    const logTypes = Object.keys(logActionsMap) as ClanLogType[];
    const logs = await this.client.db
      .collection(Collections.CLAN_LOGS)
      .find({ guildId: interaction.guild.id, logType: { $in: logTypes } })
      .toArray();

    return clans.map((clan) => {
      const enabled = new Map(
        logs.filter((log) => log.clanTag === clan.tag).map((log) => [log.logType, log.channelId])
      );
      const channels = clan.channels?.filter(Boolean).map((id) => `<#${id}>`) ?? [];

      const embed = new EmbedBuilder().setAuthor({ name: `\u200e${clan.name} (${clan.tag})` });
      if (clan.color) embed.setColor(clan.color);
      if (channels.length) embed.setDescription(channels.join(', '));

      for (const group of logGroups) {
        const lines = (Object.keys(group.logs) as ClanLogType[])
          .filter((logType) => enabled.has(logType))
          .map((logType) => {
            const label = logActionsMap[logType].label || title(logType);
            return `${label}: <#${enabled.get(logType)}>`;
          });
        if (lines.length) embed.addFields({ name: group.name, value: lines.join('\n') });
      }

      embed.setFooter({ text: `${enabled.size} of ${logTypes.length} logs enabled` });
      return embed;
    });
  }
}

// Discord allows 10 embeds and 6,000 characters across all embeds in one message.
function embedMessages(embeds: EmbedBuilder[]) {
  const messages: EmbedBuilder[][] = [];
  let size = 0;
  for (const embed of embeds) {
    const length = embedLength(embed.data);
    const last = messages.at(-1);
    if (!last || last.length === 10 || size + length > 6000) {
      messages.push([embed]);
      size = length;
    } else {
      last.push(embed);
      size += length;
    }
  }
  return messages;
}
