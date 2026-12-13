export interface VoiceSessionLifecycleConfig {
  maxSessionDurationSeconds?: number;
  idleTimeoutSeconds?: number;
  onIdleTimeout?: () => void | Promise<void>;
  onMaxDuration?: () => void | Promise<void>;
}

export interface VoiceSessionLifecycle {
  bumpActivity(): void;
  start(): void;
  stop(): void;
}

export function createVoiceSessionLifecycle(
  config: VoiceSessionLifecycleConfig = {},
): VoiceSessionLifecycle {
  let startedAt = Date.now();
  let lastActivity = startedAt;
  let timer: ReturnType<typeof setInterval> | undefined;
  let idleTriggered = false;
  let durationTriggered = false;

  return {
    bumpActivity() {
      lastActivity = Date.now();
    },
    start() {
      if (timer) return;
      const hasIdleTimeout =
        config.idleTimeoutSeconds !== undefined && config.idleTimeoutSeconds > 0;
      const hasMaxDuration =
        config.maxSessionDurationSeconds !== undefined && config.maxSessionDurationSeconds > 0;
      if (!hasIdleTimeout && !hasMaxDuration) return;
      startedAt = Date.now();
      lastActivity = startedAt;
      timer = setInterval(() => {
        const now = Date.now();
        if (
          !idleTriggered &&
          hasIdleTimeout &&
          now - lastActivity >= (config.idleTimeoutSeconds as number) * 1000
        ) {
          idleTriggered = true;
          void Promise.resolve(config.onIdleTimeout?.()).catch(() => {});
        }
        if (
          !durationTriggered &&
          hasMaxDuration &&
          now - startedAt >= (config.maxSessionDurationSeconds as number) * 1000
        ) {
          durationTriggered = true;
          void Promise.resolve(config.onMaxDuration?.()).catch(() => {});
        }
      }, 250);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}
