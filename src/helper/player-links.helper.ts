import { AxiosError } from 'axios';
import { api, encode } from '../api/axios.js';

export type PlayerLinkResult = 'ok' | 'invalid_token' | 'failed';

const statusOf = (error: unknown) => (error as AxiosError).response?.status;

/**
 * Links a player through the API, which also updates cocdiscord.link for verified links.
 * The caller has already checked that `actorId` may link for `userId`.
 */
export async function createPlayerLink(input: {
  actorId: string;
  userId: string;
  playerTag: string;
  apiToken?: string | null;
}): Promise<PlayerLinkResult> {
  const { actorId, userId, playerTag, apiToken = null } = input;
  try {
    await api.links.createLink(
      { playerTag, userId, apiToken },
      { headers: { 'x-user-id': actorId } }
    );
    return 'ok';
  } catch (error) {
    // The player was found first, so a 404 with a token means the game refused the token.
    return apiToken && statusOf(error) === 404 ? 'invalid_token' : 'failed';
  }
}

export async function setDefaultPlayerLink(userId: string, playerTag: string) {
  try {
    await api.links.setDefaultLink(
      { playerTag: encode(playerTag) },
      { headers: { 'x-user-id': userId } }
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Unlinks a player through the API, which also removes the link at cocdiscord.link.
 * Without `actorId` the API logs the bot as the one who unlinked it.
 */
export async function deletePlayerLink(playerTag: string, actorId?: string) {
  try {
    const headers = actorId ? { 'x-user-id': actorId } : undefined;
    await api.links.deleteLink({ playerTag: encode(playerTag) }, { headers });
    return true;
  } catch {
    return false;
  }
}
