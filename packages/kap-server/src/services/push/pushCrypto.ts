import {
  createDecipheriv,
  createCipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto';

export interface VapidKeyPair {
  readonly publicKey: string;
  readonly privateKey: string;
}

export interface VapidIdentity extends VapidKeyPair {
  readonly subject: string;
}

export interface PushSubscriptionKeys {
  readonly p256dh: string;
  readonly auth: string;
}

export interface EncryptedPushPayload {
  readonly body: Buffer;
  readonly dh: string;
}

const RECORD_SIZE = 4096;
const MAX_PAYLOAD_BYTES = RECORD_SIZE - 17 - 84;
const JWT_LIFETIME_SEC = 12 * 3600;
const UNSCOMPRESSED_POINT_LEN = 65;

function b64uToBuffer(value: string): Buffer {
  const buf = Buffer.from(value, 'base64url');
  if (buf.length === 0) {
    throw new Error('invalid base64url value');
  }
  return buf;
}

interface EcJwk {
  [key: string]: unknown;
  kty: string;
  crv: string;
  x: string;
  y: string;
  d?: string;
}

function jwkFromRawPublic(raw: Buffer): EcJwk {
  return {
    kty: 'EC',
    crv: 'P-256',
    x: raw.subarray(1, 33).toString('base64url'),
    y: raw.subarray(33, 65).toString('base64url'),
  };
}

function publicKeyFromRaw(raw: Buffer): KeyObject {
  if (raw.length !== UNSCOMPRESSED_POINT_LEN || raw[0] !== 0x04) {
    throw new Error('expected an uncompressed P-256 public point');
  }
  return createPublicKey({ key: jwkFromRawPublic(raw), format: 'jwk' });
}

function rawPublicFromKeyObject(key: KeyObject): Buffer {
  const jwk = key.export({ format: 'jwk' }) as { x: string; y: string };
  return Buffer.concat([Buffer.from([0x04]), b64uToBuffer(jwk.x), b64uToBuffer(jwk.y)]);
}

function hkdfExpand(prk: Buffer, info: Buffer, length: number): Buffer {
  const blocks: Buffer[] = [];
  let block = Buffer.alloc(0);
  let produced = 0;
  for (let counter = 1; produced < length; counter += 1) {
    block = createHmac('sha256', prk)
      .update(Buffer.concat([block, info, Buffer.from([counter])]))
      .digest();
    blocks.push(block);
    produced += block.length;
  }
  return Buffer.concat(blocks).subarray(0, length);
}

function hkdfExtract(salt: Buffer, ikm: Buffer): Buffer {
  return createHmac('sha256', salt).update(ikm).digest();
}

function webpushContext(uaPublic: Buffer, asPublic: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from('WebPush: info', 'utf8'),
    Buffer.from([0]),
    uaPublic,
    asPublic,
  ]);
}

function deriveKeys(
  sharedSecret: Buffer,
  authSecret: Buffer,
  uaPublic: Buffer,
  asPublic: Buffer,
): { cek: Buffer; nonce: Buffer } {
  const keyBlock = hkdfExpand(
    hkdfExtract(authSecret, sharedSecret),
    webpushContext(uaPublic, asPublic),
    32,
  );
  const prk = hkdfExtract(Buffer.alloc(32), keyBlock);
  return {
    cek: hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16),
    nonce: hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12),
  };
}

export function generateVapidKeyPair(): VapidKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    publicKey: rawPublicFromKeyObject(publicKey).toString('base64url'),
    privateKey: (privateKey.export({ format: 'jwk' }) as { d: string }).d,
  };
}

function vapidPrivateJwk(keys: VapidKeyPair): EcJwk {
  const raw = b64uToBuffer(keys.publicKey);
  return { ...jwkFromRawPublic(raw), d: keys.privateKey };
}

export interface VapidAuthorization {
  readonly authorization: string;
}

