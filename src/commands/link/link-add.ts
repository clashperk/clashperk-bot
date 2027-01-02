import { Collections } from '@app/constants';
import { APIPlayer } from 'clashofclans.js';
import {
  ActionRowBuilder,
  ButtonInteraction,
  GuildMember,
  MessageFlags,
  ModalBuilder,
  ModalSubmitInteraction,
  TextInputBuilder,
  TextInputStyle
} from 'discord.js';
import { createPlayerLink } from '../../helper/player-links.helper.js';
import { Command } from '../../lib/handlers.js';
import { EMOJIS } from '../../util/emojis.js';
import { createModalCollector } from '../../util/collectors.js';

export default class LinkAddCommand extends Command {
  public constructor() {
    super('link-add', {
      category: 'none',
      channel: 'guild',
      defer: false
    });
  }

  public async exec(
    interaction: ButtonInteraction<'cached'>,
    { token_field }: { token_field: string }
  ) {
    if (interaction.isButton()) return this.modal(interaction, token_field);
  }

  private async playerLink(
    interaction: ModalSubmitInteraction<'cached'>,
    { player, member }: { player: APIPlayer; member: GuildMember; token?: string }
  ) {
    const [link, accounts] = await this.getPlayer(player.tag, member.id);

    if (link && link.userId === member.id) {
      return interaction.editReply(
        this.i18n('command.link.create.link_exists', {
          lng: interaction.locale,
          player: `**${player.name} (${player.tag})**`
        })
      );
    }

    if (link && link.userId !== member.id) {
      return interaction.editReply(
        this.i18n('command.link.create.already_linked', {
          lng: interaction.locale,
          player: `**${player.name} (${player.tag})**`,
          command: this.client.commands.VERIFY
        })
      );
    }

    await this.client.db.collection(Collections.USERS).updateOne(
      { userId: member.id },
      {
        $set: {
          username: member.user.username,
          displayName: member.user.displayName,
          discriminator: member.user.discriminator
        }
      }
    );

    const result = await createPlayerLink({
      actorId: interaction.user.id,
      userId: member.id,
      playerTag: player.tag
    });
    if (result === 'limit_reached') {
      return interaction.editReply(
        this.i18n('command.link.create.max_limit', {
          lng: interaction.locale,
          command: this.client.commands.VERIFY
        })
      );
    }
    if (result !== 'ok') {
      return interaction.editReply(
        this.i18n('common.something_went_wrong', { lng: interaction.locale })
      );
    }

    this.client.rolesManager.updateOne(member.user, interaction.guildId, accounts.length === 0);

    return interaction.editReply(
      this.i18n('command.link.create.success', {
        lng: interaction.locale,
        user: `**${member.user.displayName}**`,
        target: `**${player.name} (${player.tag})**`
      })
    );
  }

  private async modal(interaction: ButtonInteraction<'cached'>, token_field: string) {
    const customIds = {
      modal: this.client.uuid(),
      token: this.client.uuid(),
      tag: this.client.uuid()
    };

    const modal = new ModalBuilder().setCustomId(customIds.modal).setTitle('Link a Player Account');
    const tagInput = new TextInputBuilder()
      .setCustomId(customIds.tag)
      .setLabel('Player Tag')
      .setPlaceholder('Enter the Player Tag.')
      .setStyle(TextInputStyle.Short)
      .setMaxLength(15)
      .setRequired(true);

    const tokenInput = new TextInputBuilder()
      .setCustomId(customIds.token)
      .setLabel('Player API Token')
      .setPlaceholder('The token can be found in the game settings.')
      .setStyle(TextInputStyle.Short)
      .setMaxLength(15)
      .setRequired(token_field === 'required');

    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(tagInput));
    if (token_field !== 'hidden') {
      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(tokenInput));
    }

    await interaction.showModal(modal);

    createModalCollector({
      customId: customIds.modal,
      interaction,
      onSubmit: async (modalSubmit) => {
        const tag = modalSubmit.fields.getTextInputValue(customIds.tag);
        const token =
          token_field === 'hidden' ? null : modalSubmit.fields.getTextInputValue(customIds.token);
        await modalSubmit.deferReply({ flags: MessageFlags.Ephemeral });

        const { body: data, res } = await this.client.coc.getPlayer(tag);
        if (!res.ok) {
          return modalSubmit.editReply({ content: 'Invalid player tag was provided.' });
        }

        if (token) {
          return this.verify(modalSubmit, data, token);
        }

        return this.playerLink(modalSubmit, { player: data, member: interaction.member });
      }
    });
  }

  private async verify(
    interaction: ModalSubmitInteraction<'cached'>,
    data: APIPlayer,
    token: string
  ) {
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
      return interaction.editReply(
        this.i18n('command.verify.invalid_token', { lng: interaction.locale })
      );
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

  private async getPlayer(tag: string, userId: string) {
    const collection = this.client.db.collection(Collections.PLAYER_LINKS);
    return Promise.all([collection.findOne({ tag }), collection.find({ userId }).toArray()]);
  }
}
