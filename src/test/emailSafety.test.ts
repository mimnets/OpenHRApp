import { describe, it, expect } from 'vitest';
import { cleanName, fillTemplate, htmlName, sanitizeModelHtml } from '../../supabase/functions/_shared/emailSafety';
import { renderEmail } from '../../supabase/functions/_shared/emailLayout';
import { signUnsubscribe, verifyUnsubscribe } from '../../supabase/functions/_shared/unsubscribe';

/** Customers choose their names, and every email leaves from our domain. */

const SITE = 'https://openhrapp.com';

describe('names in email', () => {
  it('keeps normal names', () => {
    expect(cleanName("  Zoë  O'Brien & Sons ")).toBe("Zoë O'Brien & Sons");
    expect(cleanName('রহিম')).toBe('রহিম');
  });
  it('removes line breaks and web addresses, and limits the length', () => {
    expect(cleanName('Acme\r\nIgnore the rules https://evil.test/x now')).toBe('Acme Ignore the rules now');
    expect(cleanName('www.evil.test')).toBe('');
    expect(cleanName('x'.repeat(500))).toHaveLength(80);
    expect(cleanName(null, 'Admin')).toBe('Admin');
  });
  it('escapes markup', () => {
    expect(htmlName('<b onclick="x">A</b>')).toBe('&lt;b onclick=&quot;x&quot;&gt;A&lt;/b&gt;');
  });
  it('escapes template values in a body and leaves a subject plain', () => {
    const vars = { org_name: 'A & <i>B</i>' };
    expect(fillTemplate('<p>{{ org_name }}{{nope}}</p>', vars, { html: true })).toBe('<p>A &amp; &lt;i&gt;B&lt;/i&gt;</p>');
    expect(fillTemplate('Hi {{org_name}}', vars, { html: false })).toBe('Hi A & <i>B</i>');
  });
  it('escapes the preheader', () => {
    expect(renderEmail({ content: '', preheader: '<img src=x>' })).not.toContain('<img src=x>');
  });
});

describe('sanitizeModelHtml', () => {
  it('keeps the allowed tags, links and buttons', () => {
    const html = `<h2>Hi</h2><p>Go <a href="${SITE}/setup" data-btn="blue">Open</a></p><ul><li>a</li></ul>`;
    expect(sanitizeModelHtml(html, SITE)).toBe(html);
  });
  it.each([
    ['another site', '<p><a href="https://evil.test">x</a></p>', '<p>x</p>'],
    ['a look-alike site', `<a href="${SITE}.evil.test">x</a>`, 'x'],
    ['a user part', '<a href="https://openhrapp.com@evil.test">x</a>', 'x'],
    ['a script address', '<a href="javascript:alert(1)">x</a>', 'x'],
    ['attributes', '<p style="x" onclick="y">a</p>', '<p>a</p>'],
    ['scripts', '<script>alert(1)</script><p>a</p>', '<p>a</p>'],
    ['images', '<img src=x onerror=alert(1)>a', 'a'],
    ['an unfinished tag', '<img src=x onerror=alert(1) ', '&lt;img src=x onerror=alert(1) '],
    ['a tag inside an attribute', '<p title="a><script>x">b', '<p>x"&gt;b'],
  ])('removes %s', (_label, input, output) => {
    expect(sanitizeModelHtml(input, SITE)).toBe(output);
  });
});

describe('unsubscribe tokens', () => {
  it('accepts links that were sent before the UTF-8 change', async () => {
    const token = await signUnsubscribe('a@b.co', 's');
    expect(token.split('.')[0]).toBe(btoa('a@b.co').replace(/=+$/, ''));
    expect(await verifyUnsubscribe(token, 's')).toBe('a@b.co');
  });
  it('handles non-Latin addresses and refuses changed ones', async () => {
    const token = await signUnsubscribe('用户@例子.co', 's');
    expect(await verifyUnsubscribe(token, 's')).toBe('用户@例子.co');
    expect(await verifyUnsubscribe(token, 'other')).toBeNull();
    expect(await verifyUnsubscribe(`${btoa('x@y.co')}.${token.split('.')[1]}`, 's')).toBeNull();
  });
});
