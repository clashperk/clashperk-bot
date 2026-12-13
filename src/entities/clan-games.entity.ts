export interface ClanGamesEntity {
  name: string;
  tag: string;
  season: string;
  initial: number;
  current: number;
  clans: { name: string; tag: string; score: number; timestamp: number }[];
  __clans: string[];
  /** When the player reached the 4,000 points that unlock their rewards. */
  completedAt: Date | null;
  /** When the player reached the max (10,000 since December 2025). */
  maxedAt?: Date | null;
  updatedAt: Date;
  createdAt: Date;
}
