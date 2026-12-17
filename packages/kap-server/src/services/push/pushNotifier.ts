import { sendPush, type VapidIdentity } from './pushCrypto';
import type { PushSubscriptionRecord, PushSubscriptionStore } from './subscriptionStore';

export type PushEventKind = 'complete' | 'question' | 'approval';

export interface PushEvent {
  readonly sessionId: string;
  readonly kind: PushEventKind;
}

export interface PushNotifierLogger {
  info?(obj: unknown, msg: string): void;
  warn(obj: unknown, msg: string): void;
}

export interface PushNotifierOptions {
  readonly store: PushSubscriptionStore;
  readonly getVapid: () => Promise<VapidIdentity>;
  readonly sessionTitle: (sessionId: string) => Promise<string | undefined>;
  readonly logger?: PushNotifierLogger;
  readonly fetchImpl?: typeof fetch;
  readonly ttlSeconds?: number;
  readonly disabled?: boolean;
}

export interface PushPayload {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  readonly url: string;
  readonly session_id: string;
  readonly kind: PushEventKind;
}

export function buildPushPayload(sub: PushSubscriptionRecord, event: PushEvent, sessionTitle: string | undefined): PushPayload {
  return {
    title: sub.display_name ?? 'Smartbox AI',
    body: (sessionTitle ?? event.sessionId).slice(0, 120),
    tag: `kimi-${event.kind}-${event.sessionId}`,
    url: `/sessions/${encodeURIComponent(event.sessionId)}`,
    session_id: event.sessionId,
    kind: event.kind,
  };
}

export class PushNotifier {
  private vapid: Promise<VapidIdentity> | undefined;

  constructor(private readonly opts: PushNotifierOptions) {}

  notify(event: PushEvent): Promise<void> {
    return this.deliver(event).catch((error: unknown) => {
      this.opts.logger?.warn({ sessionId: event.sessionId, err: error }, 'web push delivery failed');
    });
  }

  private async deliver(event: PushEvent): Promise<void> {
    if (this.opts.disabled === true) {
      return;
    }
    const subscriptions = await this.opts.store.list();
    if (subscriptions.length === 0) {
      return;
    }
    const vapid = await this.vapidKeys();
    let sessionTitle: string | undefined;
    try {
      sessionTitle = await this.opts.sessionTitle(event.sessionId);
    } catch (error) {
      this.opts.logger?.warn({ sessionId: event.sessionId, err: error }, 'web push session title lookup failed');
    }
    await Promise.all(subscriptions.map(async (sub) => {
      const payload = buildPushPayload(sub, event, sessionTitle);
      try {
        const result = await sendPush(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload,
          vapid,
          { fetchImpl: this.opts.fetchImpl, ttlSeconds: this.opts.ttlSeconds },
        );
        this.opts.logger?.info?.(
          { sessionId: event.sessionId, kind: event.kind, endpointHost: safeHost(sub.endpoint), status: result.status },
          'web push sent',
        );
        if (result.status === 404 || result.status === 410) {
          await this.opts.store.removeByEndpoint(sub.endpoint);
        }
      } catch (error) {
        this.opts.logger?.warn({ endpointHost: safeHost(sub.endpoint), err: error }, 'web push send failed');
      }
    }));
  }

  private vapidKeys(): Promise<VapidIdentity> {
    this.vapid ??= this.opts.getVapid().catch((error: unknown) => {
      this.vapid = undefined;
      throw error;
    });
    return this.vapid;
  }
}

function safeHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return 'invalid';
  }
}
