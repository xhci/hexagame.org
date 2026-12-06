// Run by test/changes.test.ts as a process of its own, and killed by it.
// Starts a game in the database named on the command line and saves a move
// to it over and over, as fast as it can. After each save has returned it
// writes the game's move count to stdout: that line is the player being told.

import { writeSync } from 'node:fs';
import { SqliteStore } from '../../backend/sqlite-store.ts';
import { addPlayer, applyAction, newGame } from '../../shared/game.ts';

const store = new SqliteStore(process.argv[2]);
const state = newGame('killed');
for (const name of ['Ada', 'Bo', 'Cy']) addPlayer(state, name, `token-${name}`);
store.insertGame(state, 1_000_000);
applyAction(state, 0, { action: 'start' }, Math.random);
state.moves = 0;
store.saveGame(state, 1_000_000);
for (let moves = 1; ; moves++) {
  const game = store.getGame('killed', 0)!;
  game.moves = moves;
  game.log.push(`Move ${moves}`);
  // The clock moves too, so that some saves are whole and most are changes.
  store.saveGame(game, 1_000_000 + moves);
  writeSync(1, `${moves}\n`);
}
