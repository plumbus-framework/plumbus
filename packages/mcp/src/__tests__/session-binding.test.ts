import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  abandonSessionBindings,
  checkTaskSessionBindingInvariantsForTests,
  configureTaskSessionBindingsForTests,
  dropTaskBinding,
  getTaskSessionBindingStats,
  isTaskVisibleToSession,
  markTaskCreated,
  markTaskDelivered,
  markTaskTerminal,
  releaseSessionBindings,
  reserveTaskBinding,
} from '../tasks/session-binding.js';

const noneLive = async (): Promise<Set<string>> => new Set();
const allLive = async (ids: string[]): Promise<Set<string>> => new Set(ids);

async function bind(session: string, task: string, liveAmong = allLive): Promise<boolean> {
  const ok = await reserveTaskBinding(session, task, liveAmong);
  if (ok) markTaskCreated(task);
  return ok;
}

afterEach(() => {
  vi.useRealTimers();
  configureTaskSessionBindingsForTests({ reset: true });
});

describe('in-memory task session binding', () => {
  it('hides a bound task from other sessions and from callers without a session', async () => {
    await bind('s1', 't1');
    expect(isTaskVisibleToSession('t1', 's1')).toBe(true);
    expect(isTaskVisibleToSession('t1', 's2')).toBe(false);
    expect(isTaskVisibleToSession('t1', undefined)).toBe(false);
    expect(isTaskVisibleToSession('unbound', 's2')).toBe(true);
  });

  it('keeps a collected task bound until the session ends cleanly', async () => {
    await bind('s1', 't1');
    markTaskTerminal('t1');
    markTaskDelivered('t1');
    expect(isTaskVisibleToSession('t1', 's2')).toBe(false);
    releaseSessionBindings('s1');
    expect(isTaskVisibleToSession('t1', 's2')).toBe(true);
    expect(getTaskSessionBindingStats()).toEqual({ boundTasks: 0, trackedSessions: 0 });
  });

  it('at the cap releases collected terminal bindings first, never live ones', async () => {
    configureTaskSessionBindingsForTests({ maxPerSession: 3 });
    for (const t of ['a', 'b', 'c']) await bind('s1', t);
    markTaskTerminal('a');
    markTaskTerminal('b');
    markTaskDelivered('b');
    expect(await bind('s1', 'd')).toBe(true);
    // `b` (collected) went first; `a` (finished, not collected) and `c` (live) stay bound.
    expect(isTaskVisibleToSession('b', 's2')).toBe(true);
    expect(isTaskVisibleToSession('a', 's2')).toBe(false);
    expect(isTaskVisibleToSession('c', 's2')).toBe(false);
    expect(await bind('s1', 'e')).toBe(true);
    expect(isTaskVisibleToSession('a', 's2')).toBe(true);
    // Only live tasks left: refused.
    expect(await bind('s1', 'f')).toBe(false);
    expect(isTaskVisibleToSession('c', 's2')).toBe(false);
  });

  it('reconciles every unfinished binding against the rows at the cap', async () => {
    configureTaskSessionBindingsForTests({ maxPerSession: 150 });
    for (let i = 0; i < 150; i++) await bind('s1', `t${i}`);
    // The rows say only the first 100 are still running.
    const firstHundredLive = async (ids: string[]) =>
      new Set(ids.filter((id) => Number(id.slice(1)) < 100));
    for (let i = 0; i < 50; i++) expect(await bind('s1', `n${i}`, firstHundredLive)).toBe(true);
    expect(await bind('s1', 'over', firstHundredLive)).toBe(false);
  });

  it('refuses (reclaims nothing) when the row read fails', async () => {
    configureTaskSessionBindingsForTests({ maxPerSession: 1 });
    await bind('s1', 't1');
    const failing = async (): Promise<Set<string>> => {
      throw new Error('db down');
    };
    expect(await bind('s1', 't2', failing)).toBe(false);
    expect(await bind('s1', 't2', noneLive)).toBe(true);
  });

  it('keeps an evicted session hidden until the TTL, then releases it', async () => {
    configureTaskSessionBindingsForTests({ ttlMs: 30 });
    await bind('s1', 't1');
    abandonSessionBindings('s1');
    // A clean-close release after eviction does not reveal it.
    releaseSessionBindings('s1');
    expect(isTaskVisibleToSession('t1', 's2')).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(isTaskVisibleToSession('t1', 's2')).toBe(true);
    expect(getTaskSessionBindingStats().boundTasks).toBe(0);
  });

  it('caps bindings retained for evicted sessions process-wide (earliest evicted first)', async () => {
    configureTaskSessionBindingsForTests({ maxEvicted: 2 });
    for (const [session, task] of [
      ['s1', 'a'],
      ['s2', 'b'],
      ['s3', 'c'],
    ] as const) {
      await bind(session, task);
      abandonSessionBindings(session);
    }
    expect(getTaskSessionBindingStats().boundTasks).toBe(2);
    expect(isTaskVisibleToSession('a', 'x')).toBe(true);
    expect(isTaskVisibleToSession('c', 'x')).toBe(false);
    expect(checkTaskSessionBindingInvariantsForTests().ok).toBe(true);
  });

  it('keeps auxiliary indexes consistent across idempotent, out-of-order, and drop transitions', async () => {
    configureTaskSessionBindingsForTests({ maxPerSession: 3 });
    await bind('s1', 't1');
    await bind('s1', 't2');
    await bind('s1', 't3');

    // markTaskDelivered before terminal must be a no-op (task stays live).
    markTaskDelivered('t1');
    expect(checkTaskSessionBindingInvariantsForTests()).toEqual({
      ok: true,
      errors: [],
      evictedCount: 0,
      terminalDeliveredCount: 0,
      terminalOtherCount: 0,
    });
    expect(await bind('s1', 't4')).toBe(false);

    // Transition t2 -> terminal -> delivered, then repeat both calls (must stay delivered).
    markTaskTerminal('t2');
    markTaskDelivered('t2');
    markTaskTerminal('t2');
    markTaskDelivered('t2');
    markTaskTerminal('t3');
    markTaskTerminal('t3');
    expect(checkTaskSessionBindingInvariantsForTests()).toEqual({
      ok: true,
      errors: [],
      evictedCount: 0,
      terminalDeliveredCount: 1,
      terminalOtherCount: 1,
    });

    // At cap: t2 (delivered) releases first, then t3 (undelivered terminal), never live t1.
    expect(await bind('s1', 't4')).toBe(true);
    expect(isTaskVisibleToSession('t2', 'other')).toBe(true);
    expect(isTaskVisibleToSession('t3', 'other')).toBe(false);
    expect(isTaskVisibleToSession('t1', 'other')).toBe(false);

    // Dropping a terminal task, a live task, and an unknown task leaves zero leaks.
    dropTaskBinding('t3');
    dropTaskBinding('t1');
    dropTaskBinding('t4');
    dropTaskBinding('missing');
    expect(getTaskSessionBindingStats()).toEqual({ boundTasks: 0, trackedSessions: 0 });
    expect(checkTaskSessionBindingInvariantsForTests()).toEqual({
      ok: true,
      errors: [],
      evictedCount: 0,
      terminalDeliveredCount: 0,
      terminalOtherCount: 0,
    });
  });

  it('does not mark a re-reserved binding terminal when a stale liveAmong resolves', async () => {
    // 1. Same-session re-reservation while liveAmong is in flight.
    configureTaskSessionBindingsForTests({ maxPerSession: 2 });
    await bind('s1', 't1');
    await bind('s1', 't2');

    let resolveSameSession!: (live: Set<string>) => void;
    let seenSameSessionIds: string[] = [];
    const deferredSameSession = (ids: string[]) => {
      seenSameSessionIds = ids;
      return new Promise<Set<string>>((resolve) => {
        resolveSameSession = resolve;
      });
    };

    const pendingSameSession = reserveTaskBinding('s1', 't3', deferredSameSession);
    expect(seenSameSessionIds).toEqual(['t1', 't2']);

    // While liveAmong is awaiting, t1 is dropped and re-reserved as a fresh live binding on s1.
    dropTaskBinding('t1');
    expect(await bind('s1', 't1')).toBe(true);

    // Stale liveAmong reports only t2 as live (old t1 finished).
    resolveSameSession(new Set(['t2']));

    // The newly re-reserved t1 must NOT be marked terminal or released; s1 remains at capacity.
    expect(await pendingSameSession).toBe(false);
    expect(isTaskVisibleToSession('t1', 's1')).toBe(true);
    expect(isTaskVisibleToSession('t1', 'other')).toBe(false);
    expect(isTaskVisibleToSession('t2', 'other')).toBe(false);
    expect(getTaskSessionBindingStats()).toEqual({ boundTasks: 2, trackedSessions: 1 });
    expect(checkTaskSessionBindingInvariantsForTests()).toEqual({
      ok: true,
      errors: [],
      evictedCount: 0,
      terminalDeliveredCount: 0,
      terminalOtherCount: 0,
    });

    // 2. Cross-session re-reservation while liveAmong is in flight.
    configureTaskSessionBindingsForTests({ maxPerSession: 1, reset: true });
    await bind('s1', 'shared-id');

    let resolveCrossSession!: (live: Set<string>) => void;
    let seenCrossSessionIds: string[] = [];
    const deferredCrossSession = (ids: string[]) => {
      seenCrossSessionIds = ids;
      return new Promise<Set<string>>((resolve) => {
        resolveCrossSession = resolve;
      });
    };

    const pendingCrossSession = reserveTaskBinding('s1', 's1-next', deferredCrossSession);
    expect(seenCrossSessionIds).toEqual(['shared-id']);

    // s1 drops shared-id, and s2 reserves the same taskId as a brand-new live binding.
    dropTaskBinding('shared-id');
    expect(await bind('s2', 'shared-id')).toBe(true);

    // Stale liveAmong claims shared-id is no longer live.
    resolveCrossSession(new Set());

    // s1 had its slot freed by dropTaskBinding so s1-next succeeds,
    // while s2's fresh binding for shared-id must remain live (non-terminal).
    expect(await pendingCrossSession).toBe(true);
    expect(isTaskVisibleToSession('shared-id', 's2')).toBe(true);
    expect(isTaskVisibleToSession('shared-id', 's1')).toBe(false);
    expect(await bind('s2', 's2-blocked', allLive)).toBe(false);
    expect(getTaskSessionBindingStats()).toEqual({ boundTasks: 2, trackedSessions: 2 });
    expect(checkTaskSessionBindingInvariantsForTests()).toEqual({
      ok: true,
      errors: [],
      evictedCount: 0,
      terminalDeliveredCount: 0,
      terminalOtherCount: 0,
    });
  });

  it('keeps auxiliary indexes leak-free if a taskId is re-reserved after terminal or eviction', async () => {
    configureTaskSessionBindingsForTests({ maxPerSession: 4 });
    await bind('s1', 'dup');
    markTaskTerminal('dup');
    markTaskDelivered('dup');
    abandonSessionBindings('s1');
    expect(checkTaskSessionBindingInvariantsForTests().evictedCount).toBe(1);

    // Re-reserving the same taskId on another session cleans up the old evicted & terminal indexes.
    expect(await bind('s2', 'dup')).toBe(true);
    expect(isTaskVisibleToSession('dup', 's2')).toBe(true);
    expect(isTaskVisibleToSession('dup', 's1')).toBe(false);
    expect(getTaskSessionBindingStats()).toEqual({ boundTasks: 1, trackedSessions: 1 });
    expect(checkTaskSessionBindingInvariantsForTests()).toEqual({
      ok: true,
      errors: [],
      evictedCount: 0,
      terminalDeliveredCount: 0,
      terminalOtherCount: 0,
    });
  });

  it('releases delivered terminal bindings in FIFO order, then undelivered terminal in FIFO order', async () => {
    configureTaskSessionBindingsForTests({ maxPerSession: 4 });
    for (const id of ['a', 'b', 'c', 'd']) await bind('s1', id);

    // Mark c then a terminal; mark d then b terminal & delivered (so delivery FIFO is d, then b).
    markTaskTerminal('c');
    markTaskTerminal('a');
    markTaskTerminal('d');
    markTaskDelivered('d');
    markTaskTerminal('b');
    markTaskDelivered('b');

    expect(await bind('s1', 'e1')).toBe(true);
    expect(isTaskVisibleToSession('d', 'x')).toBe(true);
    expect(isTaskVisibleToSession('b', 'x')).toBe(false);

    expect(await bind('s1', 'e2')).toBe(true);
    expect(isTaskVisibleToSession('b', 'x')).toBe(true);
    expect(isTaskVisibleToSession('c', 'x')).toBe(false);

    expect(await bind('s1', 'e3')).toBe(true);
    expect(isTaskVisibleToSession('c', 'x')).toBe(true);
    expect(isTaskVisibleToSession('a', 'x')).toBe(false);

    expect(await bind('s1', 'e4')).toBe(true);
    expect(isTaskVisibleToSession('a', 'x')).toBe(true);

    // All four bindings (e1..e4) are now live: must refuse cleanly.
    expect(await bind('s1', 'e5')).toBe(false);
    expect(checkTaskSessionBindingInvariantsForTests().ok).toBe(true);
  });

  it('reclaims multiple terminal tasks when per-call limit is smaller than current session size', async () => {
    configureTaskSessionBindingsForTests({ maxPerSession: 10 });
    for (const id of ['live1', 'term1', 'deliv1', 'term2', 'deliv2']) await bind('s1', id);
    markTaskTerminal('term1');
    markTaskTerminal('term2');
    markTaskTerminal('deliv1');
    markTaskDelivered('deliv1');
    markTaskTerminal('deliv2');
    markTaskDelivered('deliv2');

    // Tighter per-call limit=2 requires releasing 4 terminal bindings so 1 live + 1 new = 2.
    const ok = await reserveTaskBinding('s1', 'new1', allLive, 2);
    expect(ok).toBe(true);
    expect(isTaskVisibleToSession('live1', 'other')).toBe(false);
    expect(isTaskVisibleToSession('new1', 'other')).toBe(false);
    for (const id of ['deliv1', 'deliv2', 'term1', 'term2']) {
      expect(isTaskVisibleToSession(id, 'other')).toBe(true);
    }
    expect(getTaskSessionBindingStats()).toEqual({ boundTasks: 2, trackedSessions: 1 });
    expect(checkTaskSessionBindingInvariantsForTests().ok).toBe(true);
  });

  it('never evicts live bindings when enforcing maxEvicted and handles maxEvicted=0 & repeated abandon', async () => {
    configureTaskSessionBindingsForTests({ maxEvicted: 2 });
    await bind('live', 'l1');
    await bind('live', 'l2');

    await bind('s1', 'e1');
    await bind('s2', 'e2');
    await bind('s3', 'e3');

    // Abandon in non-creation order: s2 first, then s1, then repeat s2 (no-op), then s3.
    abandonSessionBindings('s2');
    abandonSessionBindings('s1');
    abandonSessionBindings('s2');
    abandonSessionBindings('s3');

    // Oldest evicted (e2) released; e1 and e3 retained; live bindings completely untouched.
    expect(isTaskVisibleToSession('e2', 'other')).toBe(true);
    expect(isTaskVisibleToSession('e1', 'other')).toBe(false);
    expect(isTaskVisibleToSession('e3', 'other')).toBe(false);
    expect(isTaskVisibleToSession('l1', 'other')).toBe(false);
    expect(isTaskVisibleToSession('l2', 'other')).toBe(false);
    expect(getTaskSessionBindingStats()).toEqual({ boundTasks: 4, trackedSessions: 3 });
    expect(checkTaskSessionBindingInvariantsForTests()).toEqual({
      ok: true,
      errors: [],
      evictedCount: 2,
      terminalDeliveredCount: 0,
      terminalOtherCount: 0,
    });

    // With maxEvicted=0, abandoning another session drains all evicted bindings but keeps live ones.
    configureTaskSessionBindingsForTests({ maxEvicted: 0 });
    await bind('s4', 'e4');
    abandonSessionBindings('s4');
    expect(isTaskVisibleToSession('e1', 'other')).toBe(true);
    expect(isTaskVisibleToSession('e3', 'other')).toBe(true);
    expect(isTaskVisibleToSession('e4', 'other')).toBe(true);
    expect(isTaskVisibleToSession('l1', 'other')).toBe(false);
    expect(isTaskVisibleToSession('l2', 'other')).toBe(false);
    expect(checkTaskSessionBindingInvariantsForTests().evictedCount).toBe(0);
    expect(checkTaskSessionBindingInvariantsForTests().ok).toBe(true);
  });

  it('sweep expires only expired evicted bindings and never touches live or unexpired ones', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    configureTaskSessionBindingsForTests({ ttlMs: 10_000, reset: true });

    await bind('live', 'l1');
    await bind('short', 'short1');
    await bind('long', 'long1');
    abandonSessionBindings('short', 5_000);
    abandonSessionBindings('long', 120_000);

    // Advance past SWEEP_INTERVAL_MS (60s): short1 expired, long1 & l1 must remain.
    vi.advanceTimersByTime(65_000);
    await bind('live', 'l2');

    expect(isTaskVisibleToSession('short1', 'other')).toBe(true);
    expect(isTaskVisibleToSession('long1', 'other')).toBe(false);
    expect(isTaskVisibleToSession('l1', 'other')).toBe(false);
    expect(isTaskVisibleToSession('l2', 'other')).toBe(false);
    expect(getTaskSessionBindingStats()).toEqual({ boundTasks: 3, trackedSessions: 2 });
    expect(checkTaskSessionBindingInvariantsForTests().ok).toBe(true);
  });

  it('handles high-capacity stress at maxPerSession=1000 across delivered, undelivered, and all-live sessions', async () => {
    configureTaskSessionBindingsForTests({ maxPerSession: 1_000, reset: true });

    // 1. Session full of 1,000 delivered terminal tasks rotating 1,500 new tasks.
    for (let i = 0; i < 1_000; i++) {
      expect(await bind('delivered-sess', `d-${i}`)).toBe(true);
      markTaskTerminal(`d-${i}`);
      markTaskDelivered(`d-${i}`);
    }
    for (let i = 1_000; i < 2_500; i++) {
      expect(await bind('delivered-sess', `d-${i}`)).toBe(true);
      markTaskTerminal(`d-${i}`);
      markTaskDelivered(`d-${i}`);
    }
    expect(isTaskVisibleToSession('d-0', 'other')).toBe(true);
    expect(isTaskVisibleToSession('d-1499', 'other')).toBe(true);
    expect(isTaskVisibleToSession('d-1500', 'other')).toBe(false);
    expect(isTaskVisibleToSession('d-2499', 'other')).toBe(false);

    // 2. Session full of 1,000 undelivered terminal tasks rotating 1,500 new tasks.
    for (let i = 0; i < 1_000; i++) {
      expect(await bind('undelivered-sess', `u-${i}`)).toBe(true);
      markTaskTerminal(`u-${i}`);
    }
    for (let i = 1_000; i < 2_500; i++) {
      expect(await bind('undelivered-sess', `u-${i}`)).toBe(true);
      markTaskTerminal(`u-${i}`);
    }
    expect(isTaskVisibleToSession('u-1499', 'other')).toBe(true);
    expect(isTaskVisibleToSession('u-1500', 'other')).toBe(false);

    // 3. Session full of 1,000 live non-terminal tasks rejects cleanly without dropping any live task.
    for (let i = 0; i < 1_000; i++) {
      expect(await bind('live-sess', `l-${i}`)).toBe(true);
    }
    for (let i = 0; i < 25; i++) {
      expect(await bind('live-sess', `overflow-${i}`, allLive)).toBe(false);
    }
    expect(isTaskVisibleToSession('l-0', 'other')).toBe(false);
    expect(isTaskVisibleToSession('l-999', 'other')).toBe(false);

    // Reconcile 50 finished tasks via liveAmong: exactly 50 new reservations succeed, 51st fails.
    const liveExceptFirstFifty = async (ids: string[]) =>
      new Set(ids.filter((id) => !id.startsWith('l-') || Number(id.slice(2)) >= 50));
    for (let i = 0; i < 50; i++) {
      expect(await bind('live-sess', `reclaimed-${i}`, liveExceptFirstFifty)).toBe(true);
    }
    expect(await bind('live-sess', 'reclaimed-50', liveExceptFirstFifty)).toBe(false);

    expect(getTaskSessionBindingStats()).toEqual({ boundTasks: 3_000, trackedSessions: 3 });
    expect(checkTaskSessionBindingInvariantsForTests()).toEqual({
      ok: true,
      errors: [],
      evictedCount: 0,
      terminalDeliveredCount: 1_000,
      terminalOtherCount: 1_000,
    });
  });

  it('handles high-capacity maxEvicted stress with thousands of live and evicted bindings', async () => {
    configureTaskSessionBindingsForTests({ maxPerSession: 10_000, maxEvicted: 5_000, reset: true });

    for (let i = 0; i < 5_000; i++) {
      expect(await bind('live-big', `live-${i}`, noneLive)).toBe(true);
    }
    for (let s = 0; s < 700; s++) {
      const sid = `ev-s-${s}`;
      for (let j = 0; j < 10; j++) {
        expect(await bind(sid, `ev-${s}-${j}`, noneLive)).toBe(true);
      }
      abandonSessionBindings(sid);
    }

    // 5,000 live + 5,000 capped evicted = 10,000 bound tasks; oldest 200 evicted sessions dropped.
    expect(getTaskSessionBindingStats()).toEqual({ boundTasks: 10_000, trackedSessions: 501 });
    expect(isTaskVisibleToSession('live-0', 'other')).toBe(false);
    expect(isTaskVisibleToSession('live-4999', 'other')).toBe(false);
    expect(isTaskVisibleToSession('ev-0-0', 'other')).toBe(true);
    expect(isTaskVisibleToSession('ev-199-9', 'other')).toBe(true);
    expect(isTaskVisibleToSession('ev-200-0', 'other')).toBe(false);
    expect(isTaskVisibleToSession('ev-699-9', 'other')).toBe(false);
    expect(checkTaskSessionBindingInvariantsForTests()).toEqual({
      ok: true,
      errors: [],
      evictedCount: 5_000,
      terminalDeliveredCount: 0,
      terminalOtherCount: 0,
    });
  });

  it('matches reference state-machine oracle over 800 randomized operations with zero dangling entries', async () => {
    vi.useFakeTimers();
    let now = 1_700_000_000_000;
    vi.setSystemTime(now);

    const MAX_PER_SESSION = 6;
    const MAX_EVICTED = 12;
    const DEFAULT_TTL = 30_000;
    const SWEEP_INTERVAL = 60_000;
    configureTaskSessionBindingsForTests({
      maxPerSession: MAX_PER_SESSION,
      maxEvicted: MAX_EVICTED,
      ttlMs: DEFAULT_TTL,
      reset: true,
    });

    // Deterministic PRNG (LCG)
    let seed = 0x51a7f319;
    const nextInt = (bound: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % bound;
    };

    // Independent plain reference oracle (no auxiliary indexes)
    interface OracleBinding {
      sessionId: string;
      created: boolean;
      terminal: boolean;
      delivered: boolean;
      evicted: boolean;
      expiresAt: number;
      terminalSeq: number;
      deliveredSeq: number;
      evictedSeq: number;
    }
    const oracle = new Map<string, OracleBinding>();
    let oracleSeq = 0;
    let oracleLastSweep = 0;

    const oracleSweep = (ts: number) => {
      if (ts - oracleLastSweep < SWEEP_INTERVAL) return;
      oracleLastSweep = ts;
      for (const [id, b] of [...oracle.entries()]) {
        if (b.evicted && ts >= b.expiresAt) oracle.delete(id);
      }
    };
    const oracleSessionIds = (sid: string): string[] => {
      const out: string[] = [];
      for (const [id, b] of oracle) if (b.sessionId === sid) out.push(id);
      return out;
    };
    const oracleReleaseTerminal = (sid: string, max: number) => {
      let current = oracleSessionIds(sid);
      if (current.length < max) return;
      const delivered = current
        .filter((id) => {
          const b = oracle.get(id);
          return b?.terminal && b.delivered;
        })
        .sort((a, b) => (oracle.get(a)?.deliveredSeq ?? 0) - (oracle.get(b)?.deliveredSeq ?? 0));
      for (const id of delivered) {
        oracle.delete(id);
        current = oracleSessionIds(sid);
        if (current.length < max) return;
      }
      const other = current
        .filter((id) => {
          const b = oracle.get(id);
          return b?.terminal && !b.delivered;
        })
        .sort((a, b) => (oracle.get(a)?.terminalSeq ?? 0) - (oracle.get(b)?.terminalSeq ?? 0));
      for (const id of other) {
        oracle.delete(id);
        current = oracleSessionIds(sid);
        if (current.length < max) return;
      }
    };
    const oracleStats = () => {
      const sessions = new Set<string>();
      for (const b of oracle.values()) sessions.add(b.sessionId);
      return { boundTasks: oracle.size, trackedSessions: sessions.size };
    };

    const sessions = Array.from({ length: 10 }, (_, i) => `s${i}`);
    const knownTasks: string[] = [];
    let taskSeq = 0;

    for (let step = 0; step < 800; step++) {
      // Advance clock occasionally so TTL expiry and sweep are exercised thoroughly.
      if (nextInt(5) === 0) {
        now += nextInt(25_000) + 1;
        vi.setSystemTime(now);
      }

      const op = nextInt(100);
      if (op < 34) {
        // Reserve (+ usually markTaskCreated)
        const sid = sessions[nextInt(sessions.length)] as string;
        const tid = `t-${taskSeq++}`;
        const useLimit = nextInt(8) === 0 ? 1 + nextInt(MAX_PER_SESSION) : undefined;
        const max = useLimit ?? MAX_PER_SESSION;
        const mode = nextInt(4); // 0: all live, 1: half live, 2: none live, 3: throws
        const liveDecision = new Map<string, boolean>();
        const liveFn = async (ids: string[]): Promise<Set<string>> => {
          if (mode === 3) throw new Error('simulated db error');
          const live = new Set<string>();
          for (const id of ids) {
            let isLive = liveDecision.get(id);
            if (isLive === undefined) {
              isLive = mode === 0 ? true : mode === 2 ? false : nextInt(2) === 0;
              liveDecision.set(id, isLive);
            }
            if (isLive) live.add(id);
          }
          return live;
        };

        // Run oracle
        oracleSweep(now);
        if (oracleSessionIds(sid).length >= max) {
          oracleReleaseTerminal(sid, max);
          if (oracleSessionIds(sid).length >= max) {
            const unknown = oracleSessionIds(sid).filter((id) => {
              const b = oracle.get(id);
              return b?.created === true && !b.terminal;
            });
            try {
              const live = await liveFn(unknown);
              for (const id of unknown) {
                if (!live.has(id)) {
                  const b = oracle.get(id);
                  if (b && !b.terminal) {
                    b.terminal = true;
                    b.terminalSeq = ++oracleSeq;
                  }
                }
              }
            } catch {
              /* fail closed */
            }
            oracleReleaseTerminal(sid, max);
          }
        }
        let expectedOk = false;
        if (oracleSessionIds(sid).length < max) {
          oracle.set(tid, {
            sessionId: sid,
            created: false,
            terminal: false,
            delivered: false,
            evicted: false,
            expiresAt: Number.POSITIVE_INFINITY,
            terminalSeq: 0,
            deliveredSeq: 0,
            evictedSeq: 0,
          });
          expectedOk = true;
        }

        // Run real implementation with identical liveDecision
        const actualOk = await reserveTaskBinding(sid, tid, liveFn, useLimit);
        expect(actualOk, `step ${step} reserve ${sid}/${tid}`).toBe(expectedOk);
        knownTasks.push(tid);

        if (actualOk && nextInt(5) !== 0) {
          markTaskCreated(tid);
          const ob = oracle.get(tid);
          if (ob) ob.created = true;
        }
      } else if (op < 52 && knownTasks.length > 0) {
        // markTaskTerminal
        const tid = knownTasks[nextInt(knownTasks.length)] as string;
        markTaskTerminal(tid);
        const ob = oracle.get(tid);
        if (ob && !ob.terminal) {
          ob.terminal = true;
          ob.terminalSeq = ++oracleSeq;
        }
      } else if (op < 68 && knownTasks.length > 0) {
        // markTaskDelivered
        const tid = knownTasks[nextInt(knownTasks.length)] as string;
        markTaskDelivered(tid);
        const ob = oracle.get(tid);
        if (ob?.terminal && !ob.delivered) {
          ob.delivered = true;
          ob.deliveredSeq = ++oracleSeq;
        }
      } else if (op < 76 && knownTasks.length > 0) {
        // dropTaskBinding
        const tid = knownTasks[nextInt(knownTasks.length)] as string;
        dropTaskBinding(tid);
        oracle.delete(tid);
      } else if (op < 84) {
        // releaseSessionBindings
        const sid = sessions[nextInt(sessions.length)] as string;
        releaseSessionBindings(sid);
        for (const id of oracleSessionIds(sid)) {
          const ob = oracle.get(id);
          if (ob && !ob.evicted) oracle.delete(id);
        }
      } else if (op < 92) {
        // abandonSessionBindings
        const sid = sessions[nextInt(sessions.length)] as string;
        const retention = nextInt(3) === 0 ? nextInt(20_000) : undefined;
        abandonSessionBindings(sid, retention);

        const sessionIds = oracleSessionIds(sid);
        if (sessionIds.length > 0) {
          oracleSweep(now);
          const exp = now + (retention ?? DEFAULT_TTL);
          for (const id of oracleSessionIds(sid)) {
            const ob = oracle.get(id);
            if (!ob || ob.evicted) continue;
            ob.evicted = true;
            ob.expiresAt = exp;
            ob.evictedSeq = ++oracleSeq;
          }
          const evicted = [...oracle.entries()]
            .filter(([, b]) => b.evicted)
            .sort(([, a], [, b]) => a.evictedSeq - b.evictedSeq);
          let excess = evicted.length - MAX_EVICTED;
          for (const [id] of evicted) {
            if (excess <= 0) break;
            oracle.delete(id);
            excess--;
          }
        }
      } else if (knownTasks.length > 0) {
        // isTaskVisibleToSession check (triggers lazy expiry if expired)
        const tid = knownTasks[nextInt(knownTasks.length)] as string;
        const viewer =
          nextInt(4) === 0 ? undefined : (sessions[nextInt(sessions.length)] as string);
        const actualVis = isTaskVisibleToSession(tid, viewer);
        const ob = oracle.get(tid);
        let expectedVis = true;
        if (ob) {
          if (ob.evicted && now >= ob.expiresAt) {
            oracle.delete(tid);
            expectedVis = true;
          } else {
            expectedVis = ob.sessionId === viewer;
          }
        }
        expect(actualVis, `step ${step} visibility ${tid} for ${String(viewer)}`).toBe(expectedVis);
      }

      // After EVERY operation: verify zero invariant violations and exact stats match!
      const inv = checkTaskSessionBindingInvariantsForTests();
      expect(inv.ok, `step ${step} invariants: ${inv.errors.join('; ')}`).toBe(true);
      expect(getTaskSessionBindingStats(), `step ${step} stats`).toEqual(oracleStats());
    }

    // Verify visibility parity across EVERY known task at the end.
    for (const tid of knownTasks) {
      const ob = oracle.get(tid);
      const owner = ob?.sessionId ?? 's0';
      const actualOwner = isTaskVisibleToSession(tid, owner);
      const expectedOwner =
        !ob || (ob.evicted && now >= ob.expiresAt) ? true : ob.sessionId === owner;
      if (ob?.evicted && now >= ob.expiresAt) oracle.delete(tid);
      expect(actualOwner, `final owner visibility ${tid}`).toBe(expectedOwner);

      const actualNone = isTaskVisibleToSession(tid, undefined);
      const ob2 = oracle.get(tid);
      expect(actualNone, `final undefined visibility ${tid}`).toBe(!ob2);
    }

    // Drain everything: release all sessions + advance past TTL + trigger sweep.
    for (const sid of sessions) releaseSessionBindings(sid);
    now += DEFAULT_TTL + SWEEP_INTERVAL + 1_000;
    vi.setSystemTime(now);
    await reserveTaskBinding('cleanup', 'cleanup-task', noneLive);
    dropTaskBinding('cleanup-task');

    expect(getTaskSessionBindingStats()).toEqual({ boundTasks: 0, trackedSessions: 0 });
    expect(checkTaskSessionBindingInvariantsForTests()).toEqual({
      ok: true,
      errors: [],
      evictedCount: 0,
      terminalDeliveredCount: 0,
      terminalOtherCount: 0,
    });
  });

  it('preserves FIFO order and linked-list invariants across sustained rotation with middle deletions and sweeps', async () => {
    vi.useFakeTimers();
    let now = 1_700_000_000_000;
    vi.setSystemTime(now);

    // 1. Terminal queues: sustained rotation with head release, middle deletion, tail deletion,
    //    and undelivered -> delivered promotion.
    const CAP = 50;
    configureTaskSessionBindingsForTests({ maxPerSession: CAP, reset: true });
    const deliveredQueue: string[] = [];
    const otherQueue: string[] = [];

    for (let i = 0; i < CAP; i++) {
      const id = `rot-t-${i}`;
      expect(await bind('rot-sess', id)).toBe(true);
      markTaskTerminal(id);
      if (i % 2 === 0) {
        markTaskDelivered(id);
        deliveredQueue.push(id);
      } else {
        otherQueue.push(id);
      }
    }

    for (let step = 0; step < 500; step++) {
      // Occasionally delete an arbitrary middle or tail element from either queue.
      if (step % 5 === 0 && deliveredQueue.length > 3) {
        const midIdx = Math.floor(deliveredQueue.length / 2);
        const [removed] = deliveredQueue.splice(midIdx, 1);
        dropTaskBinding(removed as string);
        expect(isTaskVisibleToSession(removed as string, 'other')).toBe(true);
      }
      if (step % 7 === 0 && otherQueue.length > 3) {
        const tailId = otherQueue.pop() as string;
        dropTaskBinding(tailId);
        expect(isTaskVisibleToSession(tailId, 'other')).toBe(true);
      }
      // Occasionally promote a middle undelivered terminal task to delivered.
      if (step % 6 === 0 && otherQueue.length > 2) {
        const midIdx = Math.floor(otherQueue.length / 2);
        const [promoted] = otherQueue.splice(midIdx, 1);
        markTaskDelivered(promoted as string);
        deliveredQueue.push(promoted as string);
      }

      // Reserve a new binding: if at cap, exact FIFO head (delivered first, then other) releases.
      const totalBefore = deliveredQueue.length + otherQueue.length;
      const expectedReleased =
        totalBefore >= CAP ? (deliveredQueue.shift() ?? otherQueue.shift()) : undefined;
      const nextId = `rot-n-${step}`;
      expect(await bind('rot-sess', nextId)).toBe(true);
      if (expectedReleased !== undefined) {
        expect(isTaskVisibleToSession(expectedReleased, 'other')).toBe(true);
      }
      // Verify current heads of both queues remain bound.
      if (deliveredQueue[0] !== undefined) {
        expect(isTaskVisibleToSession(deliveredQueue[0], 'other')).toBe(false);
      }
      if (otherQueue[0] !== undefined) {
        expect(isTaskVisibleToSession(otherQueue[0], 'other')).toBe(false);
      }

      markTaskTerminal(nextId);
      if (step % 3 === 0) {
        markTaskDelivered(nextId);
        deliveredQueue.push(nextId);
      } else {
        otherQueue.push(nextId);
      }

      if (step % 25 === 0) {
        const inv = checkTaskSessionBindingInvariantsForTests();
        expect(inv.ok, `terminal rotation step ${step}: ${inv.errors.join('; ')}`).toBe(true);
      }
    }

    // Drain remaining terminal tasks one-by-one using live replacements and verify exact FIFO order.
    const expectedDrainOrder = [...deliveredQueue, ...otherQueue];
    // Pad up to CAP with live tasks first so each subsequent live task evicts exactly one terminal task.
    let liveSeq = 0;
    while (expectedDrainOrder.length + liveSeq < CAP) {
      expect(await bind('rot-sess', `pad-live-${liveSeq++}`)).toBe(true);
    }
    for (const expectedId of expectedDrainOrder) {
      expect(isTaskVisibleToSession(expectedId, 'other')).toBe(false);
      expect(await bind('rot-sess', `drain-live-${liveSeq++}`)).toBe(true);
      expect(isTaskVisibleToSession(expectedId, 'other')).toBe(true);
    }
    expect(checkTaskSessionBindingInvariantsForTests().ok).toBe(true);

    // 2. Evicted queue: sustained rotation with middle deletions + cursor-safe sweep deleting
    //    alternating expired entries in-place during iteration.
    const EV_CAP = 60;
    configureTaskSessionBindingsForTests({ maxEvicted: EV_CAP, ttlMs: 100_000, reset: true });
    const evictedQueue: Array<{ id: string; expiresAt: number }> = [];

    for (let step = 0; step < 600; step++) {
      const sid = `ev-rot-s-${step}`;
      const tid = `ev-rot-t-${step}`;
      const retention = step % 3 === 0 ? 10_000 : 500_000;
      expect(await bind(sid, tid)).toBe(true);
      abandonSessionBindings(sid, retention);
      evictedQueue.push({ id: tid, expiresAt: now + retention });

      while (evictedQueue.length > EV_CAP) {
        const dropped = evictedQueue.shift() as { id: string; expiresAt: number };
        expect(isTaskVisibleToSession(dropped.id, 'other')).toBe(true);
      }

      // Delete an arbitrary middle evicted entry directly.
      if (step % 4 === 0 && evictedQueue.length > 5) {
        const midIdx = Math.floor(evictedQueue.length / 2);
        const [removed] = evictedQueue.splice(midIdx, 1);
        dropTaskBinding((removed as { id: string }).id);
        expect(isTaskVisibleToSession((removed as { id: string }).id, 'other')).toBe(true);
      }

      // Every 100 steps, advance past SWEEP_INTERVAL_MS so sweep() deletes expired entries mid-list.
      if (step > 0 && step % 100 === 0) {
        now += 65_000;
        vi.setSystemTime(now);
        // Trigger sweep via reserveTaskBinding on an unrelated session.
        expect(await bind('sweep-trigger', `sweep-${step}`)).toBe(true);
        dropTaskBinding(`sweep-${step}`);

        for (let i = evictedQueue.length - 1; i >= 0; i--) {
          const entry = evictedQueue[i] as { id: string; expiresAt: number };
          if (now >= entry.expiresAt) {
            expect(isTaskVisibleToSession(entry.id, 'other')).toBe(true);
            evictedQueue.splice(i, 1);
          }
        }
        const inv = checkTaskSessionBindingInvariantsForTests();
        expect(inv.ok, `evicted sweep step ${step}: ${inv.errors.join('; ')}`).toBe(true);
        expect(inv.evictedCount).toBe(evictedQueue.length);
      }
    }

    for (const entry of evictedQueue) {
      expect(isTaskVisibleToSession(entry.id, 'other')).toBe(false);
    }
    const finalInv = checkTaskSessionBindingInvariantsForTests();
    expect(finalInv).toEqual({
      ok: true,
      errors: [],
      evictedCount: evictedQueue.length,
      terminalDeliveredCount: 0,
      terminalOtherCount: 0,
    });
  });
});
