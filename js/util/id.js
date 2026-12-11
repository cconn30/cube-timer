// Solve ids: base36 timestamp + 10 random base36 characters, e.g. "mi5q2k1c-3f9x0a7b2k".
// Unique across devices without coordination; roughly time-ordered.
const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

export function newId(now = Date.now()) {
  const bytes = new Uint8Array(10);
  globalThis.crypto.getRandomValues(bytes);
  let rand = '';
  for (const b of bytes) rand += ALPHABET[b % 36];
  return `${now.toString(36)}-${rand}`;
}
