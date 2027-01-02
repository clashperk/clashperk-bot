import { Collections } from '@app/constants';
import { CommandInteraction } from 'discord.js';
import { Args, Command } from '../../lib/handlers.js';
import { createPlayerLink } from '../../helper/player-links.helper.js';
import { EMOJIS } from '../../util/emojis.js';

export default class VerifyPlayerCommand extends Command {
  public constructor() {
    super('verify', {
      category: 'link',
      channel: 'guild',
      clientPermissions: ['EmbedLinks'],
      defer: true,
      ephemeral: true
    });
  }

  public args(): Args {
    return {
      player: {
        id: 'tag',
        match: 'STRING'
      }
    };
  }

  public async exec(
    interaction: CommandInteraction<'cached'>,
    { tag, token }: { tag: string; token: string }
  ) {
    const data = await this.client.resolver.resolvePlayer(interaction, tag);
    if (!data) return;

    const lastAccount = await this.client.db
      .collection(Collections.PLAYER_LINKS)
      .findOne({ userId: interaction.user.id });
    const result = await createPlayerLink({
      actorId: interaction.user.id,
      userId: interaction.user.id,
      playerTag: data.tag,
      apiToken: token
    });
    if (result === 'invalid_token') {
      return interaction.editReply({
        content: [
          this.i18n('command.verify.invalid_token', { lng: interaction.locale }),
          'https://media.clashperk.com/assets/How_to_get_API_Token.gif'
        ].join('\n')
      });
    }
    if (result === 'limit_reached') {
      return interaction.editReply(
        this.i18n('command.link.create.max_limit', {
          lng: interaction.locale,
          command: this.client.commands.VERIFY
        })
      );
    }
    if (result === 'failed') {
      return interaction.editReply(
        this.i18n('common.something_went_wrong', { lng: interaction.locale })
      );
    }

    this.client.rolesManager.updateOne(interaction.user, interaction.guildId, !lastAccount);

    return interaction.editReply(
      this.i18n('command.verify.success', {
        lng: interaction.locale,
        info: `${data.name} (${data.tag}) ${EMOJIS.VERIFIED}`
      })
    );
  }
}