export function buildVapidAuthorization(
  endpoint: string,
  identity: VapidIdentity,
  nowMs: number = Date.now(),
): VapidAuthorization {
  const aud = new URL(endpoint).origin;
  const issuedAt = Math.floor(nowMs / 1000);
  const header = Buffer.from(JSON.stringify({ typ: 'JOSE', alg: 'ES256' })).toString('base64url');
  const claims = Buffer.from(
    JSON.stringify({ aud, exp: issuedAt + JWT_LIFETIME_SEC, sub: identity.subject }),
  ).toString('base64url');
  const signingInput = `${header}.${claims}`;
  const signature = cryptoSign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: createPrivateKey({ key: vapidPrivateJwk(identity), format: 'jwk' }),
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  return {
    authorization: `vapid t=${signingInput}.${signature}, k=${identity.publicKey}`,
  };
}

export function encryptPushPayload(keys: PushSubscriptionKeys, payload: string): EncryptedPushPayload {
  const payloadBytes = Buffer.from(payload, 'utf8');
  if (payloadBytes.length > MAX_PAYLOAD_BYTES) {
    throw new Error(`push payload exceeds ${MAX_PAYLOAD_BYTES} bytes`);
  }
  const uaPublic = b64uToBuffer(keys.p256dh);
  const authSecret = b64uToBuffer(keys.auth);

  const { privateKey: asPrivate, publicKey: asPublicKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  const asPublic = rawPublicFromKeyObject(asPublicKey);

  const shared = diffieHellman({ privateKey: asPrivate, publicKey: publicKeyFromRaw(uaPublic) });
  const { cek, nonce } = deriveKeys(shared, authSecret, uaPublic, asPublic);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  cipher.setAAD(Buffer.alloc(0));
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([payloadBytes, Buffer.from([0x02])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  const salt = randomBytes(16);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(RECORD_SIZE);
  const body = Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ciphertext]);
  return { body, dh: asPublic.toString('base64url') };
}

export function decryptPushPayloadForTest(
  uaPrivateD: string,
  uaPublicRaw: Buffer,
  authSecret: Buffer,
  body: Buffer,
): string {
  const idlen = body[20] ?? 0;
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);

  const uaPrivate = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: uaPrivateD,
      x: uaPublicRaw.subarray(1, 33).toString('base64url'),
      y: uaPublicRaw.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  });
  const shared = diffieHellman({ privateKey: uaPrivate, publicKey: publicKeyFromRaw(asPublic) });
  const { cek, nonce } = deriveKeys(shared, authSecret, uaPublicRaw, asPublic);

  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const padded = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  if (padded.length === 0 || padded[padded.length - 1] !== 0x02) {
    throw new Error('missing padding delimiter');
  }
  return padded.subarray(0, padded.length - 1).toString('utf8');
}

export interface SendPushOptions {
  readonly fetchImpl?: typeof fetch;
  readonly ttlSeconds?: number;
  readonly nowMs?: number;
}

export interface SendPushResult {
  readonly status: number;
  readonly location?: string;
}

export async function sendPush(
  subscription: { endpoint: string; keys: PushSubscriptionKeys },
  payload: unknown,
  vapid: VapidIdentity,
  options: SendPushOptions = {},
): Promise<SendPushResult> {
  const encrypted = encryptPushPayload(subscription.keys, JSON.stringify(payload));
  const { authorization } = buildVapidAuthorization(subscription.endpoint, vapid, options.nowMs);
  const fetchFn = options.fetchImpl ?? fetch;
  const response = await fetchFn(subscription.endpoint, {
    method: 'POST',
    headers: {
      TTL: String(options.ttlSeconds ?? 3600),
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      'Crypto-Key': `dh="${encrypted.dh}"; keyid="${encrypted.dh}"`,
      Authorization: authorization,
    },
    body: new Uint8Array(encrypted.body),
  });
  const location = response.headers.get('location');
  return { status: response.status, location: location === null ? undefined : location };
}
