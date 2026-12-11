// What the WebSocket's messages are for, which their types can't say: a title
// and a summary for each, a description where one helps, and examples. The
// messages' fields, and what each field means, are their types' (shared/
// protocol.ts and shared/game.ts).
//
// The types keep this in step with the code: a message missing here, or one
// here that the server doesn't take, is a type error, and so is an example
// that isn't a message of its kind. Write {{name}} for a number the server
// keeps: FACTS in spec.ts puts it in.

import { NAME_TAKEN } from '../../shared/game.ts';
import { PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from '../../shared/protocol.ts';

interface Example<Payload> {
  name?: string;
  summary?: string;
  payload: Payload;
}

interface MessageWords<Payload> {
  title: string;
  summary?: string;
  description?: string;
  examples?: Example<Payload>[];
}

/** An operation of the spec: one or more messages, sent or received for one purpose. */
interface Operation {
  id: string;
  title: string;
  summary: string;
}

type ServerType = ServerMessage['type'];

/**
 * The groups a client's messages are shown in, in order. Sending the messages
 * of a group is one operation, which the server answers with `replies`.
 */
export const CLIENT_GROUPS = {
  seats: {
    description: 'Taking a seat, and getting the whole view.',
    operation: {
      id: 'takeSeat',
      title: 'Take a seat',
      summary: 'Create a game, join one, open the next one, or ask for the whole view again.',
    },
    replies: ['joined', 'state', 'error'],
  },
  lobby: {
    description: 'Before the game starts.',
    operation: {
      id: 'playLobby',
      title: 'Set up the lobby',
      summary: 'Choose a color and the numbers, seat or remove bots, and start.',
    },
    replies: ['update', 'state', 'error'],
  },
  turns: {
    description: 'Setup, and each turn of play.',
    operation: {
      id: 'playTurn',
      title: 'Play a turn',
      summary: 'Place the starting pieces, roll, build, play cards and end the turn.',
    },
    replies: ['update', 'state', 'error'],
  },
  trading: {
    description: 'With the supply, and between players.',
    operation: {
      id: 'trade',
      title: 'Trade',
      summary: 'Trade with the supply, and make and answer offers to other players.',
    },
    replies: ['update', 'state', 'error'],
  },
} satisfies Record<string, { description: string; operation: Operation; replies: ServerType[] }>;

/** The group the server's messages are shown in. */
export const SERVER_GROUP = { name: 'server', description: 'What the server sends.' };

type ClientWords = {
  [Action in ClientMessage['action']]: MessageWords<Extract<ClientMessage, { action: Action }>> & {
    group: keyof typeof CLIENT_GROUPS;
  };
};

type ServerWords = {
  [Type in ServerType]: MessageWords<Extract<ServerMessage, { type: Type }>> & {
    /** Sending this message, as an operation. */
    operation: Operation;
  };
};

/** The socket itself. */
export const CHANNEL = {
  title: 'A seat at a game',
  description:
    'One socket holds one seat, at one game. Open it with a ticket from `POST /queue`, and take a seat ' +
    'with `create` or `join` within {{seatTime}}. Every message either way is one JSON object.',
};

const GAME_ID = 'a7k3m9pqrst';
const TOKEN = '0f3c2a9be41d7c5a8f6e0b1d2c3a4f5e';

/** What a client sends, in the order the spec shows it. */
export const CLIENT_MESSAGES: ClientWords = {
  create: {
    group: 'seats',
    title: 'Create a game',
    summary: 'Opens a new lobby with you in its first seat.',
    examples: [{ name: 'program', payload: { action: 'create', name: 'Robo', program: true } }],
  },
  join: {
    group: 'seats',
    title: 'Join a game',
    summary: 'Takes a new seat by name, or takes back your seat with its token.',
    description:
      'With `token`, the seat that token holds, even from another connection. With `rejoin`, the seat of ' +
      'the away player whose rejoin code it is. Otherwise a new seat, under `name`, while the game is in ' +
      'its lobby. A person’s `join` takes the last bot seat of a full lobby.',
    examples: [
      {
        name: 'newSeat',
        summary: 'A new seat',
        payload: { action: 'join', gameId: GAME_ID, name: 'Robo', program: true },
      },
      {
        name: 'back',
        summary: 'Back to your seat',
        payload: { action: 'join', gameId: GAME_ID, token: TOKEN, program: true },
      },
    ],
  },
  playAgain: {
    group: 'seats',
    title: 'Play again',
    summary: 'From a finished game, opens a new lobby with the same numbers and takes its first seat.',
    description:
      'Everyone at the finished game sees the new lobby in `nextGame`, and can join it like any game. If ' +
      'someone has opened it already, this does nothing: join theirs.',
    examples: [{ payload: { action: 'playAgain' } }],
  },
  sync: {
    group: 'seats',
    title: 'Send the whole view',
    summary: 'Asks for your whole view again, after a skipped update number.',
    examples: [{ payload: { action: 'sync' } }],
  },

  color: {
    group: 'lobby',
    title: 'Choose a color',
    summary: 'Takes one of the {{colors}} colors, unless another player chose it.',
    examples: [{ payload: { action: 'color', color: 2 } }],
  },
  numbers: {
    group: 'lobby',
    title: 'Choose the numbers',
    summary: 'Lays the production numbers out as on the standard board, or at random.',
    examples: [{ payload: { action: 'numbers', numbers: 'random' } }],
  },
  addBot: {
    group: 'lobby',
    title: 'Add a bot',
    summary: 'Seats one of the server’s bots, while fewer than {{botPeople}} people are seated.',
    examples: [{ payload: { action: 'addBot' } }],
  },
  removeBot: {
    group: 'lobby',
    title: 'Remove a bot',
    summary: 'Takes one of the server’s bots out of the lobby.',
    description:
      'The seats after it move up one, and their connections are sent their whole view again. `name` ' +
      'says which bot, since another player’s Remove can move it to another seat before this one is read.',
    examples: [{ payload: { action: 'removeBot', player: 1, name: 'Bot Ada' } }],
  },
  start: {
    group: 'lobby',
    title: 'Start',
    summary: 'Lays out the board, shuffles the deck and rolls for who goes first. Needs {{minPlayers}} players.',
    examples: [{ payload: { action: 'start' } }],
  },

  place: {
    group: 'turns',
    title: 'Place a starting Outpost',
    summary: 'In setup, your Outpost for this round, on an open corner. A Path beside it follows.',
    examples: [{ payload: { action: 'place', corner: 17 } }],
  },
  roll: {
    group: 'turns',
    title: 'Roll the dice',
    summary: 'Starts your turn.',
    examples: [{ payload: { action: 'roll' } }],
  },
  discard: {
    group: 'turns',
    title: 'Discard',
    summary: 'After a 7, gives up the number of cards `discards` asks of your seat.',
    examples: [{ payload: { action: 'discard', resources: { clay: 2, rock: 2 } } }],
  },
  raider: {
    group: 'turns',
    title: 'Move the Raider',
    summary: 'After a 7 or a Cavalry Card, moves the Raider to another tile and robs a player beside it.',
    examples: [{ payload: { action: 'raider', tile: 4, victim: 2 } }],
  },
  link: {
    group: 'turns',
    title: 'Build a Path',
    summary: 'In setup, the Path beside your new Outpost. In play, a Path you pay for, or a free one.',
    examples: [{ payload: { action: 'link', link: 23 } }],
  },
  build: {
    group: 'turns',
    title: 'Build an Outpost',
    summary: 'On an open corner at the end of your Path.',
    examples: [{ payload: { action: 'build', corner: 30 } }],
  },
  upgrade: {
    group: 'turns',
    title: 'Upgrade to a Town',
    summary: 'Turns one of your Outposts into a Town.',
    examples: [{ payload: { action: 'upgrade', corner: 17 } }],
  },
  pickup: {
    group: 'turns',
    title: 'Pick a piece up',
    summary: 'Takes back a piece placed this turn, and what it cost, by its corner or its edge.',
    description:
      'Only until you roll, trade or play a card. In setup, picking up the Outpost takes its Path, and the ' +
      'cards it paid out, with it.',
    examples: [{ payload: { action: 'pickup', link: 23 } }],
  },
  buyProgress: {
    group: 'turns',
    title: 'Buy a Progress Card',
    summary: 'Takes the top card of the deck for {{progressCost}}.',
    examples: [{ payload: { action: 'buyProgress' } }],
  },
  playCard: {
    group: 'turns',
    title: 'Play an Action Card',
    summary: 'One a turn, before or after the roll, and not on the turn it was bought.',
    examples: [{ name: 'seizure', payload: { action: 'playCard', card: 1, resource: 'grain' } }],
  },
  reveal: {
    group: 'turns',
    title: 'Reveal Achievement Cards',
    summary: 'Shows your hidden Achievement Cards to win, on your turn, when they bring you to {{winPoints}} Points.',
    examples: [{ payload: { action: 'reveal' } }],
  },
  end: {
    group: 'turns',
    title: 'End the turn',
    summary: 'Ends your setup turn once its Path is down, or your turn of play. Open offers close.',
    examples: [{ payload: { action: 'end' } }],
  },

  supply: {
    group: 'trading',
    title: 'Trade with the supply',
    summary: 'Gives 4, 3 or 2 of one resource for 1 of another, by your Trading Posts.',
    examples: [{ payload: { action: 'supply', give: 'timber', get: 'rock' } }],
  },
  offer: {
    group: 'trading',
    title: 'Make an offer',
    summary: 'Offers cards for cards. It replaces any offer of yours that is open.',
    description:
      'Made by the player whose turn it is, it is open to everyone else; made by anyone else, to the ' +
      'player whose turn it is. No resource may be on both sides. It closes after {{offerTime}}, or when ' +
      'the turn ends.',
    examples: [{ payload: { action: 'offer', give: { timber: 2 }, want: { rock: 1 } } }],
  },
  cancelOffer: {
    group: 'trading',
    title: 'Withdraw your offer',
    examples: [{ payload: { action: 'cancelOffer' } }],
  },
  accept: {
    group: 'trading',
    title: 'Accept an offer',
    summary: 'Trades at once with the player whose turn it is; from anyone else, says yes.',
    examples: [{ payload: { action: 'accept', offer: 3 } }],
  },
  reject: {
    group: 'trading',
    title: 'Reject an offer',
    examples: [{ payload: { action: 'reject', offer: 3 } }],
  },
  trade: {
    group: 'trading',
    title: 'Complete a trade',
    summary: 'The player whose turn it is trades their offer with one of the players who accepted it.',
    examples: [{ payload: { action: 'trade', offer: 3, player: 2 } }],
  },
};

/** What the server sends, in the order the spec shows it. */
export const SERVER_MESSAGES: ServerWords = {
  joined: {
    title: 'Seat taken',
    summary: 'The connection holds a seat. Its whole view follows, as `state`.',
    operation: { id: 'tellSeat', title: 'Seat taken', summary: 'The connection has a seat; its whole view follows.' },
    examples: [{ payload: { type: 'joined', gameId: GAME_ID, token: TOKEN, protocol: PROTOCOL_VERSION } }],
  },
  state: {
    title: 'The whole view',
    summary: 'Your whole view of the game. Update numbers start again from it.',
    description:
      'Sent when you take a seat, on `sync`, and when a seat is taken out of the lobby, which moves the ' +
      'seats after it up one (`you` changes).',
    operation: {
      id: 'sendView',
      title: 'The whole view',
      summary: 'Sent on taking a seat, on `sync`, and when a seat moves.',
    },
  },
  update: {
    title: 'What changed',
    summary: 'The parts of your view that a change to the game changed.',
    description:
      'Sent to every seated connection after every change, so the one that made a move always hears ' + 'back.',
    operation: {
      id: 'sendChanges',
      title: 'What changed',
      summary: 'Sent to every seated connection after each change to the game, whoever made it.',
    },
    examples: [
      {
        name: 'roll',
        summary: 'Seat 1 rolled 3 and 5, and the dice and the log changed.',
        payload: {
          type: 'update',
          seq: 12,
          now: 1797000000000,
          event: { player: 1, action: 'roll' },
          changes: { at: { rolled: { set: [3, 5] }, log: { shift: 0, push: ['Bo rolled 3 + 5 = 8.'] } } },
        },
      },
    ],
  },
  error: {
    title: 'A refusal',
    summary: 'The last message was refused, and nothing changed.',
    operation: {
      id: 'refuse',
      title: 'A refusal',
      summary: 'The move or request was refused, and nothing changed.',
    },
    examples: [
      { payload: { type: 'error', code: 'refused', message: 'Roll the dice first.' } },
      { payload: { type: 'error', code: 'nameTaken', message: NAME_TAKEN } },
    ],
  },
};
