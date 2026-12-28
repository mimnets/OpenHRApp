import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * Guards what the self-hosted stack publishes. Studio, pg-meta and the Kong Admin API have no
 * login, so publishing one of them hands over the database.
 */
const compose = readFileSync('docker-compose.yml', 'utf8');
const kong = readFileSync('volumes/kong.yml', 'utf8');

describe('self-hosted Docker stack', () => {
  it('publishes only the frontend and the API gateway on all interfaces', () => {
    const published = [...compose.matchAll(/^\s*- "((?:[\d.]+:)?\d+:\d+)"/gm)].map(m => m[1]);
    expect(published.filter(p => !p.startsWith('127.0.0.1:')).sort()).toEqual(['3000:3000', '8000:8000']);
    expect(published).toContain('127.0.0.1:3001:3000');
  });
  it('keeps the Kong Admin API inside its container', () => {
    expect(compose).toMatch(/KONG_ADMIN_LISTEN: "127\.0\.0\.1:8001"/);
  });
  it('routes only the public APIs through Kong', () => {
    const paths = [...kong.matchAll(/^\s*- (\/\S*)/gm)].map(m => m[1]);
    expect([...new Set(paths)].sort()).toEqual(
      ['/auth/v1', '/functions/v1', '/realtime/v1', '/rest/v1', '/storage/v1']);
  });
});
