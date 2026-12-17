import { errEnvelope, okEnvelope } from '../envelope';
import { defineRoute } from '../middleware/defineRoute';
import { ErrorCode } from '../protocol/error-codes';
import {
  pushSubscriptionParamSchema,
  pushVapidPublicKeyResponseSchema,
  subscribePushRequestSchema,
  subscribePushResponseSchema,
  unsubscribePushResponseSchema,
} from '../protocol/rest-push';
import type { VapidIdentity } from '../services/push/pushCrypto';
import type { PushSubscriptionStore } from '../services/push/subscriptionStore';

type Handler = (
  req: { id: string; body: unknown; params: unknown },
  reply: { send(payload: unknown): unknown },
) => Promise<void> | void;

interface RouteOptions {
  preHandler: unknown[];
  schema?: Record<string, unknown>;
}

interface PushRouteHost {
  get(path: string, options: RouteOptions, handler: Handler): unknown;
  post(path: string, options: RouteOptions, handler: Handler): unknown;
  delete(path: string, options: RouteOptions, handler: Handler): unknown;
}

export interface PushRouteOptions {
  readonly store: PushSubscriptionStore;
  readonly getVapid: () => Promise<VapidIdentity>;
}

export function registerPushRoutes(app: PushRouteHost, opts: PushRouteOptions): void {
  const vapidRoute = defineRoute(
    {
      method: 'GET',
      path: '/push/vapid-public-key',
      success: { data: pushVapidPublicKeyResponseSchema },
      description: 'Read the VAPID public key clients must use for pushManager.subscribe',
      tags: ['push'],
      operationId: 'getPushVapidPublicKey',
    },
    async (req, reply) => {
      try {
        const vapid = await opts.getVapid();
        reply.send(okEnvelope({ public_key: vapid.publicKey }, req.id));
      } catch (error) {
        reply.send(
          errEnvelope(
            ErrorCode.PERSISTENCE_FAILURE,
            `vapid keys unavailable: ${error instanceof Error ? error.message : String(error)}`,
            req.id,
          ),
        );
      }
    },
  );
  app.get(vapidRoute.path, vapidRoute.options, vapidRoute.handler as Handler);

  const subscribeRoute = defineRoute(
    {
      method: 'POST',
      path: '/push/subscriptions',
      body: subscribePushRequestSchema,
      success: { data: subscribePushResponseSchema },
      errors: {
        [ErrorCode.VALIDATION_FAILED]: {},
        [ErrorCode.PERSISTENCE_FAILURE]: {},
      },
      description:
        'Store or refresh a Web Push subscription; re-subscribing the same endpoint updates keys and display_name',
      tags: ['push'],
      operationId: 'subscribePush',
    },
    async (req, reply) => {
      const result = await opts.store.add({
        endpoint: req.body.endpoint,
        p256dh: req.body.keys.p256dh,
        auth: req.body.keys.auth,
        display_name: req.body.display_name,
      });
      reply.send(okEnvelope({ subscription_id: result.id }, req.id));
    },
  );
  app.post(subscribeRoute.path, subscribeRoute.options, subscribeRoute.handler as Handler);

  const unsubscribeRoute = defineRoute(
    {
      method: 'DELETE',
      path: '/push/subscriptions/{subscription_id}',
      params: pushSubscriptionParamSchema,
      success: { data: unsubscribePushResponseSchema },
      errors: { [ErrorCode.PUSH_SUBSCRIPTION_NOT_FOUND]: {} },
      description: 'Remove a stored Web Push subscription',
      tags: ['push'],
      operationId: 'unsubscribePush',
    },
    async (req, reply) => {
      const removed = await opts.store.remove(req.params.subscription_id);
      if (!removed) {
        reply.send(errEnvelope(ErrorCode.PUSH_SUBSCRIPTION_NOT_FOUND, 'subscription not found', req.id));
        return;
      }
      reply.send(okEnvelope({ removed: true }, req.id));
    },
  );
  app.delete(unsubscribeRoute.path, unsubscribeRoute.options, unsubscribeRoute.handler as Handler);
}
