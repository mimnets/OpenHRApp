// Web Push: VAPID sign-in (RFC 8292) and message encryption (RFC 8291, aes128gcm).
// The push service sees only encrypted text; the browser decrypts it before the service worker.

export interface PushSubscription {
  id?: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushPayload { title: string; body: string; url?: string; icon?: string; tag?: string }

const SEND_TIMEOUT_MS = 10_000;

// Keep in step with push_subscriptions_endpoint_check in migration 0063.
const PUSH_HOSTS = /^(fcm\.googleapis\.com|android\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/;

/** True for an https address of a known push service, without a port or login. */
export function isPushEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && PUSH_HOSTS.test(url.hostname);
  } catch {
    return false;
  }
}

export const fromBase64Url = (text: string): Uint8Array =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/').replace(/=/g, '')), (c) => c.charCodeAt(0));

export const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

const utf8 = (text: string) => new TextEncoder().encode(text);

function join(...parts: Uint8Array[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
}

async function hkdf(salt: Uint8Array, secret: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}

/** Encrypts a message for one subscription. `fixed` exists only to test against RFC 8291. */
export async function encryptPayload(
  text: string,
  sub: Pick<PushSubscription, 'p256dh' | 'auth'>,
  fixed?: { keys: CryptoKeyPair; salt: Uint8Array },
): Promise<Uint8Array> {
  const curve = { name: 'ECDH', namedCurve: 'P-256' };
  const browserKey = fromBase64Url(sub.p256dh);
  const keys = fixed?.keys ?? await crypto.subtle.generateKey(curve, true, ['deriveBits']) as CryptoKeyPair;
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const serverKey = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));

  const shared = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: await crypto.subtle.importKey('raw', browserKey, curve, false, []) },
    keys.privateKey, 256,
  ));
  const secret = await hkdf(fromBase64Url(sub.auth), shared, join(utf8('WebPush: info\0'), browserKey, serverKey), 32);
  const contentKey = await hkdf(salt, secret, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, secret, utf8('Content-Encoding: nonce\0'), 12);

  const aes = await crypto.subtle.importKey('raw', contentKey, 'AES-GCM', false, ['encrypt']);
  // The byte 2 marks the last (and only) record.
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, join(utf8(text), new Uint8Array([2]))));
  // Header: salt, record size 4096, key length, key.
  return join(salt, new Uint8Array([0, 0, 16, 0, serverKey.length]), serverKey, cipher);
}

async function vapidToken(endpoint: string, publicKey: string, privateKey: string, subject: string): Promise<string> {
  const part = (value: unknown) => toBase64Url(utf8(JSON.stringify(value)));
  const signingInput = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({
    aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject,
  })}`;
  const pub = fromBase64Url(publicKey); // 0x04, X (32 bytes), Y (32 bytes)
  const key = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC', crv: 'P-256', ext: true,
      x: toBase64Url(pub.slice(1, 33)), y: toBase64Url(pub.slice(33, 65)),
      d: toBase64Url(fromBase64Url(privateKey)),
    },
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
  );
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(signingInput));
  return `${signingInput}.${toBase64Url(new Uint8Array(signature))}`;
}

/** Sends one message. Never throws: one bad subscription must not stop the others. */
export async function sendWebPush(
  sub: PushSubscription,
  payload: PushPayload,
  vapidPublicKey: string,
  vapidPrivateKey: string,
  vapidSubject: string,
): Promise<{ ok: boolean; status: number }> {
  try {
    if (!isPushEndpoint(sub.endpoint)) return { ok: false, status: 0 };
    // The service worker (sw.ts) expects { title, body, url, icon, tag }.
    const body = await encryptPayload(JSON.stringify({
      title: payload.title,
      body: payload.body,
      url: payload.url ?? '/dashboard',
      icon: payload.icon ?? '/img/icon-192.png',
      tag: payload.tag ?? 'openhr-broadcast',
    }), sub);
    const token = await vapidToken(sub.endpoint, vapidPublicKey, vapidPrivateKey, vapidSubject);
    const response = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `vapid t=${token},k=${vapidPublicKey.replace(/=/g, '')}`,
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'aes128gcm',
        'TTL': '86400',
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    await response.body?.cancel();
    console.log(`[push-send] status=${response.status} host=${new URL(sub.endpoint).host}`);
    return { ok: response.ok, status: response.status };
  } catch (e) {
    console.error('[push-send] failed:', e instanceof Error ? e.message : e);
    return { ok: false, status: 0 };
  }
}
