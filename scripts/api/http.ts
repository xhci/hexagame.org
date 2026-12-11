// The HTTP requests around the WebSocket: the line for a seat, and the
// server's status (backend/http.ts). Their bodies' schemas are their types,
// in shared/admission.ts; this says which request answers with which, and
// why. Write {{name}} for a number the server keeps: FACTS in spec.ts puts it
// in.

import type { LineStatus, ReturnRequest, ServerStatus, TicketAnswer } from '../../shared/admission.ts';
import { LINE_CHECK_NEAR_MS } from '../../shared/admission.ts';
import { RESERVATION_MS } from '../../backend/limits.ts';

/** The schema of a type in shared/admission.ts or shared/protocol.ts, or of one they use. */
const type = (name: string) => ({ $ref: `#/definitions/${name}` });

const json = (schema: object, more: object = {}) => ({ content: { 'application/json': { schema, ...more } } });
/** A refusal, with its reason. */
const refusal = (description: string) => ({ description, ...json(type('HttpRefusal')) });
const shared = (name: string) => ({ $ref: `#/components/responses/${name}` });

const TICKET = 'a5d8c1e0f7b24a6c9d3e8f1a0b2c4d6e8';
const RELEASE = '3f387efdf1f7';

export const HTTP_INFO = {
  title: 'Hexagame HTTP',
  summary: 'The line for a seat, and the server’s status.',
  description: [
    'Every WebSocket at `/ws` starts with a ticket from the line. When the server has room, a ticket is let ' +
      'in at once. When it is busy, players returning to a seat go first, then players joining a game, then ' +
      'new games; each waits its turn by asking where it stands.',
    'The game itself is played over the WebSocket: see the [WebSocket reference](/api/), which also says ' +
      'how a program plays a game from start to finish.',
    'A request that comes from another site’s page (an `Origin` header naming another host) is refused with ' +
      '403. A program sends no `Origin`, and is let through.',
  ].join('\n\n'),
};

export const HTTP_TAGS = [
  { name: 'line', description: 'Tickets for a WebSocket.' },
  { name: 'server', description: 'The server’s state.' },
];

export const HTTP_RESPONSES = {
  BadKind: refusal('`kind` is not `create`, `join` or `return`.'),
  OtherSite: refusal('The request came from another site’s page.'),
  TooMany: refusal(
    'Too many requests or tickets from your network address: more than {{queueRequestsPerSecond}} requests ' +
      'a second, or {{ticketsPerMinute}} tickets a minute. Wait a minute.',
  ),
};

