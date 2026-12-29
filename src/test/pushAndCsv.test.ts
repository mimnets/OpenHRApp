import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { encryptPayload, fromBase64Url, isPushEndpoint, toBase64Url } from '../../supabase/functions/_shared/webPush';
import { csvCell, csvLink } from '../utils/csv';

const db = vi.hoisted(() => ({ subs: [] as any[], broadcasts: [] as any[], deleted: [] as string[] }));
vi.mock('https://esm.sh/@supabase/supabase-js@2', () => ({
  createClient: () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'boss' } }, error: null }) },
    from: (table: string) => {
      const q: any = {
        select: () => q, eq: (_: string, v: string) => { q.value = v; return q; }, in: () => q,
        delete: () => { q.gone = true; return q; },
        insert: (row: any) => { db.broadcasts.push(row); return q; },
        maybeSingle: async () => ({ data: { id: 'boss', role: 'SUPER_ADMIN', name: 'Boss' } }),
        single: async () => ({ data: { id: 'b1' } }),
        then: (done: any) => { if (q.gone) db.deleted.push(q.value); return Promise.resolve({ data: table === 'push_subscriptions' ? db.subs : [] }).then(done); },
      };
      return q;
    },
  }),
}));

// The example of RFC 8291, appendix A.
const RFC = {
  text: 'When I grow up, I want to be a watermelon',
  serverPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  serverPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

describe('push messages', () => {
  it('are encrypted as in the RFC 8291 example', async () => {
    const curve = { name: 'ECDH', namedCurve: 'P-256' };
    const pub = fromBase64Url(RFC.serverPublic);
    const jwk = { kty: 'EC', crv: 'P-256', x: toBase64Url(pub.slice(1, 33)), y: toBase64Url(pub.slice(33)) };
    const keys = {
      publicKey: await crypto.subtle.importKey('raw', pub, curve, true, []),
      privateKey: await crypto.subtle.importKey('jwk', { ...jwk, d: RFC.serverPrivate }, curve, true, ['deriveBits']),
    } as CryptoKeyPair;
    expect(toBase64Url(await encryptPayload(RFC.text, RFC, { keys, salt: fromBase64Url(RFC.salt) }))).toBe(RFC.body);
  });

  it.each([
    ['https://fcm.googleapis.com/fcm/send/a', true],
    ['https://updates.push.services.mozilla.com/wpush/v2/a', true],
    ['https://web.push.apple.com/a', true],
    ['https://wns2-par02p.notify.windows.com/w/?token=a', true],
    ['x', false],
    ['http://fcm.googleapis.com/a', false],
    ['http://supabase-meta:8080/', false],
    ['https://fcm.googleapis.com.evil.com/a', false],
    ['https://fcm.googleapis.com@evil.com/a', false],
    ['https://fcm.googleapis.com:8443/a', false],
  ])('address %s allowed: %s', (endpoint, allowed) => {
    expect(isPushEndpoint(endpoint)).toBe(allowed);
  });

  it('the database accepts the same hosts', () => {
    const hosts = /PUSH_HOSTS = \/\^(.+)\$\/;/.exec(readFileSync('supabase/functions/_shared/webPush.ts', 'utf8'))![1];
    const sql = readFileSync('supabase/migrations/0063_push_ai_reports_and_audit_actor.sql', 'utf8');
    expect(sql.split(`'^https://${hosts}/'`).length).toBe(3);
  });
});

describe('admin-send-push', () => {
  let handler: (req: Request) => Promise<Response>;
  let vapid: { publicKey: string; privateKey: string };
  beforeAll(async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']) as CryptoKeyPair;
    vapid = {
      publicKey: toBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
      privateKey: (await crypto.subtle.exportKey('jwk', pair.privateKey)).d!,
    };
    const env: Record<string, string> = {
      SUPABASE_URL: 'http://db', SUPABASE_ANON_KEY: 'a', SUPABASE_SERVICE_ROLE_KEY: 's',
      VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'mailto:a@b.co',
    };
    vi.stubGlobal('Deno', { env: { get: (k: string) => env[k] }, serve: (h: any) => { handler = h; } });
    const name = 'admin-send-push';
    await import(`../../supabase/functions/${name}/index.ts`);
  });
  beforeEach(() => { Object.assign(db, { subs: [], broadcasts: [], deleted: [] }); });

  const sub = (endpoint: string, extra = {}) => ({ user_id: 'u', endpoint, p256dh: RFC.p256dh, auth: RFC.auth, ...extra });
  const send = async () => (await handler(new Request('http://x', {
    method: 'POST', headers: { Authorization: 'Bearer t' },
    body: JSON.stringify({ title: 'Secret title', body: 'Secret text', targetType: 'ALL' }),
  }))).json();

  it('reaches good subscriptions although others are broken, and sends no readable text', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: url.endsWith('gone') ? 410 : 201 });
    });
    db.subs = [
      sub('x'), sub('http://supabase-meta:8080/'),
      sub('https://fcm.googleapis.com/badkey', { p256dh: 'AAAA' }),
      sub('https://fcm.googleapis.com/gone'), sub('https://fcm.googleapis.com/good'),
    ];
    const result = await send();
    expect(result).toMatchObject({ success: true, recipientCount: 3, deliveredCount: 1, failedCount: 2, staleCleaned: 1 });
    expect(calls.map(c => c.url).sort()).toEqual(['https://fcm.googleapis.com/gone', 'https://fcm.googleapis.com/good']);
    expect(db.deleted).toEqual(['https://fcm.googleapis.com/gone']);
    expect(db.broadcasts).toHaveLength(1);
    for (const { init } of calls) {
      expect(init.redirect).toBe('error');
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect((init.headers as any)['Content-Encoding']).toBe('aes128gcm');
      expect(new TextDecoder().decode(init.body as Uint8Array)).not.toContain('Secret');
    }
  });
});

describe('CSV export', () => {
  it.each([
    ['=HYPERLINK("http://x","y")', `"'=HYPERLINK(""http://x"",""y"")"`],
    ['+1+cmd', `"'+1+cmd"`], ['@SUM(A1)', `"'@SUM(A1)"`], ['-2+3', `"'-2+3"`], [' =1+1', `"' =1+1"`], ['\t=1', `"'\t=1"`],
    [-73.98, '"-73.98"'], ['+8801700000000', '"+8801700000000"'], ['Late, "sorry"', '"Late, ""sorry"""'], [undefined, '""'],
  ])('writes %s safely', (value, cell) => {
    expect(csvCell(value)).toBe(cell);
  });
  it('keeps rows after a # sign', () => {
    expect(decodeURIComponent(csvLink('a#b\nc').split(',')[1])).toBe('\uFEFFa#b\nc');
    expect(csvLink('a#b')).not.toContain('#');
  });
});
