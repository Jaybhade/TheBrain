import type { DoorwayName, RetrievalPlan } from './planner.js';

/**
 * Recall state-machine SKELETON (#140, ADR-0005 §05.2) — the budget-enforcing
 * fan-out the later read-path nodes plug into (#141 wires the real doorways;
 * fusion/rerank/reconstruct are downstream tickets). This file owns ONE thing:
 * the §05.2 promise that "the plan is a BUDGET, not a guess" — a doorway that
 * exceeds its slice is CANCELLED and the machine proceeds with whatever
 * returned. It DEGRADES to fewer doorways; it never throws on a slow doorway and
 * never times the whole call out.
 *
 * The doorway bodies are INJECTED (pluggable runners), so this is fully
 * unit-testable with fake runners — one fast, one that sleeps past budget — with
 * no network or DB. #141 supplies the real `searchByVector` / `searchByTimeRange`
 * / keyword / graph runners against this same seam.
 */

/** The normalized hit shape the ADR-0004 doorways return (`[{objectId, score}]`). */
export interface DoorwayHit {
  objectId: string;
  score: number;
}

/** A pluggable doorway runner: it produces this doorway's hits (or rejects). */
export type DoorwayRunner = () => Promise<DoorwayHit[]>;

/** Map of doorway name → its injected runner. A planned doorway with no runner is skipped. */
export type DoorwayRunners = Partial<Record<DoorwayName, DoorwayRunner>>;

/** Outcome of a single budgeted thunk: the value, or a flag that it was dropped. */
export type BudgetOutcome<T> = { ok: true; value: T } | { ok: false };

/**
 * Run `thunk` under a `budgetMs` slice. Resolves `{ok:true,value}` if it finishes
 * in time, `{ok:false}` if it overran OR rejected — either way it RESOLVES, never
 * rejects, so a slow/failing doorway degrades rather than tearing down the
 * fan-out. The losing branch (timer or thunk) is simply ignored; we do not try to
 * abort the underlying work (the doorway runners are responsible for their own
 * cancellation/AbortSignal in #141) — we just stop AWAITING it. "Degrade, don't
 * time out."
 */
export function withBudget<T>(thunk: () => Promise<T>, budgetMs: number): Promise<BudgetOutcome<T>> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: BudgetOutcome<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const timer = setTimeout(() => finish({ ok: false }), budgetMs);
    // Do not let the budget timer keep the event loop alive on its own.
    if (typeof timer.unref === 'function') timer.unref();

    thunk().then(
      (value) => finish({ ok: true, value }),
      () => finish({ ok: false }), // a thrown doorway is dropped, not propagated.
    );
  });
}

/** The skeleton's result: in-budget doorways' hits, plus which doorways were dropped. */
export interface PlanRunResult {
  /** Hits per doorway that returned within budget. A dropped/unwired doorway is absent. */
  results: Partial<Record<DoorwayName, DoorwayHit[]>>;
  /** Doorways that were planned + wired but exceeded budget (or rejected). */
  dropped: DoorwayName[];
}

/**
 * Execute a plan's doorways in parallel under the plan's `budgetMs` slice
 * (§05.2). Each PLANNED doorway with an injected runner is raced against the
 * budget; in-budget results are collected, over-budget ones are dropped and
 * recorded. Planned doorways with no injected runner are simply skipped (degrade).
 * The call ALWAYS resolves — partial results on a slow store, empty results if
 * every doorway overran — never throws.
 *
 * This is intentionally just the fan-out + budget enforcement. Fusion (RRF),
 * rerank, reconstruct, confidence, and the miss-loop are the downstream nodes
 * that consume this result; they are out of scope for #140.
 */
export async function runPlan(plan: RetrievalPlan, runners: DoorwayRunners): Promise<PlanRunResult> {
  const wired = plan.doorways.filter((d) => runners[d.name] !== undefined);

  const outcomes = await Promise.all(
    wired.map(async (doorway) => {
      const runner = runners[doorway.name]!;
      const outcome = await withBudget(runner, plan.budgetMs);
      return { name: doorway.name, outcome };
    }),
  );

  const results: Partial<Record<DoorwayName, DoorwayHit[]>> = {};
  const dropped: DoorwayName[] = [];
  for (const { name, outcome } of outcomes) {
    if (outcome.ok) {
      results[name] = outcome.value;
    } else {
      dropped.push(name);
    }
  }

  return { results, dropped };
}
