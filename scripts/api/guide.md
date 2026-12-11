<!--
The guide at the top of the WebSocket's spec (/api/). Each {{name}} is a
number the server keeps, put in by FACTS in spec.ts, so that what this says
is what the server does.
-->

Hexagame can be played by a program, over the WebSocket the game's own page uses. This is that socket: what a program sends, and what the server sends back. The requests that come before it, for a ticket, are in the [HTTP reference](/api/http.html).

Try your program against a server of your own first: `npm run dev` in [the source]({{source}}) runs one at `{{devHost}}`. On {{site}}, play in games you made or were invited to.

## Playing a game

1. **Take a ticket.** `POST /queue?kind=create` for a new game, or `POST /queue?kind=join&game=<gameId>` for a seat in one. Unless the server is busy, the answer has `go: true` at once. If not, ask again at `GET /queue/<ticket>` after `checkAgainMs`, until it has.
2. **Connect** to `/ws?ticket=<ticket>` within `reservedForMs`.
3. **Take a seat** within {{seatTime}}: send `create` or `join`, with `"program": true`. The server answers `joined`, with the seat's token, and then `state`, your whole view of the game.
4. **Keep your view.** Each change after that comes as an `update`, numbered on from the `state`, holding only what changed (a `Patch`). If a number is skipped, send `sync` and you are sent the whole view again.
5. **Make your moves** one at a time. The server answers each one, with an `update` (or a `state`) whose `event` names your seat and the move, or with an `error`. Send the next move once the last is answered.

The view is what a person in your seat would see: the board, everyone's pieces and how many cards each holds, your own hand and Progress Cards, and the log. `active` is the seat whose move it is. The server enforces every rule, so a move it refuses changes nothing.

The server's own bot is a program of this kind that the server runs itself: [backend/bot.ts]({{source}}/blob/main/backend/bot.ts) chooses a move from the same view.

## Say that you are a program

Send `"program": true` with every `create` and `join`. Everyone at the game sees your seat marked as a bot. A seat without the mark is a person's. A seat changes hands when another connection joins with its token, so say it every time.

## Coming back

The token in `joined` holds your seat. If the socket drops, take a ticket with `POST /queue?kind=return&game=<gameId>`, sending `{"gameId": "...", "token": "..."}`, then connect and `join` with the token. The seat is yours again, with the whole view. If another connection joins with the token, it takes the seat: the first is sent `seatMoved` and closed.

## Refusals

Every `error` has a `code`, for a program, and a `message`, for a person. The words may change; a code keeps its meaning. Most are `refused`: the rules don't allow that move now, and the message says why.

## Limits

These are a server's own unless whoever runs it sets others.

| What                                  | Limit                                                                                                                |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Messages on one socket                | {{messagesPerSecond}} a second, with bursts of up to {{messageBurst}}. More closes the socket with {{closeTooMany}}. |
| One message                           | {{messageSize}}                                                                                                      |
| Taking a seat once connected          | {{seatTime}}, or the socket closes with {{closeNoSeat}}                                                              |
| Sockets from one network address      | {{socketsPerAddress}}                                                                                                |
| New games from one network address    | {{createsPerMinute}} a minute, with bursts of up to {{createBurst}}                                                  |
| Tickets from one network address      | {{ticketsPerMinute}} a minute, with bursts of up to {{ticketBurst}}, and {{ticketsHeld}} held at once                |
| Requests to the line from one address | {{queueRequestsPerSecond}} a second, with bursts of up to {{queueRequestBurst}}                                      |
| A game nobody changes                 | {{idleGame}}, then its sockets close with {{closeIdle}}. Seats are kept.                                             |
| A game                                | Deleted {{gameKept}} after its last move, or {{finishedKept}} after it ends                                          |

## Close codes

| Code              | Meaning                                                                       |
| ----------------- | ----------------------------------------------------------------------------- |
| 1001              | The server is restarting. Come back with your token.                          |
| {{closeTooMany}}  | Too many messages.                                                            |
| {{closeTryAgain}} | No ticket, or one that was spent or ran out. Take a ticket.                   |
| {{closeNoSeat}}   | No seat: none taken in time, the game is gone, or another connection took it. |
| {{closeIdle}}     | Nobody changed the game for {{idleGame}}. The seat is kept.                   |

## Versions

`joined` carries `protocol`: the version of these messages, which is the version of this document. It goes up only when a message a program already reads changes shape or meaning. New messages, fields and error codes can come at any time, so ignore what you don't know.

## The rules, briefly

- **Seats.** A game needs {{minPlayers}} players to start and takes {{maxPlayers}}. While fewer than {{botPeople}} people are seated, `addBot` fills a seat with the server's own bot. Anyone seated can `start`.
- **Setup.** In turn, each player places an Outpost (`place`), a Path beside it (`link`), and ends the turn (`end`): round the table from `firstPlayer`, then back the other way. The second Outpost pays one card for each tile it touches.
- **A turn.** `roll`. A 7 makes each player holding more than {{handLimit}} cards `discard` half of them, rounded down, and then the player whose turn it is moves the Raider (`raider`), robbing a player beside its new tile. Any other roll pays one card to each Outpost, and two to each Town, beside a tile with that number, unless the Raider is on it. Then build, buy, trade and play cards, and `end`.
- **Costs.** A Path: {{pathCost}}. An Outpost: {{outpostCost}}. A Town, from an Outpost: {{townCost}}. A Progress Card: {{progressCost}}. Each player has {{paths}} Paths, {{outposts}} Outposts and {{towns}} Towns.
- **Building.** An Outpost stands on an empty corner at least two edges from every other, at the end of one of your Paths. A Path goes on an empty edge that touches your piece, or your Path at a corner nobody else holds. A piece built this turn can be picked up (`pickup`) until you roll, trade or play a card.
- **The supply.** Trade 4 of one resource for 1 of another, 3 with a Trading Post that has no resource, 2 of a Trading Post's own resource.
- **Players.** The player whose turn it is can `offer` to everyone; others can offer to them. An offer lasts {{offerTime}}. To the player whose turn it is, `accept` makes the trade. To anyone else, it only says yes: the player whose turn it is then chooses whom to `trade` with.
- **Progress Cards.** One Action Card a turn (`playCard`), not on the turn it was bought. Cavalry moves the Raider; Resource Seizure takes every card of one `resource` from the others; Free Paths places 2 Paths free; Resource Discovery takes 2 `resources` from the supply. Achievement Cards are a Point each, hidden until `reveal`.
- **Points.** 1 for an Outpost, 2 for a Town, 2 for Longest Pathway ({{pathwayMin}} Paths or more), 2 for Strongest Force ({{forceMin}} Cavalry or more), 1 for each Achievement Card. {{winPoints}} on your own turn wins.
