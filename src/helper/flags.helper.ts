import { FlagsEntity } from '@app/entities';
import { escapeMarkdown } from 'discord.js';
import pluralize from 'pluralize';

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

/** What the player did in the event, e.g. "missed 2 attacks" or "3 raid attacks". */
export function flagSourceDetail(source: FlagSource) {
  switch (source.trigger) {
    case 'war_missed_attacks':
      return `missed ${pluralize('attack', source.value, true)}`;
    case 'cwl_missed_attacks':
      return 'missed the attack';
    case 'raid_attacks':
      return pluralize('raid attack', source.value, true);
    case 'clan_games_points':
      return `${source.value.toLocaleString('en-US')} points`;
  }
}

/** The event a batch of auto strikes came from, e.g. "Missed war attacks · Night Owls vs Iron Wolves". */
export function flagSourceHeading(source: FlagSource) {
  const parts = [FLAG_TRIGGER_LABELS[source.trigger]];
  const clan = source.clan ? escapeMarkdown(source.clan.name) : null;
  const opponent = source.eventName ? escapeMarkdown(source.eventName) : null;
  if (clan && opponent) parts.push(`${clan} vs ${opponent}`);
  else if (clan || opponent) parts.push(clan ?? `against ${opponent}`);
  return parts.join(' · ');
}
