import { mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';

import type { IAtomicDocumentStore } from '@moonshot-ai/agent-core-v2/persistence/interface/atomicDocumentStore';
import lockfile from 'proper-lockfile';
import { ulid } from 'ulid';

export const PUSH_SUBSCRIPTIONS_FILE_NAME = 'push-subscriptions.json';

const MAX_SUBSCRIPTIONS = 100;

export interface PushSubscriptionRecord {
  readonly id: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly display_name?: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PushSubscriptionInput {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly display_name?: string;
}

interface PushSubscriptionsDocument {
  readonly version: 1;
  readonly subscriptions: PushSubscriptionRecord[];
}

const EMPTY_DOCUMENT: PushSubscriptionsDocument = { version: 1, subscriptions: [] };

function parseDocument(raw: unknown): PushSubscriptionsDocument | undefined {
  if (raw === undefined || raw === null) {
    return EMPTY_DOCUMENT;
  }
  if (typeof raw !== 'object') {
    return undefined;
  }
  const candidate = raw as Partial<PushSubscriptionsDocument>;
  if (candidate.version !== 1 || !Array.isArray(candidate.subscriptions)) {
    return undefined;
  }
  const subscriptions = candidate.subscriptions.filter(
    (item): item is PushSubscriptionRecord =>
      item !== null && typeof item === 'object'
      && typeof (item as PushSubscriptionRecord).id === 'string'
      && typeof (item as PushSubscriptionRecord).endpoint === 'string'
      && typeof (item as PushSubscriptionRecord).p256dh === 'string'
      && typeof (item as PushSubscriptionRecord).auth === 'string',
  );
  return { version: 1, subscriptions };
}

export interface PushSubscriptionStoreOptions {
  readonly docs: IAtomicDocumentStore;
  readonly homeDir: string;
  readonly onRecovered?: (backupPath: string) => void;
}

export class PushSubscriptionStore {
  private readonly path: string;
  private readonly backupPath: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: PushSubscriptionStoreOptions) {
    this.path = join(opts.homeDir, PUSH_SUBSCRIPTIONS_FILE_NAME);
    this.backupPath = `${this.path}.bak`;
  }

  async list(): Promise<PushSubscriptionRecord[]> {
    return this.serialized(async () => (await this.loadDocument()).subscriptions);
  }

  async add(input: PushSubscriptionInput): Promise<{ id: string; replaced: boolean }> {
    return this.serialized(async () =>
      this.locked(async () => {
        const document = await this.loadDocument();
        const now = new Date().toISOString();
        const existing = document.subscriptions.find((item) => item.endpoint === input.endpoint);
        let result: { id: string; replaced: boolean };
        const subscriptions: PushSubscriptionRecord[] = [...document.subscriptions];
        if (existing !== undefined) {
          const index = subscriptions.indexOf(existing);
          subscriptions[index] = {
            ...existing,
            p256dh: input.p256dh,
            auth: input.auth,
            display_name: input.display_name ?? existing.display_name,
            updated_at: now,
          };
          result = { id: existing.id, replaced: true };
        } else {
          const id = `push_${ulid()}`;
          subscriptions.push({
            id,
            endpoint: input.endpoint,
            p256dh: input.p256dh,
            auth: input.auth,
            display_name: input.display_name,
            created_at: now,
            updated_at: now,
          });
          result = { id, replaced: false };
        }
        if (subscriptions.length > MAX_SUBSCRIPTIONS) {
          subscriptions.sort((a, b) => a.updated_at.localeCompare(b.updated_at));
          subscriptions.splice(0, subscriptions.length - MAX_SUBSCRIPTIONS);
        }
        await this.opts.docs.set('', PUSH_SUBSCRIPTIONS_FILE_NAME, {
          version: 1,
          subscriptions,
        } satisfies PushSubscriptionsDocument);
        return result;
      }));
  }

  async remove(id: string): Promise<boolean> {
    return this.serialized(async () =>
      this.locked(async () => {
        const document = await this.loadDocument();
        const kept = document.subscriptions.filter((item) => item.id !== id);
        if (kept.length === document.subscriptions.length) {
          return false;
        }
        await this.opts.docs.set('', PUSH_SUBSCRIPTIONS_FILE_NAME, {
          version: 1,
          subscriptions: kept,
        } satisfies PushSubscriptionsDocument);
        return true;
      }));
  }

  async removeByEndpoint(endpoint: string): Promise<void> {
    await this.serialized(async () =>
      this.locked(async () => {
        const document = await this.loadDocument();
        const kept = document.subscriptions.filter((item) => item.endpoint !== endpoint);
        if (kept.length === document.subscriptions.length) {
          return;
        }
        await this.opts.docs.set('', PUSH_SUBSCRIPTIONS_FILE_NAME, {
          version: 1,
          subscriptions: kept,
        } satisfies PushSubscriptionsDocument);
      }));
  }

  private async locked<T>(run: () => Promise<T>): Promise<T> {
    await mkdir(this.opts.homeDir, { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(this.path, {
      realpath: false,
      retries: { retries: 60, minTimeout: 25, maxTimeout: 250, randomize: true },
    });
    try {
      return await run();
    } finally {
      await release();
    }
  }

  private async loadDocument(): Promise<PushSubscriptionsDocument> {
    const parsed = parseDocument(await this.opts.docs.get<unknown>('', PUSH_SUBSCRIPTIONS_FILE_NAME));
    if (parsed !== undefined) {
      return parsed;
    }
    try {
      await rename(this.path, this.backupPath);
      this.opts.onRecovered?.(this.backupPath);
    } catch {}
    return EMPTY_DOCUMENT;
  }

  private serialized<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }
}
