// Produce a clean release directory from an already reviewed Git commit.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const revision = execFileSync('git', ['rev-parse', '--verify', 'HEAD']).toString().trim();
const paths = [
  '.dockerignore', '.env.example', '.gitignore', 'Dockerfile', 'docker-compose.yml',
  'README.md', 'LICENSE', 'package.json', 'package-lock.json', 'openapi.json',
  'admin', 'core', 'db', 'service', 'public', 'web', 'scripts', 'vendor/auth',
  'docs/src', 'docs/public', 'docs/astro.config.mjs', 'docs/tsconfig.json',
  'docs/package.json', 'docs/package-lock.json', 'docs/adr', 'docs/incident-api-v1.md',
  'docs/MIGRATION-RECOVERY.md', 'docs/KENER-HISTORY-IMPORT.md', 'docs/KENER-MAINTENANCE-IMPORT.md',
  ':(exclude)core/ci.yml', ':(exclude)web/ci.yml',
];
const archive = execFileSync('git', ['archive', '--format=tar', revision, ...paths], {maxBuffer: 64 * 1024 ** 2});
const out = mkdtempSync(join(tmpdir(), 'statuspage-public-'));
execFileSync('tar', ['-xf', '-', '-C', out], {input: archive});
mkdirSync(join(out, 'docs/kener-inventory'));
copyFileSync(join(out, 'core/test/fixtures/demo-monitors.json'),
  join(out, 'docs/kener-inventory/kener_monitors_normalized.json'));
writeFileSync(join(out, 'UPSTREAM'), revision + '\n');
console.log(out);
