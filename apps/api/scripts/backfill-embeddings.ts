/**
 * One-off backfill: embed every active memory whose `embedding` is NULL using
 * the app's configured embedding provider, so directly-seeded rows (which skip
 * the encode pipeline) become visible to vector recall. Idempotent — re-running
 * only touches rows that are still null. Run with: tsx scripts/backfill-embeddings.ts
 */
import { isNull, and, eq } from 'drizzle-orm';
import { db, sql } from '../src/db/client.js';
import { memories } from '../src/db/schema.js';
import { getEmbeddingProvider } from '../src/modules/memory/embedding/index.js';
import { memoryRepository } from '../src/modules/memory/memory.repository.js';

async function main() {
  const provider = getEmbeddingProvider();
  const rows = await db
    .select({ id: memories.id, text: memories.text })
    .from(memories)
    .where(and(isNull(memories.embedding), eq(memories.status, 'active')));

  console.log(`backfilling ${rows.length} memories with ${provider.constructor.name} (dim ${provider.dimensions})`);

  let done = 0;
  for (const row of rows) {
    const [vector] = await provider.embed([row.text]);
    if (vector) {
      await memoryRepository.setEmbedding(row.id, vector);
      done += 1;
    }
  }
  console.log(`embedded ${done}/${rows.length} memories`);
  await sql.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
