// Types for test-server.mjs, for the tests written in TypeScript that use it.

export function sleep(ms: number): Promise<void>;
export function until(predicate: () => unknown, timeout?: number, description?: string): Promise<void>;

/**
 * A built server (dist/server.js) on a free local port, with a database of
 * its own. `env` adds to its environment.
 */
export function testServer(env?: Record<string, string>): Promise<{
  directory: string;
  database: string;
  origin: string;
  wsUrl: string;
  readonly pid: number | undefined;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Stops the server and deletes its database. */
  dispose(): Promise<void>;
}>;
