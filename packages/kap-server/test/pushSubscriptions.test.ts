import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { IAtomicDocumentStore } from '@moonshot-ai/agent-core-v2/persistence/interface/atomicDocumentStore';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import {
  decryptPushPayloadForTest,
  generateVapidKeyPair,
} from '../src/services/push/pushCrypto';
import { PushNotifier, buildPushPayload } from '../src/services/push/pushNotifier';
import { PushSubscriptionStore } from '../src/services/push/subscriptionStore';
import { sharedAuthHeaders, sharedServer } from './helpers/sharedServer';

function memoryDocs(): IAtomicDocumentStore {
  const map = new Map<string, unknown>();
  return {
    get: async <T>(scope: string, key: string) => map.get(`${scope}/${key}`) as T | undefined,
    set: async <T>(scope: string, key: string, value: T) => {
      map.set(`${scope}/${key}`, JSON.parse(JSON.stringify(value)));
    },
    delete: async (scope: string, key: string) => {
      map.delete(`${scope}/${key}`);
    },
    list: async (scope: string, prefix?: string) =>
      [...map.keys()].filter((k) => k.startsWith(`${scope}/`) && (prefix === undefined || k.includes(prefix))).map((k) => k.slice(scope.length + 1)),
    acquire: () => ({ dispose: () => {} }),
  } as unknown as IAtomicDocumentStore;
}

function makeUa() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const rawPublic = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ]);
  return {
    d: (privateKey.export({ format: 'jwk' }) as { d: string }).d,
    rawPublic,
    keys: { p256dh: rawPublic.toString('base64url'), auth: randomBytes(16).toString('base64url') },
  };
}

describe('PushSubscriptionStore', () => {
  let dir: string;
  let store: PushSubscriptionStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kimi-push-store-'));
    store = new PushSubscriptionStore({ docs: memoryDocs(), homeDir: dir });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('upserts by endpoint and removes by id or endpoint', async () => {
    const first = await store.add({ endpoint: 'https://p/a', p256dh: 'k1', auth: 'a1', display_name: 'Box' });
    const second = await store.add({ endpoint: 'https://p/a', p256dh: 'k2', auth: 'a2' });
    expect(second.id).toBe(first.id);
    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(list[0]?.p256dh).toBe('k2');
    expect(list[0]?.display_name).toBe('Box');

    expect(await store.remove(first.id)).toBe(true);
    expect(await store.remove(first.id)).toBe(false);

    await store.add({ endpoint: 'https://p/b', p256dh: 'k3', auth: 'a3' });
    await store.removeByEndpoint('https://p/b');
    expect(await store.list()).toHaveLength(0);
  });

  it('keeps at most 100 subscriptions and stores a persisted document', async () => {
    for (let i = 0; i < 101; i += 1) {
      await store.add({ endpoint: `https://p/${i}`, p256dh: `k${i}`, auth: `a${i}` });
    }
    const list = await store.list();
    expect(list).toHaveLength(100);
    expect(list.some((item) => item.endpoint === 'https://p/100')).toBe(true);
  });
});

