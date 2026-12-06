// Fuzzing the bot games: the test in test/changes.test.ts that plays whole
// games of bots, over and over, each time with a seed nobody chose.
//
//   npm run fuzz
//   npm run fuzz -- --minutes 60 --jobs 4
//   npm run fuzz -- --numbers random
//
// CI plays that test with one seed, so a deploy never waits on chance. This
// plays it with as many seeds as there is time for, on a developer's machine,
// and is never run by CI. Each run is a process of its own, `node --test`
// with BOT_GAMES_SEED set, so a failure here is a failure there, and the
// command it prints plays the same games again.
//
// A run fails when a save does not load back as it was saved, here or after
// a kill; when the server refuses a move the bots chose by the rules; when
// anything throws; or when it takes longer than --timeout.
//
// A failure's whole output is written to fuzz-results/<seed>.log. A seed that
// fails is worth an issue, and once the bug is fixed, a place among the seeds
// the test always plays.
//
// Options:
//   --jobs N       runs at once (default: one fewer than the cores, at least 1)
//   --runs N       stop after this many runs (default: no limit)
//   --minutes M    stop starting runs after this long (default: no limit)
//   --timeout S    seconds a run may take before it counts as hung (default 120)
//   --stop         stop at the first failure, rather than carry on
//   --out DIR      where failures' output goes (default fuzz-results)
//   --numbers L    how the games lay out their production numbers:
//                  standard (the default) or random. Passed on as BOT_GAMES_NUMBERS.
//
// Ctrl-C stops starting runs and waits for those under way; a second Ctrl-C
// kills them. SIGTERM, or the terminal closing, kills them at once, and so
// does this script ending any other way. It exits 1 if any run failed.

