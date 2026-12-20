import { container } from 'tsyringe';
import { api } from '../api/axios.js';
import { Client } from '../struct/client.js';
import { errorStack } from '../util/logger.js';

/** Asks the API to pull clans forward in the global sweep. Failures are logged, never thrown. */
export const scheduleGlobalSweeps = async (clanTags: string[], playerTag?: string) => {
  await api.global.scheduleGlobalSweeps({ clanTags, playerTag }).catch((error: unknown) => {
    container.resolve(Client).logger.error(errorStack(error), { label: 'GlobalSweeps' });
  });
};
