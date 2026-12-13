import { afterEach, describe, expect, it } from 'vitest';
import {
  abandonSessionBindings,
  configureTaskSessionBindingsForTests,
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

  it('caps bindings retained for evicted sessions process-wide (oldest first)', async () => {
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
  });
});
