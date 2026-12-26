import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// node-server.ts starts listening on import, so the setting is checked in its source (#76).
describe('node-server keep-alive', () => {
  it('outlives the gateway idle pool of 60 s', () => {
    const match = /server\.keepAliveTimeout = ([\d_]+);/.exec(readFileSync('src/node-server.ts', 'utf8'));
    expect(Number(match?.[1].replaceAll('_', ''))).toBeGreaterThanOrEqual(120_000);
  });
});
