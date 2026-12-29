import { APILeagueTier, APIPlayer } from 'clashofclans.js';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ComponentType,
  EmbedBuilder,
  embedLength,
  StringSelectMenuBuilder
} from 'discord.js';
import { ObjectId } from 'mongodb';
import { title } from 'radash';
import { container } from 'tsyringe';
import { Client } from '../struct/client.js';
import { Settings, UNRANKED_TIER_ID, isDiscordId } from './constants.js';
import { Util } from './toolkit.js';

// From the December 2025 games a player can score 10,000 points in every month.
const CLAN_GAMES_10K_SINCE = '2025-12';

/** Absolute URL on the web dashboard, `DASHBOARD_URL` with https://app.clashperk.com as fallback. */
export const dashboardUrl = (path = '/') =>
  new URL(path, process.env.DASHBOARD_URL || 'https://app.clashperk.com').toString();

/** A dashboard page, tagged with the command it came from; the dashboard asks for sign-in. */
export const dashboardLink = (path: string, campaign: string) =>
  dashboardUrl(`${path}?utm_source=discord&utm_campaign=${campaign}`);

export const dashboardButton = (path: string, campaign: string, label = 'Open in dashboard') =>
  new ButtonBuilder()
    .setLabel(label)
    .setStyle(ButtonStyle.Link)
    .setURL(dashboardLink(path, campaign));

/**
 * Copies of `base` holding `fields`, each page under Discord's 6000-character embed limit and `maxFields`.
 * With `header`, the first field of every page is named `header`. Only the first page keeps the description.
 */
export const fieldPages = (
  base: EmbedBuilder,
  fields: { name?: string; value: string }[],
  { header, maxFields = 15 }: { header?: string; maxFields?: number } = {}
) => {
  const pages: EmbedBuilder[] = [];
  for (const field of fields) {
    const value = field.value.slice(0, 1024);
    const name = (field.name ?? '\u200b').slice(0, 256);
    const page = pages.at(-1);
    const count = page?.data.fields?.length ?? 0;
    if (page && count < maxFields && embedLength(page.data) + name.length + value.length <= 6000) {
      page.addFields({ name, value });
      continue;
    }
    const next = new EmbedBuilder(base.toJSON()).setFields({ name: header ?? name, value });
    if (page) next.setDescription(null);
    pages.push(next);
  }
  return pages;
};

/** `dashboardButton` on a row of its own. */
export const dashboardRow = (...args: Parameters<typeof dashboardButton>) =>
  new ActionRowBuilder<ButtonBuilder>().addComponents(dashboardButton(...args));

/** A mention, or nothing for a link without a Discord account. */
/** The clan badge on a worker feed event: `badgeUrl`, or `badge` from workers before the trim. */
export const feedClanBadge = (clan: { badge?: string; badgeUrl?: string }) =>
  clan.badgeUrl ?? clan.badge;

export const userMention = (userId?: string | null) =>
  userId && isDiscordId(userId) ? `<@${userId}>` : '';

export const hexToNanoId = (hex: ObjectId) => {
  return hex.toHexString().slice(-5).toUpperCase();
};

export const makeAbbr = (text: string) => {
  return title(text)
    .split(/\s+/)
    .map((word) => word[0]?.toUpperCase() || '')
    .join('');
};

export const trimTag = (tag: string) => {
  return tag.replace('#', '');
};

export const padStart = (str: string | number, length: number) => {
  return `${str}`.padStart(length, ' ');
};

export const padEnd = (str: string | number, length: number) => {
  return `${str}`.padEnd(length, ' ');
};

