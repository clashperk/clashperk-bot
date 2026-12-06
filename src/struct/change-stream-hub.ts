import { Collections } from '@app/constants';
import { captureException } from '@sentry/node';
import { BSON, ChangeStreamDocument, Document } from 'mongodb';
import { setTimeout as delay } from 'node:timers/promises';
import type { RedisService } from './redis-service.js';

// change-relay appends the database's change events here. The filter it applies lives in its `filter.json`.
const STREAM_KEY = 'db-changes';
const READ_BLOCK_MS = 4_000;
const READ_COUNT = 100;
const RETRY_DELAY_MS = 5_000;

type ChangeHandler<T extends Document> = (change: ChangeStreamDocument<T>) => unknown;
// node-redis types XREAD for both protocols. The client speaks RESP2, which returns this shape.
type StreamBatches = {
  name: string;
  messages: { id: string; message: Record<string, string> }[];
}[];

/** Routes the change events change-relay publishes to handlers, by collection. */
export class ChangeStreamHub {
  private readonly routes = new Map<string, ChangeHandler<Document>>();
  private reading = false;

  public constructor(private readonly redis: RedisService['changeEvents']) {}

  public on<T extends Document>(collection: Collections, handler: ChangeHandler<T>) {
    this.routes.set(collection, handler as ChangeHandler<Document>);
    if (this.reading) return;
    this.reading = true;
    void this.read();
  }

  private async read() {
    let lastId = await this.streamEnd();
    for (;;) {
      try {
        const batches = (await this.redis.xRead(
          { key: STREAM_KEY, id: lastId },
          { BLOCK: READ_BLOCK_MS, COUNT: READ_COUNT }
        )) as StreamBatches | null;
        for (const { messages } of batches ?? []) {
          for (const { id, message } of messages) {
            lastId = id;
            this.dispatch(message);
          }
        }
      } catch (error) {
        captureException(error);
        await delay(RETRY_DELAY_MS);
      }
    }
  }

  // Starting from the current end matches a change stream opened "from now".
  private async streamEnd() {
    for (;;) {
      try {
        const [latest] = await this.redis.xRevRange(STREAM_KEY, '+', '-', { COUNT: 1 });
        return latest?.id ?? '0-0';
      } catch (error) {
        captureException(error);
        await delay(RETRY_DELAY_MS);
      }
    }
  }

  // Handlers run concurrently, as they did on the change stream's 'change' events.
  private dispatch(message: Record<string, string>) {
    const handler = this.routes.get(message.coll);
    if (!handler) return;
    void (async () => {
      try {
        await handler(BSON.EJSON.parse(message.event) as ChangeStreamDocument);
      } catch (error) {
        captureException(error);
      }
    })();
  }
}
