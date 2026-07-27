import { randomUUID } from "node:crypto";
import type { AgentEvent } from "@datacode/shared";
import type { Config, Session } from "@datacode/core";
import { createSession } from "@datacode/core";

/** An event plus the sequence number a client uses to resume after a drop. */
export interface StoredEvent {
  seq: number;
  event: AgentEvent;
}

export interface SessionRecord {
  id: string;
  createdAt: string;
  workspaceRoot: string;
  providerId: string;
  session: Session;
  /** Everything emitted so far, replayed to a client that connects late. */
  events: StoredEvent[];
  subscribers: Set<(event: StoredEvent) => void>;
  /** Set while a turn is running, so it can be aborted. */
  running: AbortController | undefined;
}

export interface SessionSummary {
  id: string;
  createdAt: string;
  workspaceRoot: string;
  providerId: string;
  running: boolean;
  eventCount: number;
}

export interface CreateOptions {
  workspaceRoot?: string;
  provider?: string;
  model?: string;
  systemPromptFile?: string;
}

/** Builds the underlying session. Swappable so tests need no credentials. */
export type SessionFactory = (
  options: CreateOptions & { workspaceRoot: string },
) => Promise<Session>;

export interface SessionStoreOptions {
  config: Config;
  defaultWorkspace: string;
  /** Defaults to the real createSession from core. */
  factory?: SessionFactory;
}

/**
 * Sessions held in memory for the lifetime of the process.
 *
 * Persisting them to disk is a separate piece of work; nothing here assumes
 * the store is in-memory beyond the Map itself.
 */
export class SessionStore {
  readonly #sessions = new Map<string, SessionRecord>();
  readonly #config: Config;
  readonly #defaultWorkspace: string;
  readonly #factory: SessionFactory;

  constructor(options: SessionStoreOptions) {
    this.#config = options.config;
    this.#defaultWorkspace = options.defaultWorkspace;
    this.#factory =
      options.factory ??
      ((created) =>
        createSession({
          config: this.#config,
          workspaceRoot: created.workspaceRoot,
          provider: created.provider,
          model: created.model,
          systemPromptFile: created.systemPromptFile,
        }));
  }

  async create(options: CreateOptions = {}): Promise<SessionRecord> {
    const workspaceRoot = options.workspaceRoot ?? this.#defaultWorkspace;
    const session = await this.#factory({ ...options, workspaceRoot });

    const record: SessionRecord = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      workspaceRoot: session.workspace.root,
      providerId: session.providerId,
      session,
      events: [],
      subscribers: new Set(),
      running: undefined,
    };

    this.#sessions.set(record.id, record);
    return record;
  }

  get(id: string): SessionRecord | undefined {
    return this.#sessions.get(id);
  }

  list(): SessionSummary[] {
    return [...this.#sessions.values()].map(summarize);
  }

  async delete(id: string): Promise<boolean> {
    const record = this.#sessions.get(id);
    if (!record) return false;

    record.running?.abort();
    record.subscribers.clear();
    await record.session.close();
    this.#sessions.delete(id);
    return true;
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.#sessions.keys()].map((id) => this.delete(id)));
  }

  /**
   * Run one turn, fanning every event out to the subscribers as it happens.
   *
   * Returns once the turn is done. Callers that do not want to wait — the HTTP
   * handler for POST /message, for one — can ignore the promise and let the
   * events arrive over SSE.
   */
  send(record: SessionRecord, message: string): Promise<void> {
    // Deliberately not async. In an async function this guard would reject the
    // returned promise instead of throwing, and a caller that only wraps the
    // call in try/catch would never see it — it would answer "accepted" while
    // refusing the work.
    if (record.running) {
      throw new BusyError("A turn is already running in this session.");
    }

    const controller = new AbortController();
    record.running = controller;
    return this.#runTurn(record, message, controller);
  }

  async #runTurn(
    record: SessionRecord,
    message: string,
    controller: AbortController,
  ): Promise<void> {
    try {
      await record.session.agent.run(
        message,
        (event) => this.#publish(record, event),
        { signal: controller.signal },
      );
    } catch (error) {
      this.#publish(record, {
        type: "error",
        message: (error as Error).message,
      });
    } finally {
      record.running = undefined;
    }
  }

  abort(record: SessionRecord): boolean {
    if (!record.running) return false;
    record.running.abort();
    return true;
  }

  subscribe(
    record: SessionRecord,
    listener: (event: StoredEvent) => void,
  ): () => void {
    record.subscribers.add(listener);
    return () => record.subscribers.delete(listener);
  }

  #publish(record: SessionRecord, event: AgentEvent): void {
    const stored: StoredEvent = { seq: record.events.length, event };
    record.events.push(stored);

    for (const subscriber of record.subscribers) {
      // One broken subscriber must not stop the others from being served.
      try {
        subscriber(stored);
      } catch {
        record.subscribers.delete(subscriber);
      }
    }
  }
}

/** Raised when a session is asked to start a turn while one is in progress. */
export class BusyError extends Error {}

function summarize(record: SessionRecord): SessionSummary {
  return {
    id: record.id,
    createdAt: record.createdAt,
    workspaceRoot: record.workspaceRoot,
    providerId: record.providerId,
    running: record.running !== undefined,
    eventCount: record.events.length,
  };
}
