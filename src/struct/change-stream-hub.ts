import { Collections } from '@app/constants';
import { captureException } from '@sentry/node';
import { BSON, ChangeStreamDocument, Document } from 'mongodb';
import { setTimeout as delay } from 'node:timers/promises';
import type { RedisService } from './redis-service.js';

// change-relay appends the database's change events here. The filter it applies lives in its `filter.json`.
const CHANGES_KEY = 'db-changes';
const READ_BLOCK_MS = 4_000;
const READ_COUNT = 100;
const RETRY_DELAY_MS = 5_000;

type ChangeHandler<T extends Document> = (change: ChangeStreamDocument<T>) => unknown;
type StreamHandler = (message: Record<string, string>) => unknown;
// node-redis types XREAD for both protocols. The client speaks RESP2, which returns this shape.
type StreamBatches = {
  name: string;
  messages: { id: string; message: Record<string, string> }[];
}[];

/**
 * Reads the Redis Streams other services append to (change-relay's `db-changes`, radar's `legend-battles`)
 * on one blocking connection, and routes each entry to its handler.
 */
export class ChangeStreamHub {
  private readonly routes = new Map<string, ChangeHandler<Document>>();
  private readonly streams = new Map<string, { handler: StreamHandler; lastId?: string }>();
  private reading = false;

  public constructor(private readonly redis: RedisService['changeEvents']) {}

  /** Handles database change events for one collection. */
  public on<T extends Document>(collection: Collections, handler: ChangeHandler<T>) {
    this.routes.set(collection, handler as ChangeHandler<Document>);
    if (!this.streams.has(CHANGES_KEY))
      this.onStream(CHANGES_KEY, (message) => this.dispatch(message));
  }

  /** Handles every entry appended to a stream from now on. */
  public onStream(key: string, handler: StreamHandler) {
    this.streams.set(key, { handler });
    if (this.reading) return;
    this.reading = true;
    void this.read();
  }

  private async read() {
    for (;;) {
      try {
        // Starting from the current end matches a change stream opened "from now".
        for (const [key, stream] of this.streams) stream.lastId ??= await this.streamEnd(key);

        const batches = (await this.redis.xRead(
          [...this.streams].map(([key, { lastId }]) => ({ key, id: lastId! })),
          { BLOCK: READ_BLOCK_MS, COUNT: READ_COUNT }
        )) as StreamBatches | null;
        for (const { name, messages } of batches ?? []) {
          const stream = this.streams.get(name)!;
          for (const { id, message } of messages) {
            stream.lastId = id;
            run(stream.handler, message);
          }
        }
      } catch (error) {
        captureException(error);
        await delay(RETRY_DELAY_MS);
      }
    }
  }

  private async streamEnd(key: string) {
    const [latest] = await this.redis.xRevRange(key, '+', '-', { COUNT: 1 });
    return latest?.id ?? '0-0';
  }

  private dispatch(message: Record<string, string>) {
    const handler = this.routes.get(message.coll);
    if (!handler) return;
    return handler(BSON.EJSON.parse(message.event) as ChangeStreamDocument);
  }
}

// Handlers run concurrently, as they did on the change stream's 'change' events.
function run(handler: StreamHandler, message: Record<string, string>) {
  void (async () => {
    try {
      await handler(message);
    } catch (error) {
      captureException(error);
    }
  })();
}
