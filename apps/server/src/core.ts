import { EventEmitter } from 'node:events';
import { eq, max } from 'drizzle-orm';
import {
  PactoEvent,
  type ActorRef,
  type Agent,
  type EventData,
  type Member,
  type PactoEventType,
  type Room,
} from '@pacto/protocol';
import type { Db, DbTx } from './db/client.js';
import { events } from './db/schema.js';
import { newId } from './ids.js';

/** Who is calling, resolved from the bearer token. */
export interface AuthCtx {
  room: Room;
  member: Member;
  /** Set when the caller uses an agent token. */
  agent: Agent | null;
  actor: ActorRef;
}

export type Clock = () => number;

/** In-process fan-out of committed events (the WebSocket hub listens here). */
export class EventBus {
  private readonly emitter = new EventEmitter();
  constructor() {
    this.emitter.setMaxListeners(0);
  }
  publish(roomId: string, evs: readonly PactoEvent[]): void {
    for (const e of evs) this.emitter.emit(roomId, e);
  }
  subscribe(roomId: string, listener: (e: PactoEvent) => void): () => void {
    this.emitter.on(roomId, listener);
    return () => this.emitter.off(roomId, listener);
  }
}

/** A write transaction scoped to one room. Every change it makes is recorded with `emit`. */
export class Writer {
  readonly events: PactoEvent[] = [];
  private nextSeq: number | null = null;

  constructor(
    readonly tx: DbTx,
    readonly roomId: string,
    readonly actor: ActorRef,
    readonly now: number,
  ) {}

  /** Append an event to the immutable log. Validated against the protocol before insert. */
  async emit<T extends PactoEventType>(
    type: T,
    data: EventData<T>,
    actor: ActorRef = this.actor,
  ): Promise<PactoEvent> {
    if (this.nextSeq === null) {
      const [row] = await this.tx
        .select({ m: max(events.seq) })
        .from(events)
        .where(eq(events.roomId, this.roomId));
      this.nextSeq = (row?.m ?? 0) + 1;
    }
    const event = PactoEvent.parse({
      seq: this.nextSeq,
      id: newId('event'),
      roomId: this.roomId,
      type,
      actor,
      at: this.now,
      data,
    });
    await this.tx.insert(events).values({
      roomId: event.roomId,
      seq: event.seq,
      id: event.id,
      type: event.type,
      actor: event.actor,
      at: event.at,
      data: event.data,
    });
    this.nextSeq += 1;
    this.events.push(event);
    return event;
  }
}

/**
 * Serializes writes (SQLite has a single writer anyway) so that event seqs are
 * gap-free and every state change commits atomically with its event.
 * Events are published to subscribers only after the commit succeeds.
 */
export class Core {
  private tail: Promise<void> = Promise.resolve();

  constructor(
    readonly db: Db,
    readonly bus: EventBus = new EventBus(),
    readonly clock: Clock = Date.now,
  ) {}

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((r) => (release = r));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  write<T>(roomId: string, actor: ActorRef, fn: (w: Writer) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      let writer!: Writer;
      const result = await this.db.transaction(async (tx) => {
        writer = new Writer(tx, roomId, actor, this.clock());
        return fn(writer);
      });
      this.bus.publish(roomId, writer.events);
      return result;
    });
  }

  /** A read that observes a consistent state (no write in progress). */
  read<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    return this.exclusive(() => fn(this.db));
  }
}
