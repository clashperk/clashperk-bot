import { ObjectId } from 'mongodb';

export interface FlagsEntity {
  guild: string;
  user: string;
  flagType: 'ban' | 'strike';
  flagImpact: number;
  username: string;
  displayName: string;
  discriminator: string;
  tag: string;
  name: string;
  reason: string;
  expiresAt: Date | null;
  createdAt: Date;
  /** Set when an auto strike rule added the flag. */
  source?: {
    ruleId: ObjectId;
    trigger: 'war_missed_attacks' | 'cwl_missed_attacks' | 'raid_attacks' | 'clan_games_points';
    eventId: string;
    eventName: string | null;
    value: number;
  };
}
