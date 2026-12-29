declare module 'redis' {
  export function createClient(opts: {
    url?: string;
    socket?: {
      host?: string;
      port?: number;
      connectTimeout?: number;
      reconnectStrategy?: (retries: number) => number | Error;
    };
    disableOfflineQueue?: boolean;
    password?: string;
  }): {
    isReady: boolean;
    isOpen: boolean;
    on(event: string, handler: (...args: unknown[]) => void): unknown;
    disconnect(): Promise<void>;
    connect(): Promise<void>;
    lPush(key: string, elements: string | string[]): Promise<number>;
    rPopLPush(source: string, dest: string): Promise<string | null>;
    lRem(key: string, count: number, value: string): Promise<number>;
    lRange(key: string, start: number, stop: number): Promise<string[]>;
    lLen(key: string): Promise<number>;
    zAdd(
      key: string,
      members: { score: number; value: string }[],
      options?: { NX?: true },
    ): Promise<number>;
    zRangeByScore(
      key: string,
      min: number | string,
      max: number | string,
      options?: { LIMIT?: { offset: number; count: number } },
    ): Promise<string[]>;
    zRem(key: string, member: string): Promise<number>;
    zCard(key: string): Promise<number>;
    hLen(key: string): Promise<number>;
    zScore(key: string, member: string): Promise<number | null>;
    ping(): Promise<string>;
    eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
    quit(): Promise<unknown>;
  };
}
