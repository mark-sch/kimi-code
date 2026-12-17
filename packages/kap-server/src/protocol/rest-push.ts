import { z } from 'zod';

export const pushSubscriptionKeysSchema = z.object({
  p256dh: z.string().min(43).max(128),
  auth: z.string().min(8).max(64),
});
export type PushSubscriptionKeysDto = z.infer<typeof pushSubscriptionKeysSchema>;

export const subscribePushRequestSchema = z.object({
  endpoint: z
    .string()
    .min(1)
    .max(2048)
    .regex(/^https:\/\//, 'endpoint must be an https:// URL'),
  keys: pushSubscriptionKeysSchema,
  display_name: z.string().min(1).max(120).optional(),
});
export type SubscribePushRequest = z.infer<typeof subscribePushRequestSchema>;

export const subscribePushResponseSchema = z.object({
  subscription_id: z.string().min(1),
});
export type SubscribePushResponse = z.infer<typeof subscribePushResponseSchema>;

export const pushVapidPublicKeyResponseSchema = z.object({
  public_key: z.string().min(1),
});
export type PushVapidPublicKeyResponse = z.infer<typeof pushVapidPublicKeyResponseSchema>;

export const pushSubscriptionParamSchema = z.object({
  subscription_id: z.string().min(1).max(128),
});
export type PushSubscriptionParam = z.infer<typeof pushSubscriptionParamSchema>;

export const unsubscribePushResponseSchema = z.object({
  removed: z.boolean(),
});
export type UnsubscribePushResponse = z.infer<typeof unsubscribePushResponseSchema>;