import { spawn, spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { availableParallelism, constants } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_FILE = 'test/changes.test.ts';
const TEST_NAME = 'whole games of bots';

const { values: options } = parseArgs({
  options: {
    jobs: { type: 'string', default: String(Math.max(1, availableParallelism() - 1)) },
    runs: { type: 'string' },
    minutes: { type: 'string' },
    timeout: { type: 'string', default: '120' },
    stop: { type: 'boolean', default: false },
    out: { type: 'string', default: 'fuzz-results' },
    numbers: { type: 'string', default: 'standard' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (options.help) {
  console.log(
    'Usage: npm run fuzz -- [--jobs N] [--runs N] [--minutes M] [--timeout S] [--stop] [--out DIR] ' +
      '[--numbers standard|random]',
  );
  process.exit(0);
}

/** A whole number above zero from an option, or `fallback` if it was not given. */
function count(name, fallback = Infinity) {
  const text = options[name];
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!(value > 0) || (name !== 'minutes' && !Number.isInteger(value))) {
    console.error(`--${name} must be ${name === 'minutes' ? 'a number' : 'a whole number'} above 0, not "${text}".`);
    process.exit(2);
  }
  return value;
}

const jobs = count('jobs');
const maxRuns = count('runs');
const deadline = Date.now() + count('minutes') * 60_000;
const timeoutMs = count('timeout') * 1000;
const outDir = resolve(root, options.out);
if (!['standard', 'random'].includes(options.numbers)) {
  console.error(`--numbers must be standard or random, not "${options.numbers}".`);
  process.exit(2);
}
/**
 * What a run's environment adds besides the seed, as it is written before a
 * command. Standard too, so that a replay ignores what the shell has exported.
 */
const numbersEnv = `BOT_GAMES_NUMBERS=${options.numbers} `;

const started = Date.now();
let runs = 0;
let passed = 0;
/** Failed runs: their seed, what went wrong in a line, and where the rest is. */
const failures = [];
const running = new Set();
/** Runs this script killed itself, not for hanging: their end is no failure. */
const killedHere = new Set();
let stopping = false;
/** How many times Ctrl-C has been pressed. `--stop` stops the runs too, but is not one. */
let interrupts = 0;
/** The signal that killed this script, if one did: SIGTERM or SIGHUP. */
let killedBy = null;

const elapsed = () => {
  const s = Math.floor((Date.now() - started) / 1000);
  const two = n => String(n).padStart(2, '0');
  return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
};
const status = () =>
  `${elapsed()}  ${passed + failures.length} runs, ${failures.length} failed, ${running.size} under way`;

/** Kills a run and the test process it started. Synchronous, so that it works as this script exits. */
function kill(child) {
  if (process.platform === 'win32') {
    // Windows has no process groups to signal: end the run's tree instead.
    // If it has gone already, taskkill says so, to nobody.
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // It has gone already.
  }
}

/** Kills every run under way, as no failure of theirs. */
function killAll() {
  for (const child of running) {
    killedHere.add(child);
    kill(child);
  }
}

/** A path as short as it can be put: from here, if it is under here. */
function shown(path) {
  const near = relative(process.cwd(), path);
  return near.startsWith('..') ? path : near;
}

/** The first line of the output that says what failed, or else the signal the run died by. */
function firstError(output, signal) {
  const lines = output.split('\n').map(line => line.trim());
  const failing = lines.findIndex(line => line.startsWith('✖ failing tests'));
  const from = failing >= 0 ? lines.slice(failing) : lines;
  return (
    from.find(line => /Error|refused|Expected|assert/i.test(line)) ??
    from.find(line => line.startsWith('✖')) ??
    (signal ? `died by ${signal}` : 'no message')
  );
}

/** Plays the test once with this seed, and settles when it is done. */
function play(seed) {
  return new Promise(done => {
    const child = spawn(process.execPath, ['--test', '--test-name-pattern', TEST_NAME, TEST_FILE], {
      cwd: root,
      env: { ...process.env, BOT_GAMES_SEED: String(seed), BOT_GAMES_NUMBERS: options.numbers },
      stdio: ['ignore', 'pipe', 'pipe'],
      // A group of its own, so that Ctrl-C in the terminal reaches only this
      // script, and a kill reaches the process `node --test` starts as well.
      // On Windows: a console of its own, for the same Ctrl-C, kept hidden.
      detached: true,
      windowsHide: true,
    });
    running.add(child);
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk;
    });
    child.stderr.on('data', chunk => {
      output += chunk;
    });
    let hung = false;
    const timer = setTimeout(() => {
      hung = true;
      kill(child);
    }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      running.delete(child);
      // Only a run this script killed is let off. One that died by a signal of
      // its own (out of heap, say) failed, whether or not it is time to stop.
      const letOff = killedHere.delete(child) && !hung;
      if (code === 0) {
        passed++;
      } else if (!letOff) {
        const reason = hung ? `took longer than ${timeoutMs / 1000} s` : firstError(output, signal);
        mkdirSync(outDir, { recursive: true });
        const log = join(outDir, `${seed}.log`);
        writeFileSync(
          log,
          `${numbersEnv}BOT_GAMES_SEED=${seed}\nexit ${code ?? signal}${hung ? ' (hung)' : ''}\n\n${output}`,
        );
        failures.push({ seed, reason, log });
        console.log(`\nFAILED  ${numbersEnv}BOT_GAMES_SEED=${seed}: ${reason}`);
        console.log(`        output: ${shown(log)}`);
        console.log(`        again:  ${numbersEnv}BOT_GAMES_SEED=${seed} node --test ${TEST_FILE}`);
        if (options.stop) stopping = true;
      }
      done();
    });
  });
}

/** One of the workers: plays seed after seed until it is time to stop. */
async function worker() {
  while (!stopping && runs < maxRuns && Date.now() < deadline) {
    runs++;
    await play(randomInt(0, 2 ** 32));
  }
}

process.on('SIGINT', () => {
  interrupts++;
  if (interrupts > 1) {
    killAll();
    return;
  }
  stopping = true;
  console.log(`\nStopping: waiting for ${running.size} run(s) under way. Ctrl-C again to kill them.`);
});
// A kill, or the terminal closing: there is nobody to wait for, so the runs go now.
for (const signal of ['SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    killedBy = signal;
    stopping = true;
    killAll();
  });
}
// However this script ends, no run outlives it. Each is in a group of its own,
// out of the terminal's reach, and its timeout is kept here.
process.on('exit', () => {
  for (const child of running) kill(child);
});

console.log(
  `Playing "${TEST_NAME}" with random seeds and ${options.numbers} numbers, ${jobs} at a time. Ctrl-C to stop.`,
);
const ticker = setInterval(() => console.log(status()), 30_000);
await Promise.all(Array.from({ length: jobs }, worker));
clearInterval(ticker);

console.log(`\n${status()}`);
if (failures.length) {
  console.log('\nSeeds that failed:');
  for (const { seed, reason, log } of failures) console.log(`  ${seed}  ${reason}  (${shown(log)})`);
  console.log(`\nPlay one again with: ${numbersEnv}BOT_GAMES_SEED=<seed> node --test test/changes.test.ts`);
  process.exitCode = 1;
} else {
  console.log('No failures.');
}
// Killed, it exits as it would have had it not stopped to kill its runs first.
if (killedBy) process.exitCode = 128 + constants.signals[killedBy];
