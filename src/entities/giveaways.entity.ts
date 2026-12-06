import { ObjectId } from 'mongodb';

export type GiveawayMode = 'open' | 'boosted' | 'restricted';

export interface GiveawayEligibility {
  mode: GiveawayMode;
  allGuildClans?: boolean;
  clanTags?: string[];
  boostFactor?: number;
}

export interface GiveawaysEntity {
  _id: ObjectId;
  guild: string;
  channelId: string;
  messageId: string | null;
  /** The bot that posts and runs it. Unset means the server's own bot: its custom bot, or ClashPerk. */
  applicationId?: string | null;
  hostUserId: string;
  prize: string;
  /** Replaces the default heading on the posted message. */
  title?: string | null;
  /** Replaces the default line under the heading. Markdown. */
  description?: string | null;
  /** Markdown posted above the giveaway. Its role and @everyone mentions ping once, when posted. */
  announcement?: string | null;
  imageUrl: string | null;
  winnerCount: number;
  eligibility: GiveawayEligibility;
  status: 'active' | 'drawing' | 'ended' | 'cancelled';
  entryCount: number;
  winners: string[];
  createdAt: Date;
  endsAt: Date;
  endedAt?: Date;
}

export interface GiveawayEntriesEntity {
  _id: ObjectId;
  giveawayId: ObjectId;
  guild: string;
  userId: string;
  tags: string[];
  enteredAt: Date;
}
