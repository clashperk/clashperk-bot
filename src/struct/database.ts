import { Collections } from '@app/constants';
import {
  AutoBoardLogsEntity,
  CapitalRaidSeasonsEntity,
  CapitalRanksEntity,
  ClanLogsEntity,
  ClanRanksEntity,
  ClanStoresEntity,
  ClanWarRemindersEntity,
  FlagAlertLogsEntity,
  GoogleSheetsEntity,
  LegendAttacksEntity,
  PlayerLinksEntity,
  PlayerRanksEntity,
  PlayerSeasonsEntity,
  PlayersEntity,
  SettingsEntity,
  UsersEntity
} from '@app/entities';
import { MongoClient } from 'mongodb';

interface CollectionsMap {
  [Collections.CLAN_STORES]: ClanStoresEntity;
  [Collections.PLAYER_SEASONS]: PlayerSeasonsEntity;
  [Collections.PLAYERS]: PlayersEntity;
  [Collections.PLAYER_LINKS]: PlayerLinksEntity;
  [Collections.CLAN_LOGS]: ClanLogsEntity;
  [Collections.WAR_REMINDERS]: ClanWarRemindersEntity;
  [Collections.CLAN_RANKS]: ClanRanksEntity;
  [Collections.PLAYER_RANKS]: PlayerRanksEntity;
  [Collections.CAPITAL_RANKS]: CapitalRanksEntity;
  [Collections.LEGEND_ATTACKS]: LegendAttacksEntity;
  [Collections.USERS]: UsersEntity;
  [Collections.SETTINGS]: SettingsEntity;
  [Collections.AUTO_BOARDS]: AutoBoardLogsEntity;
  [Collections.FLAG_ALERT_LOGS]: FlagAlertLogsEntity;
  [Collections.CAPITAL_RAID_SEASONS]: CapitalRaidSeasonsEntity;
  [Collections.GOOGLE_SHEETS]: GoogleSheetsEntity;
}

declare module 'mongodb' {
  interface Db {
    collection<T extends keyof CollectionsMap>(name: T): Collection<CollectionsMap[T]>;
  }
}

class MongoDbClient extends MongoClient {
  public dbName = 'clashperk';

  public constructor() {
    super(process.env.MONGODB_URL!);
  }
}

export const mongoClient = new MongoDbClient();
