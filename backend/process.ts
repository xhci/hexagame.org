// Which of a machine's game processes this is, and which one a game or a
// ticket for the line belongs to.
//
// A machine may run several game processes, one for each core it can spare.
// Each holds its own games, in memory and in its own database file, and a
// game never moves. So that a proxy can send a request to the process that
// holds its game, the IDs a process makes start with that process's mark: one
// character. Game IDs and tickets both do.
//
// With one process, which is every machine so far, there is nothing to send
// anywhere: it is process 0, its mark is `a`, and nothing else here matters.

/**
 * A process's mark is the character at its number: `a` for process 0, `b`
 * for process 1. It is the alphabet game IDs are written in, which leaves out
 * the characters easily mistaken for one another.
 */
export const PROCESS_MARKS = 'abcdefghjkmnpqrstuvwxyz23456789';
/** A machine can run no more processes than there are marks. */
export const MAX_PROCESSES = PROCESS_MARKS.length;
/**
 * The random characters of a game ID, after its mark: about 49 bits,
 * unguessable enough for a link that lives a few hours.
 */
export const GAME_ID_RANDOM = 10;
/** The hex digits of a ticket for the line, after its mark. */
export const TICKET_HEX = 32;

export interface Processes {
  /** This process's number, from 0. */
  own: number;
  /**
   * How many processes hold games on this machine, counting any still
   * emptying after it was given fewer.
   */
  count: number;
  /**
   * How many of them take new games: those numbered below this. The rest are
   * emptying. Absent means all of them.
   */
  active?: number;
}

/** A machine with one process: every game is its own. */
export const ONE_PROCESS: Processes = { own: 0, count: 1 };

/**
 * Reads PROCESS (this process's number, default 0), PROCESSES (how many
 * there are, default just enough for this one) and ACTIVE_PROCESSES (how many
 * of them take new games, default all) from the environment. Whatever
 * starts the processes sets them.
 */
export function readProcesses(env: Record<string, string | undefined>): Processes {
  const read = (name: string, fallback: number, least: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < least || value > MAX_PROCESSES) {
      throw new Error(`${name} must be a whole number from ${least} to ${MAX_PROCESSES}, not "${raw}".`);
    }
    return value;
  };
  const own = read('PROCESS', 0, 0);
  if (own >= MAX_PROCESSES) throw new Error(`PROCESS must be below ${MAX_PROCESSES}, not ${own}.`);
  const count = read('PROCESSES', own + 1, 1);
  if (own >= count) {
    throw new Error(`PROCESS (${own}) must be below PROCESSES (${count}): processes are numbered from 0.`);
  }
  if (env.ACTIVE_PROCESSES === undefined || env.ACTIVE_PROCESSES === '') return { own, count };
  // More than there are is all of them: PROCESSES may have been set lower by hand.
  return { own, count, active: Math.min(read('ACTIVE_PROCESSES', count, 1), count) };
}

/**
 * Whether this process may make a new game. One that is emptying may not: the
 * proxy sends it no new games, and a game it made would keep it running after
 * its other games ended.
 */
export const takesNewGames = (processes: Processes): boolean => processes.own < (processes.active ?? processes.count);

/** The mark that starts every ID this process makes. */
export const markOf = (processes: Processes): string => PROCESS_MARKS[processes.own];

/** The form of a game ID, with or without its mark. The API spec gives it too. */
export const GAME_ID = new RegExp(`^[${PROCESS_MARKS}]{${GAME_ID_RANDOM},${GAME_ID_RANDOM + 1}}$`);
/** The form of a ticket for the line. The API spec gives it too. */
export const TICKET = new RegExp(`^[${PROCESS_MARKS}][0-9a-f]{${TICKET_HEX}}$`);

/**
 * The process a game ID says made it, or null if no process could have: the
 * ID is not one this server writes. An ID with no mark is from before IDs had
 * them, when there was one process, so it is process 0's.
 */
export function processOfGame(id: string): number | null {
  if (!GAME_ID.test(id)) return null;
  return id.length === GAME_ID_RANDOM ? 0 : PROCESS_MARKS.indexOf(id[0]);
}

/** Whether a string has the form of a ticket for the line, whichever process made it. */
export const isTicket = (ticket: string): boolean => TICKET.test(ticket);

/**
 * Whether a game belongs to another of this machine's processes. It may well
 * exist, so this process must never say that it doesn't: a page told its
 * game is gone forgets its seat. An ID no process here could have made is
 * not elsewhere. It is simply unknown, and may be called gone.
 */
export function elsewhere(processes: Processes, gameId: string): boolean {
  const made = processOfGame(gameId);
  return made !== null && made !== processes.own && made < processes.count;
}

/** The port a process listens on: the first process's, and one more for each after it. */
export const portFor = (base: number, processes: Processes): number => base + processes.own;

/**
 * The database file a process keeps its games in. Process 0 keeps the file
 * as named, which is the one a machine had when it ran a single process, so
 * nothing has to be moved. The others get the same name with their number:
 * `tilemonger.db` becomes `tilemonger-1.db`.
 */
export function databasePathFor(path: string, processes: Processes): string {
  if (processes.own === 0 || path === ':memory:') return path;
  const dot = path.lastIndexOf('.');
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return dot > slash + 1 ? `${path.slice(0, dot)}-${processes.own}${path.slice(dot)}` : `${path}-${processes.own}`;
}