export const HTTP_PATHS = {
  '/queue': {
    post: {
      tags: ['line'],
      operationId: 'takeTicket',
      summary: 'Take a ticket',
      description: [
        'Takes a place in the line, for one WebSocket. The answer says either that it is your turn (`go`), ' +
          'and how long the room is held for you, or where you stand and when to ask again ' +
          '(`GET /queue/{ticket}`).',
        'A `return` sends the seat it is for in the body: the seat’s token, or an away player’s rejoin code. ' +
          'Only a seat that exists gets a ticket.',
      ].join('\n\n'),
      parameters: [
        {
          name: 'kind',
          in: 'query',
          required: true,
          description: 'What the socket is for. Each kind waits behind the one before it.',
          schema: type('LineKind'),
        },
        {
          name: 'game',
          in: 'query',
          description:
            'For `join` and `return`, the game the ticket is for. Send it: on a machine that runs several ' +
            'game processes, it brings the request to the one that holds the game.',
          schema: type('GameId'),
        },
      ],
      requestBody: {
        description: 'For `kind=return` only, at most {{requestBody}}.',
        ...json(type('ReturnRequest'), {
          examples: {
            token: {
              summary: 'Back to your seat',
              value: { gameId: 'a7k3m9pqrst', token: '0f3c2a9be41d7c5a8f6e0b1d2c3a4f5e' } satisfies ReturnRequest,
            },
          },
        }),
      },
      responses: {
        '200': {
          description: 'A ticket, with the release of the page this server serves.',
          ...json(type('TicketAnswer'), {
            examples: {
              go: {
                summary: 'Room now',
                value: {
                  ticket: TICKET,
                  go: true,
                  reservedForMs: RESERVATION_MS,
                  release: RELEASE,
                } satisfies TicketAnswer,
              },
              waiting: {
                summary: 'Wait in line',
                value: {
                  ticket: TICKET,
                  position: 12,
                  checkAgainMs: LINE_CHECK_NEAR_MS,
                  release: RELEASE,
                } satisfies TicketAnswer,
              },
            },
          }),
        },
        '400': shared('BadKind'),
        '403': shared('OtherSite'),
        '409': refusal(
          'The game is kept by another of the machine’s processes, and the request didn’t name it. Send `game`.',
        ),
        '410': refusal(
          'For a `return`, the seat isn’t there: the token holds no seat in the game, or the rejoin code was spent.',
        ),
        '429': shared('TooMany'),
        '502': refusal('The process that keeps the game isn’t answering, which a restart ends in seconds. Try again.'),
        '503': refusal('The line is full, at {{lineLength}} tickets. Try again in a few minutes.'),
      },
    },
  },
  '/queue/{ticket}': {
    parameters: [{ name: 'ticket', in: 'path', required: true, schema: type('Ticket') }],
    get: {
      tags: ['line'],
      operationId: 'checkTicket',
      summary: 'Ask where a ticket stands',
      description:
        'Says where the ticket stands, and keeps it: a ticket nobody asks about for {{staleTicket}} is ' +
        'dropped. Once it says `go`, connect to `/ws?ticket={ticket}` within `reservedForMs`. A ticket let ' +
        'in whose holder doesn’t ask in time keeps its place, and is let in again when it next asks.',
      responses: {
        '200': {
          description: 'Where it stands.',
          ...json(type('LineStatus'), {
            example: { ticket: TICKET, go: true, reservedForMs: RESERVATION_MS } satisfies LineStatus,
          }),
        },
        '403': shared('OtherSite'),
        '404': refusal('No such ticket, or it was dropped or spent. Take another.'),
        '429': shared('TooMany'),
      },
    },
    delete: {
      tags: ['line'],
      operationId: 'leaveLine',
      summary: 'Give a ticket up',
      responses: {
        '204': { description: 'Given up, or there was no such ticket.' },
        '403': shared('OtherSite'),
        '429': shared('TooMany'),
      },
    },
  },
  '/ws': {
    get: {
      tags: ['line'],
      operationId: 'connect',
      summary: 'Open the WebSocket',
      description:
        'The upgrade to a WebSocket, with a ticket that says `go`. Without one, or with one that was spent ' +
        'or ran out, the socket opens and closes at once with code {{closeTryAgain}}: take a ticket. What goes ' +
        'over the socket is in the [WebSocket reference](/api/).',
      parameters: [{ name: 'ticket', in: 'query', required: true, schema: type('Ticket') }],
      responses: {
        '101': { description: 'Switching to the WebSocket.' },
        '400': { description: 'A WebSocket handshake that can’t be answered.' },
        '403': { description: 'The request came from another site’s page.' },
        '404': { description: 'A plain request, not a WebSocket handshake.' },
      },
    },
  },
  '/status': {
    get: {
      tags: ['server'],
      operationId: 'status',
      summary: 'Whether new games and new seats are open',
      description:
        'Whether a create or a join would be let in now, without waiting. While either is paused, its ' +
        'tickets wait in line.',
      responses: {
        '200': {
          description: 'What is open.',
          ...json(type('ServerStatus'), { example: { creating: true, joining: true } satisfies ServerStatus }),
        },
      },
    },
  },
  '/healthz': {
    get: {
      tags: ['server'],
      operationId: 'health',
      summary: 'Whether the server is up',
      responses: {
        '200': {
          description: 'It is.',
          content: { 'text/plain': { schema: { type: 'string', const: 'ok' } } },
        },
      },
    },
  },
};
