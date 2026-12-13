import { spawn } from 'node:child_process';
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  assertPortFree,
  buildFrontendServerArgs,
  drainServerStdout,
  mergeNodeOptions,
  resolveE2EPort,
  spawnOrphanWatchdog,
} from '../e2e.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pid: number, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!pidAlive(pid)) {
      return true;
    }
    await sleep(100);
  }
  return !pidAlive(pid);
}

describe('plumbus e2e lifecycle helpers', () => {
  describe('buildFrontendServerArgs', () => {
    it('defaults to next dev and switches to next start when prod is true', () => {
      expect(buildFrontendServerArgs('3001')).toEqual(['next', 'dev', '--port', '3001']);
      expect(buildFrontendServerArgs('3001', false)).toEqual(['next', 'dev', '--port', '3001']);
      expect(buildFrontendServerArgs('3001', true)).toEqual(['next', 'start', '--port', '3001']);
    });
  });

  describe('mergeNodeOptions', () => {
    it('adds the heap cap when NODE_OPTIONS is unset', () => {
      expect(mergeNodeOptions(undefined, 4096)).toBe('--max-old-space-size=4096');
    });

    it('appends the heap cap to existing options', () => {
      expect(mergeNodeOptions('--enable-source-maps', 4096)).toBe(
        '--enable-source-maps --max-old-space-size=4096',
      );
    });

    it('respects a caller-provided heap cap', () => {
      expect(mergeNodeOptions('--max-old-space-size=8192', 4096)).toBe('--max-old-space-size=8192');
    });
  });

  describe('resolveE2EPort', () => {
    it('uses the explicit --port flag', () => {
      expect(resolveE2EPort('8080', {})).toBe(8080);
    });

    it('falls back to PLUMBUS_E2E_PORT', () => {
      expect(resolveE2EPort(undefined, { PLUMBUS_E2E_PORT: '9090' })).toBe(9090);
    });

    it('prefers the flag over env', () => {
      expect(resolveE2EPort('4000', { PLUMBUS_E2E_PORT: '9090' })).toBe(4000);
    });

    it('rejects missing values', () => {
      expect(() => resolveE2EPort(undefined, {})).toThrow(/--port is required/);
    });

    it('rejects out-of-range ports', () => {
      expect(() => resolveE2EPort('0', {})).toThrow(/Invalid port/);
      expect(() => resolveE2EPort('70000', {})).toThrow(/Invalid port/);
    });
  });

  describe('assertPortFree', () => {
    it('resolves for a free port and rejects with guidance for a busy one', async () => {
      const blocker = net.createServer();
      const port: number = await new Promise((resolvePort) => {
        blocker.listen(0, '127.0.0.1', () => {
          const address = blocker.address();
          resolvePort(typeof address === 'object' && address ? address.port : 0);
        });
      });

      try {
        await expect(assertPortFree(port)).rejects.toThrow(/already in use.*orphaned/s);
      } finally {
        await new Promise((resolveClose) => blocker.close(() => resolveClose(undefined)));
      }

      await expect(assertPortFree(port)).resolves.toBeUndefined();
    });
  });

  describe('spawnOrphanWatchdog', () => {
    it('reaps the server group when the CLI process disappears, escalating to SIGKILL', async () => {
      // Detached long-runner standing in for the `next dev` group leader.
      // It ignores SIGTERM so the test proves the watchdog's escalation path.
      const fakeServer = spawn(
        process.execPath,
        ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
        {
          detached: true,
          stdio: 'ignore',
        },
      );
      // Short-lived process standing in for a SIGKILLed CLI.
      const fakeCli = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 200);'], {
        stdio: 'ignore',
      });

      const serverPid = fakeServer.pid;
      const cliPid = fakeCli.pid;
      expect(serverPid).toBeTypeOf('number');
      expect(cliPid).toBeTypeOf('number');
      if (!serverPid || !cliPid) {
        return;
      }

      try {
        spawnOrphanWatchdog(cliPid, serverPid);
        // ~1s to notice the dead CLI + 5s SIGTERM grace + 1s tick to SIGKILL.
        expect(await waitUntilDead(serverPid, 10_000)).toBe(true);
      } finally {
        try {
          process.kill(-serverPid, 'SIGKILL');
        } catch {
          // Reaped by the watchdog — the expected outcome.
        }
      }
    }, 15_000);

    it('exits by itself once the server group is gone', async () => {
      const fakeServer = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 100);'], {
        detached: true,
        stdio: 'ignore',
      });
      const serverPid = fakeServer.pid;
      expect(serverPid).toBeTypeOf('number');
      if (!serverPid) {
        return;
      }

      const watchdogPid = spawnOrphanWatchdog(process.pid, serverPid);
      expect(watchdogPid).toBeTypeOf('number');
      if (!watchdogPid) {
        return;
      }

      expect(await waitUntilDead(watchdogPid, 5000)).toBe(true);
    }, 10_000);
  });

  describe('drainServerStdout', () => {
    // A stand-in for `next dev`: stdout in blocking mode (as Next's native bindings
    // set it), 400 KB of request-log-sized lines, then a marker on stderr.
    const FAKE_SERVER = `
      process.stdout._handle?.setBlocking?.(true);
      const line = 'GET /page 200 in 12ms'.padEnd(99, '.') + '\\n';
      for (let i = 0; i < 4000; i++) process.stdout.write(line);
      process.stderr.write('done\\n');
    `;

    function runFakeServer(drain: boolean, waitMs: number): Promise<boolean> {
      const child = spawn(process.execPath, ['-e', FAKE_SERVER], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (drain) drainServerStdout(child);
      return new Promise((resolveDone) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolveDone(false);
        }, waitMs);
        child.stderr?.on('data', (data: Buffer) => {
          if (!data.toString().includes('done')) return;
          clearTimeout(timer);
          child.kill('SIGKILL');
          resolveDone(true);
        });
      });
    }

    it.skipIf(process.platform === 'win32')(
      'a server writing to a stdout nobody reads stops after the pipe fills',
      async () => {
        expect(await runFakeServer(false, 2_000)).toBe(false);
      },
    );

    it.skipIf(process.platform === 'win32')(
      'keeps the server writing past the pipe buffer when stdout is drained',
      async () => {
        expect(await runFakeServer(true, 10_000)).toBe(true);
      },
    );
  });
});
