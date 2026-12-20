import { Collections, LEGEND_LEAGUE_ID, UNRANKED_TIER_ID } from '@app/constants';
import { PlayersEntity } from '@app/entities';
import { APIPlayer } from 'clashofclans.js';
import moment from 'moment';
import { AnyBulkWriteOperation, Db, Document, Filter } from 'mongodb';
import { api, encode } from '../api/axios.js';
import { Client } from './client.js';

const NO_CLAN_TAG = '#00000';
const SWEEPS = 'global_clan_sweeps';

// The sweep store rejects $min when an upsert inserts, so pulling a clan forward is
// two ops: due now if it exists (and matches), seeded as due now if it doesn't.
function sweepNowOps(
  tag: string,
  now: Date,
  filter: Filter<Document> = {}
): AnyBulkWriteOperation[] {
  return [
    { updateOne: { filter: { ...filter, tag }, update: { $min: { nextSweepAt: now } } } },
    {
      updateOne: {
        filter: { tag },
        update: { $setOnInsert: { nextSweepAt: now, unchangedSweeps: 0 } },
        upsert: true
      }
    }
  ];
}

export async function scheduleClanSweeps(globalDb: Db, clanTags: (string | undefined)[]) {
  const tags = [...new Set(clanTags)].filter((tag): tag is string => !!tag && tag !== NO_CLAN_TAG);
  if (!tags.length) return;

  const now = new Date();
  await globalDb.collection(SWEEPS).bulkWrite(
    tags.flatMap((tag) => sweepNowOps(tag, now)),
    { ordered: false }
  );
}

export class PlayerSync {
  public constructor(private readonly client: Client) {}

  // Radar's sweep owns global players and history. A lookup only pulls the player's
  // clan forward when its saved roster lacks them, so the sweep records the move soon.
  public async reSyncClanHistory(player: APIPlayer) {
    const clanTag = player.clan?.tag;
    if (!clanTag) return;

    await this.client.globalDb
      .collection(SWEEPS)
      .bulkWrite(sweepNowOps(clanTag, new Date(), { members: { $ne: player.tag } }), {
        ordered: false
      });
  }

  public async reSyncLegends(player: APIPlayer) {
    await this.client.db.collection<PlayersEntity>(Collections.PLAYERS).updateOne(
      { tag: player.tag },
      {
        $setOnInsert: {
          lastSeen: moment().subtract(1, 'day').toDate()
        },
        $set: {
          name: player.name,
          townHallLevel: player.townHallLevel,
          leagueId:
            player.leagueTier?.id ??
            (player.trophies >= 5000 ? LEGEND_LEAGUE_ID : UNRANKED_TIER_ID),
          clan: player.clan ? { name: player.clan.name, tag: player.clan.tag } : {},
          lastSearched: new Date()
        }
      },
      {
        upsert: true
      }
    );
    // background bookkeeping; a failure here must not break the command that triggered it
    await api.players.trackLegendPlayer({ playerTag: encode(player.tag) }).catch(() => null);
  }
}
