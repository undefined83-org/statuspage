import { createHmac } from 'node:crypto';
import { tokenPrefix, type TokenPurpose } from '../../core/src/notify.ts';
export function mint(
  key: Buffer | string,
  purpose: TokenPurpose,
  subscriberId: string,
  material: string,
): string {
  const mac = createHmac('sha256', key);
  for (const part of [
    Buffer.from('status-page/subscriber-token/v1'),
    Buffer.from(tokenPrefix(purpose)),
    Buffer.from(subscriberId.replaceAll('-', ''), 'hex'),
    Buffer.from(material),
  ]) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(part.length));
    mac.update(length);
    mac.update(part);
  }
  return tokenPrefix(purpose) + mac.digest('base64url');
}
export const unsubscribe = (key: Buffer | string, id: string): string =>
  mint(key, 'unsubscribe', id, '');
export const confirm = (
  key: Buffer | string,
  id: string,
  eventKey: string,
): string => mint(key, 'confirm', id, eventKey);
