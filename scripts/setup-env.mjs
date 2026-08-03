#!/usr/bin/env node
/**
 * `pnpm setup:env` (#315 finding 1) — make a fresh clone bootable.
 *
 * A clean checkout ships only `.env.example` files, so `/dev` step 1 hard-fails
 * on the missing root `.env`, and `apps/api/.env.example` carries literal
 * `<generate-with-openssl-rand-hex-32>` placeholders that only blow up AFTER
 * boot (`env.ts` requires `JWT_ACCESS_SECRET` to be >= 8 chars). This script
 * copies every example into place and substitutes real generated secrets, so
 * `pnpm install && pnpm setup:env && pnpm dev` needs zero manual file edits.
 *
 * Deliberately dependency-free and plain `.mjs`: it must run before anything is
 * built, on a checkout where the workspace packages have no `dist` yet.
 *
 * Never overwrites an existing `.env` — re-running is safe and keeps whatever
 * secrets and API keys are already in place. Pass `--force` to overwrite.
 */

import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Every env file a local stack needs, in the order a human would fill them. */
const TARGETS = ['.env', 'apps/api/.env', 'apps/mobile/.env'];

/**
 * Values that must be real secrets rather than placeholders. Any assignment
 * whose value is empty, an `<angle-bracket>` placeholder, or a `change-me-*`
 * stand-in gets a freshly generated 32-byte hex string.
 *
 * `LANGFUSE_ENCRYPTION_KEY` is included because Langfuse rejects anything that
 * is not exactly 64 hex chars, and the example ships 64 zeroes.
 */
const SECRET_KEYS = [
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'LANGFUSE_NEXTAUTH_SECRET',
  'LANGFUSE_SALT',
  'LANGFUSE_ENCRYPTION_KEY',
];

const PLACEHOLDER = /^(|<.*>|change-me.*|0{64})$/;

const generateSecret = () => randomBytes(32).toString('hex');

/**
 * Rewrite placeholder secrets in-place, line by line, so every comment and
 * commented-out optional key in the example survives verbatim — the examples
 * are the documentation for these knobs.
 */
function fillSecrets(contents) {
  const filled = [];
  const lines = contents.split('\n').map((line) => {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (!match) return line;
    const [, key, value] = match;
    if (!SECRET_KEYS.includes(key) || !PLACEHOLDER.test(value.trim())) return line;
    filled.push(key);
    return `${key}=${generateSecret()}`;
  });
  return { contents: lines.join('\n'), filled };
}

const force = process.argv.includes('--force');
let created = 0;
let skipped = 0;

for (const target of TARGETS) {
  const dest = join(repoRoot, target);
  const src = `${dest}.example`;

  if (!existsSync(src)) {
    console.error(`  ✗ ${target} — no ${target}.example to copy from`);
    process.exitCode = 1;
    continue;
  }

  if (existsSync(dest) && !force) {
    console.log(`  · ${target} — already exists, left untouched`);
    skipped++;
    continue;
  }

  const { contents, filled } = fillSecrets(readFileSync(src, 'utf8'));
  if (filled.length > 0) {
    writeFileSync(dest, contents);
  } else {
    copyFileSync(src, dest);
  }
  const note = filled.length > 0 ? ` (generated ${filled.join(', ')})` : '';
  console.log(`  ✓ ${target}${note}`);
  created++;
}

console.log(
  `\nsetup:env — ${created} file(s) written, ${skipped} left as-is.` +
    (created > 0
      ? '\nSecrets are local-only and gitignored. Add provider API keys to apps/api/.env' +
        '\nto swap the deterministic fakes for real embeddings/LLM (all optional).'
      : ''),
);