describe('PushNotifier', () => {
  let dir: string;
  let store: PushSubscriptionStore;
  let ua: ReturnType<typeof makeUa>;
  let sent: { url: string; body: Uint8Array; headers: Record<string, string> }[];
  let responder: (url: string) => { status: number };
  let infoLog: Mock<(obj: unknown, msg: string) => void>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kimi-push-notify-'));
    store = new PushSubscriptionStore({ docs: memoryDocs(), homeDir: dir });
    ua = makeUa();
    await store.add({
      endpoint: 'https://push.example/p/1',
      p256dh: ua.keys.p256dh,
      auth: ua.keys.auth,
      display_name: 'Smartbox AI •mark',
    });
    sent = [];
    infoLog = vi.fn<(obj: unknown, msg: string) => void>();
    responder = () => ({ status: 201 });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function makeNotifier(): PushNotifier {
    return new PushNotifier({
      store,
      getVapid: async () => ({ ...generateVapidKeyPair(), subject: 'mailto:x@y.z' }),
      sessionTitle: async () => 'Session Titel',
      logger: { info: infoLog, warn: () => {} },
      fetchImpl: (async (url: string, init: RequestInit) => {
        sent.push({
          url: String(url),
          body: init.body as Uint8Array,
          headers: init.headers as Record<string, string>,
        });
        return new Response('', { status: responder(String(url)).status });
      }) as unknown as typeof fetch,
    });
  }

  it('delivers a decryptable payload and prunes gone subscriptions', async () => {
    const notifier = makeNotifier();
    await notifier.notify({ sessionId: 'session_1', kind: 'complete' });

    expect(sent).toHaveLength(1);
    expect(infoLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: 201, kind: 'complete', sessionId: 'session_1' }),
      'web push sent',
    );
    const json = JSON.parse(
      decryptPushPayloadForTest(ua.d, ua.rawPublic, Buffer.from(ua.keys.auth, 'base64url'), Buffer.from(sent[0]!.body)),
    );
    expect(json).toMatchObject({
      title: 'Smartbox AI •mark',
      body: 'Session Titel',
      tag: 'kimi-complete-session_1',
      url: '/sessions/session_1',
      kind: 'complete',
    });

    expect(await store.list()).toHaveLength(1);
    responder = () => ({ status: 410 });
    await notifier.notify({ sessionId: 'session_1', kind: 'question' });
    expect(await store.list()).toHaveLength(0);
  });

  it('swallows send failures and skips delivery while disabled', async () => {
    const broken = new PushNotifier({
      store,
      getVapid: async () => ({ ...generateVapidKeyPair(), subject: 'mailto:x@y.z' }),
      sessionTitle: async () => undefined,
      fetchImpl: (async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch,
    });
    await expect(broken.notify({ sessionId: 's', kind: 'approval' })).resolves.toBeUndefined();

    const disabled = new PushNotifier({
      store,
      getVapid: async () => {
        throw new Error('must not load vapid');
      },
      sessionTitle: async () => undefined,
      disabled: true,
    });
    await expect(disabled.notify({ sessionId: 's', kind: 'complete' })).resolves.toBeUndefined();
    expect(sent).toHaveLength(0);
  });

  it('builds per-subscription titles with fallbacks', () => {
    const sub = { id: 'x', endpoint: 'https://p', p256dh: 'k', auth: 'a', created_at: '', updated_at: '' };
    expect(buildPushPayload(sub, { sessionId: 's9', kind: 'question' }, undefined).title).toBe('Smartbox AI');
    expect(buildPushPayload(sub, { sessionId: 's9', kind: 'question' }, 'T').url).toBe('/sessions/s9');
  });
});

describe('server-v2 /api/v1/push routes', () => {
  async function api(path: string, init?: RequestInit): Promise<{ code: number; data?: Record<string, unknown>; msg: string }> {
    const headers: Record<string, string> = { ...sharedAuthHeaders() };
    if (init?.body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${sharedServer().base}/api/v1${path}`, {
      ...init,
      headers,
    } as never);
    return (await res.json()) as { code: number; data?: Record<string, unknown>; msg: string };
  }

  it('reads the vapid public key', async () => {
    const body = await api('/push/vapid-public-key');
    expect(body.code).toBe(0);
    expect(typeof body.data?.['public_key']).toBe('string');
    expect(((body.data?.['public_key'] ?? '') as string).length).toBeGreaterThan(40);
  });

  it('subscribes, upserts, and unsubscribes a push subscription', async () => {
    const ua = makeUa();
    const endpoint = `https://push.example/p/${randomBytes(4).toString('hex')}`;
    const first = await api('/push/subscriptions', {
      method: 'POST',
      body: JSON.stringify({ endpoint, keys: ua.keys, display_name: 'Smartbox AI •test' }),
    });
    expect(first.code).toBe(0);
    const id = first.data?.['subscription_id'] as string;
    expect(id).toMatch(/^push_/);

    const second = await api('/push/subscriptions', {
      method: 'POST',
      body: JSON.stringify({ endpoint, keys: ua.keys }),
    });
    expect(second.data?.['subscription_id']).toBe(id);

    const removed = await api(`/push/subscriptions/${id}`, { method: 'DELETE' });
    expect(removed).toMatchObject({ code: 0 });

    const again = await api(`/push/subscriptions/${id}`, { method: 'DELETE' });
    expect(again.code).toBe(40424);
  });

  it('rejects non-https endpoints', async () => {
    const body = await api('/push/subscriptions', {
      method: 'POST',
      body: JSON.stringify({ endpoint: 'http://push.example/p/x', keys: makeUa().keys }),
    });
    expect(body.code).toBe(40001);
  });
});
