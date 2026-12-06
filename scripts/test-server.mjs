// Local-only server fixture for the admission rehearsals. Uses a disposable DB.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function until(predicate, timeout = 10_000, description = 'condition') {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await sleep(50);
  }
}

export async function testServer(env = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'hexagame-admission-'));
  const database = join(directory, 'games.db');
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  let child;
  let output = '';
  return {
    directory,
    database,
    origin,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    get pid() {
      return child?.pid;
    },
    async start() {
      output = '';
      child = spawn(process.execPath, ['dist/server.js'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { ...process.env, ...env, HOST: '127.0.0.1', PORT: String(port), DATABASE_PATH: database },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', chunk => {
        output += chunk;
      });
      child.stderr.on('data', chunk => {
        output += chunk;
      });
      await until(
        () => {
          if (child.exitCode !== null) throw new Error(`Server exited: ${output}`);
          return output.includes('Hexagame: http://');
        },
        10_000,
        'server startup',
      );
    },
    async stop() {
      if (!child || child.exitCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const timeout = setTimeout(() => child.kill('SIGKILL'), 7000);
      try {
        await exited;
      } finally {
        clearTimeout(timeout);
      }
    },
    async dispose() {
      await this.stop();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