export const escapeBackTick = (text: string) => {
  return text.replace(/`/g, '');
};

export const localeSort = (a: string, b: string) => {
  return a.replace(/[^\x00-\xF7]+/g, '').localeCompare(b.replace(/[^\x00-\xF7]+/g, ''));
};

export const leagueTierSort = (a?: APILeagueTier, b?: APILeagueTier) => {
  return (b?.id || UNRANKED_TIER_ID) - (a?.id || UNRANKED_TIER_ID);
};

export const formatLeague = (league: string) => {
  return league
    .replace(/League/g, '')
    .replace(/\./g, '')
    .replace(/\s+/g, ' ')
    .trim();
};

export const lastSeenTimestampFormat = (timestamp: number) => {
  if (!timestamp) return padStart('', 7);
  return padStart(Util.duration(timestamp + 1e3), 7);
};

/** The most points one player can score in a `YYYY-MM` Clan Games season. */
export const clanGamesMaxPoints = (season: string) => {
  if (season >= CLAN_GAMES_10K_SINCE) return 10_000;
  const client = container.resolve(Client);
  const exceptionalMonths = client.settings.get<number[]>(
    'global',
    Settings.CLAN_GAMES_EXCEPTIONAL_MONTHS,
    []
  );
  return exceptionalMonths.includes(Number(season.slice(5)) - 1) ? 5000 : 4000;
};

/** Clan Games run from the 22nd 08:00 to the 28th 08:00 UTC of their `YYYY-MM` season. */
export const clanGamesWindow = (season: string) => {
  const [year, month] = season.split('-').map(Number);
  return {
    startTime: new Date(Date.UTC(year, month - 1, 22, 8)),
    endTime: new Date(Date.UTC(year, month - 1, 28, 8))
  };
};

export const isNullish = (value: unknown) => typeof value === 'undefined' || value === null;

export const sumHeroes = (player: APIPlayer) => {
  return player.heroes.reduce((prev, curr) => {
    if (curr.village === 'builderBase') return prev;
    return curr.level + prev;
  }, 0);
};

export const nullsLastSortAlgo = (a: unknown, b: unknown) => {
  if (isNullish(a) && isNullish(b)) {
    return 0;
  } else if (isNullish(a)) {
    return 1;
  } else if (isNullish(b)) {
    return -1;
  }

  return 10;
};

export const clanGamesSortingAlgorithm = (a: number, b: number) => {
  if (a === b) return 0;
  if (a === 0) return 1;
  if (b === 0) return -1;
  return a - b;
};

export const clanGamesLatestSeasonId = () => {
  const currentDate = new Date();
  if (currentDate.getDate() < 20) currentDate.setMonth(currentDate.getMonth() - 1);
  return currentDate.toISOString().slice(0, 7);
};

/**
 * @param sheet must be `spreadsheet.data`
 */
export const getExportComponents = (sheet: { spreadsheetUrl: string; spreadsheetId: string }) => {
  return [
    new ActionRowBuilder<ButtonBuilder>().setComponents(
      new ButtonBuilder()
        .setStyle(ButtonStyle.Link)
        .setLabel('Google Sheet')
        .setURL(sheet.spreadsheetUrl),
      new ButtonBuilder()
        .setStyle(ButtonStyle.Link)
        .setLabel('Download')
        .setURL(
          `https://docs.google.com/spreadsheets/export?id=${sheet.spreadsheetId}&exportFormat=xlsx`
        )
    )
  ];
};

export const getMenuFromMessage = (
  interaction: ButtonInteraction,
  selected: string,
  customId: string
) => {
  // Components V2 messages also hold top-level galleries and text, which have no `components`.
  const component = interaction.message.components
    .flatMap((row) => (row.type === ComponentType.ActionRow ? row.components : []))
    .find((component) => component.type === ComponentType.StringSelect);

  if (component && component.type === ComponentType.StringSelect) {
    const menu = StringSelectMenuBuilder.from(component.toJSON());
    const options = component.options.map((op) => ({
      ...op,
      default: op.value === selected
    }));
    menu.setOptions(options);
    menu.setCustomId(customId);
    return [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)];
  }

  return [];
};

export const unitsFlatten = (data: APIPlayer, { withEquipment = true }) => {
  const heroEquipment = withEquipment ? data.heroEquipment : [];
  return [
    ...data.troops.map((u) => ({
      name: u.name,
      level: u.level,
      maxLevel: u.maxLevel,
      type: 'troop',
      village: u.village
    })),
    ...data.heroes.map((u) => ({
      name: u.name,
      level: u.level,
      maxLevel: u.maxLevel,
      type: 'hero',
      village: u.village
    })),
    ...data.spells.map((u) => ({
      name: u.name,
      level: u.level,
      maxLevel: u.maxLevel,
      type: 'spell',
      village: u.village
    })),
    ...heroEquipment.map((u) => ({
      name: u.name,
      level: u.level,
      maxLevel: u.maxLevel,
      type: 'equipment',
      village: u.village
    }))
  ];
};
