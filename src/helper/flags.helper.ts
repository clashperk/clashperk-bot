import { FlagsEntity } from '@app/entities';
import { escapeMarkdown, time } from 'discord.js';
import { ObjectId } from 'mongodb';
import pluralize from 'pluralize';
import { hexToNanoId } from '../util/helper.js';

export type FlagSource = NonNullable<FlagsEntity['source']>;

const DAY_MS = 24 * 60 * 60 * 1000;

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
  const period = flagEventPeriod(source);
  if (period) parts.push(period);
  return parts.join(' · ');
}

/** A raid weekend's or Clan Games' dates, read from the event id the backend writes. */
function flagEventPeriod(source: FlagSource) {
  const [kind, , period] = source.eventId.split(':');
  let start: number;
  let end: number;
  if (kind === 'raid') {
    // `raid:<clan>:<weekId>`, the weekend's Friday. Raids run Friday to Monday, 07:00 UTC.
    start = Date.parse(`${period}T07:00:00Z`);
    end = start + 3 * DAY_MS;
  } else if (kind === 'clan-games') {
    // `clan-games:<clan>:<YYYY-MM>`. The games run the 22nd to the 28th, 08:00 UTC.
    const [year, month] = period.split('-').map(Number);
    start = Date.UTC(year, month - 1, 22, 8);
    end = Date.UTC(year, month - 1, 28, 8);
  } else {
    return null;
  }
  if (Number.isNaN(start)) return null;
  return `${time(new Date(start), 'd')} – ${time(new Date(end), 'd')}`;
}
