import { CommandInteraction } from 'discord.js';
import { Command } from '../../lib/handlers.js';

export default class TicketPostCommand extends Command {
  public constructor() {
    super('ticket-post', {
      category: 'tickets',
      channel: 'guild',
      userPermissions: ['ManageGuild'],
      clientPermissions: [
        'ViewChannel',
        'SendMessages',
        'AttachFiles',
        'EmbedLinks',
        'ReadMessageHistory',
        'ManageMessages',
        'ManageChannels',
        'ManageRoles',
        'CreatePrivateThreads',
        'SendMessagesInThreads',
        'MentionEveryone',
        'UseExternalEmojis'
      ],
      defer: true,
      ephemeral: true
    });
  }

  public async exec(interaction: CommandInteraction<'cached'>, args: { panel_name: string }) {
    const { panel_name } = args;
    if (!panel_name) {
      return interaction.editReply({ content: 'Please provide a panel name.' });
    }

    const panel = await this.client.tickets.getPanel(interaction.guildId, panel_name);

    if (!panel) {
      return interaction.editReply({
        content: `Panel **${panel_name}** does not exist. Create it first with \`/ticket setup\`.`
      });
    }

    await interaction.channel!.send(this.client.tickets.panelMessage(panel));
    await interaction.editReply({ content: `Panel **${panel_name}** posted successfully!` });
  }
}
