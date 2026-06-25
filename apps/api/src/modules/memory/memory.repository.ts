import type { Memory } from '@thebrain/types';

/**
 * In-memory memory store — stand-in for Postgres + pgvector. Indexed by user
 * so every query is naturally scoped to its owner.
 */
class MemoryRepository {
  private readonly byUser = new Map<string, Memory[]>();

  async insert(memory: Memory): Promise<Memory> {
    const list = this.byUser.get(memory.userId) ?? [];
    list.push(memory);
    this.byUser.set(memory.userId, list);
    return memory;
  }

  async listByUser(userId: string, limit: number): Promise<Memory[]> {
    const list = this.byUser.get(userId) ?? [];
    return [...list].sort((a, b) => b.heat - a.heat).slice(0, limit);
  }

  async search(userId: string, query: string, limit: number): Promise<Memory[]> {
    const q = query.toLowerCase();
    const list = this.byUser.get(userId) ?? [];
    return list.filter((m) => m.text.toLowerCase().includes(q)).slice(0, limit);
  }
}

export const memoryRepository = new MemoryRepository();
