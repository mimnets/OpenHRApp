// Rules for text that ends up in platform email.
//
// Organization and people's names are free text written by customers, and every message leaves
// from our own domain. So names are cleaned and escaped, and text written by a model may contain
// only simple tags and links to our own site.
//
// No Deno APIs here, so the rules can be unit tested (src/test/emailSafety.test.ts).

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** One line of plain text without web addresses, for subjects and prompts. Not HTML-escaped. */
export function cleanName(value: unknown, fallback = '', max = 80): string {
  const text = String(value ?? '')
    // deno-lint-ignore no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\b(?:https?:\/\/|www\.)\S*/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(text).slice(0, max).join('').trim() || fallback;
}

/** A cleaned name that is safe inside HTML. */
export function htmlName(value: unknown, fallback = '', max = 80): string {
  return escapeHtml(cleanName(value, fallback, max));
}

/** Fills {{var}} placeholders. Unknown names become empty. Set html for a body, not a subject. */
export function fillTemplate(template: string, vars: Record<string, string>, opts: { html: boolean }): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) => {
    const value = vars[key] ?? '';
    return opts.html ? escapeHtml(value) : value;
  });
}

const PLAIN_TAGS = new Set(['p', 'strong', 'em', 'ul', 'ol', 'li', 'h2', 'blockquote', 'br']);
const BUTTONS = new Set(['teal', 'blue', 'green', 'amber', 'rose', 'slate']);

/**
 * Rebuilds HTML written by a model from an allowlist. Tags lose their attributes, and a link
 * survives only when it points to the same site as siteUrl.
 */
export function sanitizeModelHtml(html: string, siteUrl: string): string {
  const site = new URL(siteUrl).origin;
  const openLinks: boolean[] = [];

  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|title|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(\/?)([a-zA-Z][\w-]*)([^>]*)>|[<>]/g, (whole, slash?: string, name?: string, attrs?: string) => {
      if (!name) return whole === '<' ? '&lt;' : '&gt;';
      const tag = name.toLowerCase();
      if (PLAIN_TAGS.has(tag)) return tag === 'br' ? '<br>' : `<${slash}${tag}>`;
      if (tag !== 'a') return '';

      if (slash) return openLinks.pop() ? '</a>' : '';
      const href = /\bhref\s*=\s*["']([^"']*)["']/i.exec(attrs ?? '')?.[1] ?? '';
      let url: URL | null = null;
      try { url = new URL(href.replace(/&amp;/g, '&')); } catch { /* not an absolute address */ }
      const ok = url?.origin === site;
      openLinks.push(ok);
      if (!ok) return '';
      const btn = /\bdata-btn\s*=\s*["']([^"']*)["']/i.exec(attrs ?? '')?.[1]?.toLowerCase();
      const button = btn === undefined ? '' : ` data-btn="${BUTTONS.has(btn) ? btn : 'teal'}"`;
      return `<a href="${escapeHtml(url!.href)}"${button}>`;
    });
}

/**
 * Claims an event, so that each notification goes out once. Returns 'duplicate' when it was
 * already sent, 'limited' when the caller made too many of this kind in the last hour, and 'error' when the
 * ledger cannot be used. Send only on 'ok'.
 */
export async function claimEmailEvent(
  // deno-lint-ignore no-explicit-any
  adminClient: any,
  event: {
    kind: string; id: string; organizationId: string | null; callerId: string; maxPerHour: number;
    /** Count the whole organization together instead of each caller. */
    perOrganization?: boolean;
  },
):Promise<{ result: 'ok' | 'duplicate' | 'limited' | 'error'; key: string }> {
  const key = `${event.kind}:${event.id}`;
  const since = new Date(Date.now() - 3_600_000).toISOString();
  const [column, value] = event.perOrganization && event.organizationId
    ? ['organization_id', event.organizationId]
    : ['caller_id', event.callerId];
  const { count, error: countErr } = await adminClient
    .from('email_events')
    .select('event_key', { count: 'exact', head: true })
    .eq(column, value)
    .like('event_key', `${event.kind}:%`)
    .gte('created', since);
  if (countErr || count === null) return { result: 'error', key };
  if (count >= event.maxPerHour) return { result: 'limited', key };

  const { error } = await adminClient.from('email_events').insert({
    event_key: key,
    organization_id: event.organizationId,
    caller_id: event.callerId,
  });
  if (!error) return { result: 'ok', key };
  return { result: error.code === '23505' ? 'duplicate' : 'error', key };
}

/** Gives a claim back when nothing was sent, so that a retry can work. */
// deno-lint-ignore no-explicit-any
export async function releaseEmailEvent(adminClient: any, key: string): Promise<void> {
  await adminClient.from('email_events').delete().eq('event_key', key);
}
