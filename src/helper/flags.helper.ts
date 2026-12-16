import { FlagsEntity } from '@app/entities';
import { escapeMarkdown } from 'discord.js';
import { ObjectId } from 'mongodb';
import pluralize from 'pluralize';
import { hexToNanoId } from '../util/helper.js';

export type FlagSource = NonNullable<FlagsEntity['source']>;

/** Each auto strike rule's name, as the dashboard shows it. */
export const FLAG_TRIGGER_LABELS: Record<FlagSource['trigger'], string> = {
  war_missed_attacks: 'Missed war attacks',
  cwl_missed_attacks: 'Missed CWL attacks',
  raid_attacks: 'Raid weekend',
  clan_games_points: 'Clan Games'
};

/** Where an auto strike came from, e.g. "Auto: Missed 2 war attacks against Iron Wolves". */
export function flagSourceText(source: FlagSource) {
  const against = source.eventName ? ` against ${escapeMarkdown(source.eventName)}` : '';
  switch (source.trigger) {
    case 'war_missed_attacks':
      return `Auto: Missed ${pluralize('war attack', source.value, true)}${against}`;
    case 'cwl_missed_attacks':
      return `Auto: Missed a CWL attack${against}`;
    case 'raid_attacks':
      return `Auto: ${pluralize('raid attack', source.value, true)} in a raid weekend`;
    case 'clan_games_points':
      return `Auto: ${source.value.toLocaleString('en-US')} Clan Games points`;
  }
}

export const flagPoints = (points: number) => `${points} point${points === 1 ? '' : 's'}`;

/** Matches the full ObjectId (autocomplete value) or the short ID shown in lists. */
export function findFlagByRef<T extends { _id: ObjectId }>(flags: T[], ref: string) {
  const value = ref.trim().toUpperCase();
  return flags.find(
    (flag) => flag._id.toHexString().toUpperCase() === value || hexToNanoId(flag._id) === value
  );
}
