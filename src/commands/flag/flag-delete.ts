import { Collections, Settings } from '@app/constants';
import { FlagsEntity } from '@app/entities';
import { AutocompleteInteraction, CommandInteraction } from 'discord.js';
import { Filter } from 'mongodb';
import { findFlagByRef } from '../../helper/flags.helper.js';
import { Command } from '../../lib/handlers.js';
import { hexToNanoId } from '../../util/helper.js';

export default class FlagDeleteCommand extends Command {
  public constructor() {
    super('flag-delete', {
      category: 'flag',
      channel: 'guild',
      userPermissions: ['ManageGuild'],
      defer: true,
      roleKey: Settings.FLAGS_MANAGER_ROLE
    });
  }

  public async autocomplete(
    interaction: AutocompleteInteraction<'cached'>,
    args: { player?: string; flag_ref?: string; flag_type?: 'ban' | 'strike' }
  ) {
    if (interaction.options.getFocused(true).name === 'flag_ref') {
      return this.client.autocomplete.flagRefAutocomplete(interaction, args, { all: true });
    }

    return this.client.autocomplete.flagSearchAutoComplete(interaction, args);
  }

  public async exec(
    interaction: CommandInteraction<'cached'>,
    args: { player: string; flag_type: 'ban' | 'strike'; flag_ref?: string; clan?: string }
  ) {
    if (!args.player)
      return interaction.editReply(
        this.i18n('command.flag.delete.no_tag', { lng: interaction.locale })
      );
    const playerTag = this.client.coc.fixTag(args.player);

    const playerTags: string[] = [];
    const result = args.clan && (await this.client.coc.getClan(args.clan));
    if (args.clan && result && result.res.ok) {
      playerTags.push(...result.body.memberList.flatMap((member) => member.tag));
    }

    const filter: Filter<FlagsEntity> = {
      guild: interaction.guild.id,
      flagType: args.flag_type,
      ...(playerTags.length && args.player === '*'
        ? { tag: { $in: playerTags } }
        : { tag: playerTag }),
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }]
    };

    const collection = this.client.db.collection<FlagsEntity>(Collections.FLAGS);
    const flags = await collection.find(filter).sort({ _id: -1 }).toArray();
    if (!flags.length) {
      return interaction.editReply(
        this.i18n('common.no_match_found', { lng: interaction.locale, tag: playerTag })
      );
    }

    let refId: string | null = null;
    if (args.flag_ref && args.flag_ref !== '*') {
      const flag = findFlagByRef(flags, args.flag_ref);
      if (!flag) {
        return interaction.editReply('Invalid flag reference was provided.');
      }
      filter._id = flag._id;
      refId = hexToNanoId(flag._id);
    }

    await collection.deleteMany(filter);

    if (args.player === '*' && result && playerTags.length) {
      return interaction.editReply(
        `Successfully deleted ${flags.length} ${args.flag_type}s from the clan **\u200e${result.body.name}**`
      );
    }

    return interaction.editReply(
      this.i18n('command.flag.delete.success', {
        lng: interaction.locale,
        tag: `${playerTag}${refId ? ` and ref \`${refId}\`` : ''}`
      })
    );
  }
}
