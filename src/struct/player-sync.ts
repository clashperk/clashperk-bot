import { Collections, LEGEND_LEAGUE_ID, UNRANKED_TIER_ID } from '@app/constants';
import { PlayersEntity } from '@app/entities';
import { APIPlayer } from 'clashofclans.js';
import moment from 'moment';
import { api, encode } from '../api/axios.js';
import { scheduleGlobalSweeps } from '../helper/global.helper.js';
import { Client } from './client.js';

export class PlayerSync {
  public constructor(private readonly client: Client) {}

  // Radar's sweep owns global players and history. A lookup only asks the API to pull the
  // player's clan forward when its saved roster lacks them, so the sweep records the move soon.
  public async reSyncClanHistory(player: APIPlayer) {
    if (!player.clan) return;
    await scheduleGlobalSweeps([player.clan.tag], player.tag);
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
