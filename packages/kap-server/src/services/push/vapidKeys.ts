import { join } from 'node:path';

import { readPrivateFile, writePrivateFile } from '../auth/privateFiles';
import { generateVapidKeyPair, type VapidIdentity, type VapidKeyPair } from './pushCrypto';

export const VAPID_FILE_NAME = 'push-vapid.json';
export const VAPID_SUBJECT_ENV = 'KIMI_CODE_PUSH_VAPID_SUBJECT';
export const DEFAULT_VAPID_SUBJECT = 'mailto:smartbox@think5.de';

async function readStoredKeys(filePath: string): Promise<VapidKeyPair | undefined> {
  let raw: string;
  try {
    raw = (await readPrivateFile(filePath)).toString('utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<VapidKeyPair>;
    if (typeof parsed.publicKey === 'string' && typeof parsed.privateKey === 'string'
      && parsed.publicKey.length > 0 && parsed.privateKey.length > 0) {
      return { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function loadOrCreateVapidKeys(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<VapidIdentity> {
  const filePath = join(homeDir, VAPID_FILE_NAME);
  const subject = env[VAPID_SUBJECT_ENV]?.trim() || DEFAULT_VAPID_SUBJECT;
  const existing = await readStoredKeys(filePath);
  if (existing !== undefined) {
    return { ...existing, subject };
  }
  const generated = generateVapidKeyPair();
  await writePrivateFile(filePath, `${JSON.stringify(generated, null, 2)}\n`);
  return { ...generated, subject };
}
