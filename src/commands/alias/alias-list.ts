import { CommandInteraction, MessageFlags } from 'discord.js';
import { Command } from '../../lib/handlers.js';
import { Util } from '../../util/toolkit.js';
import { dashboardRow } from '../../util/helper.js';

export default class AliasListCommand extends Command {
  public constructor() {
    super('alias-list', {
      category: 'setup',
      channel: 'guild',
      defer: true,
      ephemeral: true
    });
  }

  public async exec(interaction: CommandInteraction<'cached'>) {
    const clans = (await this.client.storage.find(interaction.guildId)).filter(
      (clan) => clan.alias || clan.nickname
    );

    const chunks = Util.splitMessage(
      [
        `**${this.i18n('command.alias.list.title', { lng: interaction.locale })}**`,
        '',
        clans
          .map((clan) =>
            [
              `- ${clan.name} (${clan.tag as string})`,
              ` - Alias: ${clan.alias || 'None'}${clan.nickname ? `\n - Nick: ${clan.nickname || 'None'}` : ''}`
            ].join('\n')
          )
          .join('\n\n')
      ].join('\n')
    );

    for (const [index, content] of chunks.entries()) {
      const components = index === chunks.length - 1 ? [dashboardRow('/clans', 'aliases')] : [];
      await interaction.followUp({ content, components, flags: MessageFlags.Ephemeral });
    }
  }
}
