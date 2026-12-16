import { Collections, Settings } from '@app/constants';
import { FlagsEntity } from '@app/entities';
import {
  AutocompleteInteraction,
  CommandInteraction,
  EmbedBuilder,
  escapeMarkdown,
  time
} from 'discord.js';
import moment from 'moment';
import { findFlagByRef, flagPoints } from '../../helper/flags.helper.js';
import { Command } from '../../lib/handlers.js';
import { dashboardRow, hexToNanoId } from '../../util/helper.js';

export default class FlagEditCommand extends Command {
  public constructor() {
    super('flag-edit', {
      category: 'flag',
      channel: 'guild',
      userPermissions: ['ManageGuild'],
      defer: true,
      roleKey: Settings.FLAGS_MANAGER_ROLE
    });
  }

  public autocomplete(
    interaction: AutocompleteInteraction<'cached'>,
    args: { player?: string; flag_ref?: string; flag_type?: 'ban' | 'strike' }
  ) {
    if (interaction.options.getFocused(true).name === 'flag_ref') {
      return this.client.autocomplete.flagRefAutocomplete(interaction, args);
    }
    return this.client.autocomplete.flagSearchAutoComplete(interaction, args);
  }

  /** Same rules as the API's flag edit: active flags only, an auto strike keeps its source. */
  public async exec(
    interaction: CommandInteraction<'cached'>,
    args: {
      flag_type: 'ban' | 'strike';
      player: string;
      flag_ref: string;
      reason?: string;
      flag_impact?: number;
      flag_expiry_days?: number;
    }
  ) {
    const update: Partial<FlagsEntity> = {};
    if (args.reason?.trim()) update.reason = escapeMarkdown(args.reason.trim());
    if (args.flag_impact) update.flagImpact = args.flag_impact;
    if (typeof args.flag_expiry_days === 'number') {
      update.expiresAt = args.flag_expiry_days
        ? moment().add(args.flag_expiry_days, 'days').toDate()
        : null;
    }
    if (!Object.keys(update).length) {
      return interaction.editReply('Pick a new reason, points or expiry to change.');
    }

    const collection = this.client.db.collection<FlagsEntity>(Collections.FLAGS);
    const flags = await collection
      .find({
        guild: interaction.guild.id,
        tag: this.client.coc.fixTag(args.player),
        flagType: args.flag_type,
        $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }]
      })
      .toArray();
    const match = findFlagByRef(flags, args.flag_ref);
    if (!match) return interaction.editReply('No active flag has that ID.');

    const flag = await collection.findOneAndUpdate(
      { _id: match._id },
      { $set: update },
      { returnDocument: 'after' }
    );
    if (!flag) return interaction.editReply('No active flag has that ID.');

    const embed = new EmbedBuilder()
      .setColor(this.client.embed(interaction))
      .setDescription(
        [
          `‎Flag \`${hexToNanoId(flag._id)}\` on [${escapeMarkdown(flag.name)} (${flag.tag})](http://cprk.us/p/${flag.tag.replace('#', '')}) edited by <@${interaction.user.id}>`,
          `${flagPoints(flag.flagImpact)} · ${flag.expiresAt ? `Expires on ${time(flag.expiresAt, 'd')}` : 'Never expires'}`,
          '',
          `**Reason**\n${flag.reason}`
        ].join('\n')
      )
      .setFooter({ text: flag.flagType === 'strike' ? 'Strike' : 'Ban' });

    return interaction.editReply({
      embeds: [embed],
      components: [dashboardRow('/flags', 'flags')]
    });
  }
}
