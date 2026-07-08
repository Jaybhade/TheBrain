/**
 * Write the generated OpenAPI 3.1 spec to a file (#64).
 *
 *   pnpm --filter @thebrain/api gen:openapi            # → openapi.json
 *   pnpm --filter @thebrain/api gen:openapi some.json  # → some.json
 *
 * The authoritative drift check is `src/openapi.test.ts` (run by `pnpm test`,
 * hence by CI) — it fails the build when a registered route is undocumented.
 * This script just materialises the spec for tooling / static hosting.
 */
import { writeFile } from 'node:fs/promises';
import { generateOpenApiSpec } from '../src/openapi.js';

const outPath = process.argv[2] ?? 'openapi.json';
const spec = generateOpenApiSpec();
await writeFile(outPath, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
console.log(`Wrote OpenAPI 3.1 spec (${Object.keys(spec.paths as object).length} paths) to ${outPath}`);
