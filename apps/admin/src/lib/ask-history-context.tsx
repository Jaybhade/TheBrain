'use client';

import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import type { AskResponse } from '@thebrain/types';
import { appendHistory, makeEntry, type AskHistoryEntry } from './ask-history';

interface AskHistoryContextValue {
  /** Entries oldest-first; the UI renders most-recent at the bottom. */
  history: AskHistoryEntry[];
  /** Record a successful ask. Builds the entry (id/timestamp) and appends it. */
  addEntry: (question: string, response: AskResponse) => void;
}

const AskHistoryContext = createContext<AskHistoryContextValue | null>(null);

export function AskHistoryProvider({ children }: { children: ReactNode }) {
  // In-memory only (#54): the history must survive client-side route navigation
  // (this provider stays mounted) but be cleared on a full page reload (this
  // state is wiped). That rules out session/localStorage, which survive reload.
  const [history, setHistory] = useState<AskHistoryEntry[]>([]);

  const addEntry = useCallback((question: string, response: AskResponse) => {
    const entry = makeEntry(question, response, crypto.randomUUID(), Date.now());
    setHistory((prev) => appendHistory(prev, entry));
  }, []);

  return (
    <AskHistoryContext.Provider value={{ history, addEntry }}>
      {children}
    </AskHistoryContext.Provider>
  );
}

export function useAskHistory(): AskHistoryContextValue {
  const ctx = useContext(AskHistoryContext);
  if (!ctx) throw new Error('useAskHistory must be used within AskHistoryProvider');
  return ctx;
}
