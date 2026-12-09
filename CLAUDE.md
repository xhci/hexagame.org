# Working on Hexagame

To run and test the project, see the README. Before you push, run what CI
runs: `npm run typecheck`, `npm run lint`, `npm run format:check` and `npm test`.

## Keep a PR to one change

- A PR does what its title says. Put anything else you notice in its own PR,
  or list it under "Not done" in the description for the owner to decide.
- Don't add behavior while fixing a review. If a fix needs new state (a timer,
  a field on `ui`, a new `data-` attribute), the change is growing: stop and
  say so.
- If one part of a change keeps producing review findings, suggest removing
  that part rather than patching each finding.

## Fixing review findings

- Fix them with commits on the PR under review. Don't open a new PR that
  targets another PR's branch.
- Before you start, look at the open PRs. If another one already fixes the
  same review, stop and tell the user.
- Sort each finding into one of three kinds, and say which in the PR:
  - a bug this PR adds: fix it now;
  - a bug that was already there: give it its own PR, or note it;
  - a nit: fix it only if you are changing that line anyway.
- Fix the cause, not just the case the reviewer found.

## How the page draws itself

`render` in web/src/main.ts draws the whole page again from its markup
(`app.innerHTML`) on every change:

- Every element is replaced, so a CSS animation starts over. To carry one on,
  draw it with how far along it is, as a negative delay (web/src/sending.ts).
- A redraw between pressing a button and letting go loses the click. Don't
  add timers that draw the page again.
- A button is known by its `data-` attributes (`buttonKey`). Name it by what
  it acts on, such as a bot's name, not by where it is, such as a seat, which
  can change under it.
