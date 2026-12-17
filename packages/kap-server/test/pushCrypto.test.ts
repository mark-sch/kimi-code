import {
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  verify as cryptoVerify,
} from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  buildVapidAuthorization,
  decryptPushPayloadForTest,
  encryptPushPayload,
  generateVapidKeyPair,
  sendPush,
} from '../src/services/push/pushCrypto';

function makeUaSubscription() {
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
    authSecret: rawPublic,
  };
}

describe('pushCrypto', () => {
  it('round-trips an aes128gcm payload the way a browser UA would', () => {
    const ua = makeUaSubscription();
    const payload = JSON.stringify({ title: 'Smartbox AI •mark', body: 'Plan ändern?', n: 42 });
    const encrypted = encryptPushPayload(ua.keys, payload);

    expect(encrypted.body[20]).toBe(65);
    expect(encrypted.dh).toBe(encrypted.body.subarray(21, 86).toString('base64url'));

    const decrypted = decryptPushPayloadForTest(
      ua.d,
      ua.rawPublic,
      Buffer.from(ua.keys.auth, 'base64url'),
      encrypted.body,
    );
    expect(decrypted).toBe(payload);
  });

  it('rejects payloads beyond one record', () => {
    const ua = makeUaSubscription();
    expect(() => encryptPushPayload(ua.keys, 'x'.repeat(20_000))).toThrowError();
  });

  it('rejects malformed p256dh', () => {
    expect(() => encryptPushPayload({ p256dh: 'short', auth: 'alsoshort1234' }, '{}')).toThrowError();
  });

  it('signs VAPID JWTs the push service can verify with the public key', () => {
    const keys = generateVapidKeyPair();
    const identity = { ...keys, subject: 'mailto:smartbox@think5.de' };
    const { authorization } = buildVapidAuthorization(
      'https://fcm.googleapis.com/fcm/send/abc123',
      identity,
    );

    expect(authorization).toMatch(/^vapid t=.+\.[^.]+\..+, k=/);
    const match = /^vapid t=([^.]+\.[^.]+\.[^.]+), k=(\S+)$/.exec(authorization);
    expect(match).not.toBeNull();
    const kPart = match![2]!;
    expect(kPart).toBe(keys.publicKey);

    const parts = match![1]!.split('.');
    const headerB64u = parts[0];
    const claimsB64u = parts[1];
    const signatureB64u = parts[2];
    expect(headerB64u).toBeDefined();
    expect(claimsB64u).toBeDefined();
    expect(signatureB64u).toBeDefined();
    const claims = JSON.parse(Buffer.from(claimsB64u!, 'base64url').toString('utf8'));
    expect(claims.aud).toBe('https://fcm.googleapis.com');
    expect(claims.sub).toBe('mailto:smartbox@think5.de');
    expect(claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));

    const raw = Buffer.from(keys.publicKey, 'base64url');
    const publicObject = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: raw.subarray(1, 33).toString('base64url'),
        y: raw.subarray(33, 65).toString('base64url'),
      },
      format: 'jwk',
    });
    const valid = cryptoVerify(
      'sha256',
      Buffer.from(`${headerB64u}.${claimsB64u}`, 'utf8'),
      { key: publicObject, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signatureB64u!, 'base64url'),
    );
    expect(valid).toBe(true);
  });

  it('sends the push POST with RFC headers via fetch', async () => {
    const ua = makeUaSubscription();
    const keys = generateVapidKeyPair();
    const captured: { url?: string; init?: RequestInit } = {};
    const fetchImpl = (async (url: string, init: RequestInit) => {
      captured.url = url;
      captured.init = init;
      return new Response('', { status: 201, headers: { location: 'https://example.invalid/m/1' } });
    }) as unknown as typeof fetch;

    const result = await sendPush(
      { endpoint: ua.rawPublic.length ? 'https://push.example/p/abc' : '', keys: ua.keys },
      { kind: 'complete' },
      { ...keys, subject: 'mailto:x@y.z' },
      { fetchImpl, ttlSeconds: 90 },
    );

    expect(result).toEqual({ status: 201, location: 'https://example.invalid/m/1' });
    expect(captured.url).toBe('https://push.example/p/abc');
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers['TTL']).toBe('90');
    expect(headers['Content-Encoding']).toBe('aes128gcm');
    expect(headers['Authorization']).toMatch(/^vapid t=/);
    expect(headers['Crypto-Key']).toContain('dh="');
    expect((captured.init?.body as Uint8Array).byteLength).toBeGreaterThan(82);
  });
});
