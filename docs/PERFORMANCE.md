# Engine performance

What the engine costs, how that is measured, and what CI holds it to. Every
number here was measured, on the machine and the commit stated; nothing is an
estimate. Rerun the commands before quoting a number elsewhere.

## How to measure

```sh
# native, Criterion
cargo bench -p cabal-engine --bench adjudicate
python3 tools/check-bench-regression.py            # against benches/baseline.json

# through the wasm boundary, as the browser and the Worker pay it
pnpm engine:build
node packages/engine/bench/wasm-bench.mjs          # add --json for a machine-readable report
node packages/engine/bench/wasm-bench.mjs path/to/another/pkg

# size, the way CI gates it
gzip -c packages/engine/pkg/cabal_engine_bg.wasm | wc -c

# the engine starting inside a GameRoom, in fresh workerd processes
pnpm --filter @cabal/server cold-start -- --runs 7
```

`wasm-bench.mjs` reports the fastest of 40 rounds for every call. On a shared
machine the minimum is the only statistic that measures the code rather than
the neighbours; the numbers below were taken on an Apple M1 that other jobs
were using, which is exactly the situation the minimum is for. Calls an older
build lacks are reported as `n/a`, so one script compares builds across an API
change. Cold start figures are the median of seven fresh Node processes.

## What CI gates

| Gate | Where | Limit |
|---|---|---|
| Opening adjudication (22 units) | `bench` job | 30 percent slower than the base commit, same runner |
| Legal orders, all powers, fleet-heavy midgame, one power at a time | `bench` job | same |
| Legal orders, all powers, fleet-heavy midgame, shared convoy search | `bench` job | same |
| Engine wasm, gzip | `wasm` job, `WASM_SIZE_BUDGET_BYTES` | 409,000 bytes, about 6 percent above the build |
| Worker bundle, gzip | `deploy-dry-run` job | 851,968 bytes, 832 KiB (measured 785,082) |
| GameRoom cold start, seven fresh workerd processes | `cold-start` job | each median under its ceiling in `apps/server/cold-start-budget.json`, and the engine's three parts, the first request and the first adjudication no more than 1.5 times the base commit's median plus 5 ms, same runner |

The base commit and the change are benchmarked back to back on one runner,
because shared runners differ from one another by far more than 30 percent. A
benchmark the base commit does not have yet is reported and skipped.

## Before and after: correctness and API work of November 2026

"Before" is the branch at `14e48cd` (replay fidelity work, before any of the
changes below); "after" is the head of the same branch. Node 24, Rust 1.97.0.

### Start-up

`Map::standard()` used to parse and validate 33.5 KB of JSON the first time
anything touched the engine. `build.rs` now runs the bundled map documents
through `Map::from_json` at compile time and writes the validated result as
static tables, which the engine copies.

| Measurement | Before | After | |
|---|---|---|---|
| Standard map, native (Criterion mean) | 184.3 us | 18.4 us | 10.0 times faster |
| First `new Game()` in a fresh wasm instance (median of 7) | 4.67 ms | 1.54 ms | 3.0 times faster |
| `WebAssembly.Module` compile | 1.76 ms | 1.80 ms | unchanged |
| wasm-bindgen `init` | 19.3 ms | 18.3 ms | unchanged |
| First `process` (cold code) | 5.25 ms | 5.36 ms | unchanged |

A warm `new Game()` takes 1.3 us, so what is left of the first one is one-off
start-up in the host plus copying the tables, not work the engine repeats. These are Node figures; issue #61
asks for the same in workerd, which is the server track's harness.

### Legal orders

The fleet-heavy midgame board (34 units, 18 fleets at sea, 4,292 legal orders)
is the worst case and the one the composer and the bots hit. Three things
changed: the convoy search is shared by all seven powers instead of repeated
for each (`legal_movement_all`), order text is written by a batch formatter
that names each unit once (`OrderTexts`), and large results cross the boundary
as one JSON string instead of object by object.

Native (Criterion mean):

| Measurement | Before | After | |
|---|---|---|---|
| Find every legal order, all powers | 1,362 us (seven searches) | 401 us (one search) | 3.4 times faster |
| Write the text of those 4,292 orders | 1,776 us | 211 us | 8.4 times faster |
| Both together | 3,138 us | 612 us | 5.1 times faster |
| One unit (`legal_movement_for`) | no such call | 167 us | |
| Every unit as structured options | no such call | 439 us | |

Through wasm (fastest of 40 rounds):

| Call | Before | After | |
|---|---|---|---|
| `game.legal(power)` for seven powers, midgame | 4,488 us | 2,305 us | 1.9 times faster |
| `game.legalAll()`, midgame | no such call | 1,113 us | 4.0 times faster than the seven calls it replaces |
| `game.legalMoves()`, midgame, structured | no such call | 1,172 us | |
| `game.legalMoves("ENGLAND")`, midgame | no such call | 400 us | |
| `game.legal(power)` for seven powers, opening | 236 us | 167 us | 1.4 times faster |

The research prototype for the shared search measured 4.1 times; the committed
version measures 3.4 natively and 4.0 through wasm once text is included. What
remains is the chordless convoy-route walk itself, which bitsets would speed up
and which nobody waits on at 0.4 ms.

### Adjudication, what-if and explanations

| Call | Before | After |
|---|---|---|
| Opening adjudication, native, interleaved with `main` five times, fastest | 12.69 us | 12.76 us |
| Pandin's paradox, native, same method | 5.25 us | 5.20 us |
| Opening adjudication with the full explanation, native | no such call | 16.2 us |
| `preview(state, orders)`, opening, 22 orders | 181 to 198 us | 162 to 207 us |
| `game.preview(orders)` (no state sent across) | no such call | 122 to 136 us |
| `game.explainPreview(orders)` | no such call | 167 to 170 us |
| `game.validateOrders(power, three orders)` | no such call | 11 us |
| `toSaved`, 40 phases | 1,034 us | 1,052 us |
| `Game.resume`, 40 phases | 942 us | 965 us |
| `Game.fromSaved`, 40 phases | 2,673 us | 2,667 us |

Explaining a phase costs about a quarter more than adjudicating it, so
explanations stay on demand (`explain`, `explainPreview`) and `process` does
not compute them.

### Size and the optimisation level

| Build | Raw | gzip | brotli |
|---|---|---|---|
| Before (`14e48cd`) | 796,133 | 289,382 | 220,035 |
| After, shipped (`opt-level = 3`, fat LTO, one codegen unit, `panic = "abort"`, `wasm-opt -Oz`) | 854,820 | 321,347 | 244,269 |
| After, with the heuristic bot merged from `main` | 996,836 | 372,566 | 281,963 |
| After the review fixes (submitted-order record, saved rejections, map choice, tolerant `cabal` block) | 1,026,287 | 384,183 | 289,987 |

The new API (verdicts, explanations, structured moves, build info) costs
32 KB gzip, and the bot (`cabal-bot`, merged separately) another 50 KB;
baking the maps and dropping the map JSON parser from the binary paid back
part of what the API added.

The review fixes added 12 KB gzip. Reading a host's `cabal` block through
`serde_json::Value` would have cost another 12 KB for the `Value`
deserializer alone, so the block is kept as raw text and read part by part
with the parser that is already in the binary.

The engine is most of the Worker's upload, so its growth moved the Worker
bundle from 642,074 to 755,828 bytes gzip and past the 655,360 budget that job
had; the budget became 786,432 (and later 851,968, below). No optimisation level brings the bundle back
under the old figure (`"z"` saves about 72 KB of the 87 KB needed and costs the
most speed), so this is a real cost of the new API, paid in isolate start-up,
and the first thing to revisit if issue #61's workerd measurements say start-up
matters. Replay verification (`verify_saved`) is code the Worker never calls
and the first candidate for a feature gate; its share of the binary was not
measured.

The size-oriented settings were measured and **not adopted**, because the rule
was to switch only if nothing got meaningfully slower:

| Variant | gzip | Change | Speed against the shipped build |
|---|---|---|---|
| `opt-level = 3` (shipped) | 315,490 | | |
| `opt-level = 2` | 309,870 | -1.8% | within 4 percent on every call except `new Game()`, which is under 2 us either way |
| `opt-level = "s"` | 278,854 | -11.6% | 7 to 20 percent slower on previews, validation, legal orders and restores; `toSaved` 62 percent slower |
| `opt-level = "z"` | 254,415 | -19.4% | 17 to 97 percent slower |
| dependencies and glue at `"s"`, engine at 3 | 307,686 | -2.5% | 4 to 21 percent slower; `toSaved` 51 percent slower |
| dependencies and glue at `"z"`, engine at 3 | 303,836 | -3.7% | 4 to 29 percent slower; `toSaved` 57 percent slower |

(Variants were built before the JSON hand-off landed, hence 315,490 rather
than 321,347 for the shipped settings; the comparison is like for like.)

`wasm-opt` flags make no difference worth having on this binary: `-Oz`, `-Os`,
`-O3`, `-O4`, `-Oz --converge` and `-Oz --strip-producers` all land between
321,249 and 322,144 bytes gzip, and their run-time differences were inside the
noise.

LTO, one codegen unit and `panic = "abort"` were already on. The WebAssembly
build now has its own cargo profile, `wasm-release`, wired into
`pnpm engine:build` and CI. It inherits `release` unchanged; if a smaller
binary is ever worth 15 percent, it is one line there and the native benches
keep `opt-level = 3`.

A function-level size profile (`twiggy`) shows no single large item: the
biggest function is under 0.6 percent of the unstripped binary. An earlier
experiment replacing stable sorts with unstable ones made the binary larger.

## GameRoom cold start

What a game pays the first time an isolate runs it: instantiating the engine's wasm module, building
the room's first `Game`, and adjudicating its first phase. Issue #61.

### How it is measured

`apps/server/scripts/cold-start.mjs` starts a fresh `wrangler dev` for every run, so every run is a
new workerd process with nothing loaded. It then goes the shortest way to a first adjudication
through the public API only: `POST /api/games`, `POST /api/games/:id/start` with AI seats filling
the table, a socket, `hello`, `ready`, and the first `results` frame. It times each request from
outside and reads the engine's own three numbers from the structured lines the server logs once per
isolate (`engine_ready`, `engine_first_game`, `engine_first_process`, see `apps/server/src/engine.ts`),
so the measurement uses no private route. Seven runs; medians gate.

| Step | What it covers |
|---|---|
| Engine instantiation | `ready(wasm)`: the `WebAssembly.Module` is precompiled by Wrangler, so this is instantiation and wasm-bindgen start-up |
| First game | the room's first `new Game()` or `Game.resume()` |
| First adjudication, engine only | the first `game.process()`, cold wasm code paths included |
| First request | `POST /api/games` in a fresh process: Worker isolate, a new Durable Object, the three above minus the adjudication |
| Start with AI seats | the bot ordering for six seats (its first run) |
| Ready to results | the creator readies up; the room adjudicates and broadcasts |

workerd's clock moves in whole milliseconds, so the engine's own figures are integers.

### Numbers

Medians of seven fresh workerd processes, engine 0.1.0, Node 24.14.0, on this change (`e3e5b93`):

| Step | Apple M1, quiet | Range | GitHub runner (ubuntu-latest) | Range |
|---|---:|---|---:|---|
| Engine instantiation | 1 | 1 to 2 | 1 | 0 to 1 |
| First game | 3 | 2 to 3 | 1 | 1 |
| First adjudication, engine only | 8 | 7 to 11 | 2 | 2 to 4 |
| First request: create a game | 89 | 84 to 238 | 49 | 44 to 115 |
| Start with AI seats | 83 | 65 to 103 | 43 | 41 to 68 |
| Ready to results | 59 | 47 to 76 | 31 | 30 to 41 |

All figures in milliseconds. The runner figures are from the `cold-start` job of PR #84's CI run;
each run of the job prints its own table in the run summary and keeps the JSON as the `cold-start`
artefact.

The same harness on the same laptop while dozens of other builds were running gave medians of 8, 10
and 9 ms for the three engine parts and 1,175 ms for the first request: the engine barely moves under
load, the request path (workerd, Durable Object creation, local SQLite) moves a lot. That is why CI
compares the change with its base commit on one runner instead of with a number from elsewhere, and
why the ceilings in `cold-start-budget.json` sit far above these figures: they catch a start-up that
has gone badly wrong, the comparison with the base commit catches the gradual kind. Until `main`
carries the harness, the job has no base to compare with and only the ceilings apply.

### The Worker bundle budget

Guest identity, ratings, Web Push and the phase 1 metrics (PR #84) took the Worker bundle from
755,828 to 785,082 bytes gzip (`index.js` 400,859, the engine wasm 384,223), 1,350 bytes under the
786,432 budget. The budget is now 851,968 bytes (832 KiB), within the 1 MiB the owner allows,
because the cold start figures above were measured on this bundle and show it is not where a fresh
room's time goes: the engine's three parts take about 4 ms on the CI runner and the first request
about 50. The new code is plain TypeScript (Web Crypto for push, SQL for the index), and none of it
runs before the first request that needs it.

Measured again on the raised budget's own commit (`ebfc46e`, 783,818 bytes gzip by the CI job's
count), seven fresh workerd processes on the CI runner, medians in milliseconds: engine
instantiation 1, first game 1, first adjudication 2, first request 59, start with AI seats 45, ready
to results 44. The engine figures are unchanged; the request figures are inside the runner's spread
(the first request ranged from 45 to 197 across the seven runs).

The Claude player uses a client with the Messages API alone (`MessagesClient` in `packages/agents`),
because the full SDK client attaches every resource and the Worker ships them all. With SDK 1.25.0
that is the difference between 857,554 and 695,199 bytes gzip, measured on a local dry run.

Engine start-up is not the expensive part of a fresh room: together the three parts are about 12 ms
of a first request that takes about 90 locally. The JavaScript bundle (zod above all) and
Durable Object creation are larger, which is what the Worker bundle gate watches.

### In production

A deployed Worker's clock does not advance during pure computation (a Spectre mitigation), so the
`engine_*` lines read near zero there. The production figures are the `cpuTime` and `wallTime`
Workers Logs records for the invocation that carries an `engine_first_process` line (filter on
`event`), and the client-side difference between a request to a fresh game code and to a warm one.
Recorded on 2026-11-20 against build `4eaf613daef1`, minutes after a deploy, with
`wrangler tail cabal-server --format json` while three fresh games were created:

| Invocation | Rooms | CPU time | Wall time |
|---|---|---|---|
| A fresh room's first request (`engine_ready` and `engine_first_game`, `/create`) | 3 | 12 to 17 ms | 40 to 89 ms |
| A woken room's first request that also resolves a phase (`engine_first_process` too) | 4 | 56 to 105 ms | 75 to 179 ms |
| Other room requests in the same window, median | 3 | 8 ms | |

The `engine_*` lines themselves read 0 ms, as expected. Starting the engine adds a few
milliseconds of CPU over a warm request, well inside the Workers limits; the first adjudication
is the larger cost.

## Recorded baseline

`crates/cabal-engine/benches/baseline.json` holds the numbers
`tools/check-bench-regression.py` falls back to when it is run without a
same-machine baseline. They are for local sanity checks only; CI never
compares against them.

## Board motion (web, November 2026)

A resolved phase plays on the board: pieces march, bounce, are knocked aside and are built, the
order marks ink in and failures are stamped. The budget is 60 frames a second on a mid-range
phone, with no layout thrash. `apps/web/scripts/motion-perf.mjs` measures it: a Pixel 7 page in
headless Chromium, the CPU throttled through the DevTools protocol, a busy spring phase (twenty
orders across all seven powers, with bounces, a support and a standoff), frames timed with
`requestAnimationFrame` from the frame after the click to 2.6 seconds.

| Run (2026-11-19, Apple Silicon, headless Chromium 158) | fps | median frame | p95 frame | frames over 25 ms | forced layouts |
|---|---|---|---|---|---|
| 4x CPU throttling | 57.5 | 16.7 ms | 16.8 ms | 3 of 116 | |
| No throttling, traced | 56.5 | 16.7 ms | 16.8 ms | 2 of 96 | 0 |
| 4x CPU throttling, reduced motion | 54 | 16.7 ms | 16.7 ms | 2 of 108 | |

What made it fast:

- Pieces and marks live on their own composited layer (`svg.board-live`) over the map, so a
  frame repaints a few dozen small shapes, never the 380 KB of province outlines.
- Pieces move by Web Animations on `transform` and `opacity` only. The SVG still lays out its own
  small subtree each frame (about 0.7 ms at 4x throttling); nothing reads layout from script while
  they run, and the trace shows no forced layouts.
- Each mark's ink mask covers only the mark. The first version gave every mask the whole board,
  one full-size offscreen surface per order: the same phase ran at 12.7 fps at 4x throttling,
  with a 95th percentile frame of 217 ms.
- The click that adjudicates costs one long frame (about 170 ms at 4x throttling: the engine,
  React rendering the results and the choreography being planned). Everything after it is steady.

## Opening a table (web, November 2026)

A seated player opening `/g/:code` on a slow phone used to watch the loading card for more than
seven seconds, and Lighthouse put the largest contentful paint at 4.5 to 4.7 seconds against a
target of 2.5. The board was the last link of a long chain: the entry script, then the page's
chunk, then the summary, then (only after the summary) the socket, then the room's chunk and a
second copy of the stylesheet once the welcome arrived, then the map and the engine together. All
the while the shell's hints had the 330 KB (compressed) engine and the sandbox's chunk competing
for the line. And the largest paint itself was not the card the shell drew at once but React's
copy of it, drawn later.

Two measurements, both on 2026-11-19 on an Apple M1 shared with other build tracks (load average 6
to 40), against `vite preview` (HTTP/1.1, so six connections, where Pages serves HTTP/2 and 3) and
a local `wrangler dev`, loading one started table against the bot. "Before" is `main` at `1f91265`,
"after" is this branch; each pair of builds is loaded alternately, so the rest of the machine slows
both alike.

- `apps/web/scripts/table-load.mjs`: a seated iPhone 15 page in headless Chromium with Lighthouse's
  mobile throttling applied through the DevTools protocol (562.5 ms latency, 1.47 Mbps down,
  675 kbps up, 4x CPU, cache off). It also times the map and the first piece.
- Lighthouse 13.6 on its emulated Moto G (412 x 823), mobile, performance only, as a spectator (it
  cannot hold a seat), both with its default simulated throttling and with throttling applied.

```sh
node apps/web/scripts/table-load.mjs http://localhost:4242 http://localhost:4241 --rounds 7
CHROME_PATH=... npx lighthouse http://localhost:4241/g/<code> --only-categories=performance [--throttling-method=devtools]
```

| Seven alternating seated loads, median | Before | After |
|---|---|---|
| Largest contentful paint | 2,420 ms | 896 ms |
| Map drawn (province codes visible) | 6,655 ms | 5,074 ms |
| Position drawn (first piece) | 6,662 ms | 5,082 ms |

| Lighthouse, mobile, three alternating runs | Before | After |
|---|---|---|
| Largest contentful paint, simulated throttling | 4.5 s, 4.7 s, 4.5 s | 1.3 s, 1.3 s, 1.3 s |
| Performance score, simulated throttling | 76, 82, 76 | 99, 98, 97 |
| Largest contentful paint, applied throttling | 2.5 s, 2.6 s, 2.4 s | 0.9 s, 1.0 s, 0.9 s |
| Cumulative layout shift | 0.017 | 0.004 |

After the change the largest paint is the first paint, in every run of both tools.

What changed, and why:

- **One stylesheet, fetched once.** The shell carries the stylesheet inline. With CSS split per
  chunk, the room's chunk listed the same file as its own dependency, and opening the room waited
  for a second copy (17 KB) to arrive and be applied. `build.cssCodeSplit` is now off: the app has
  one stylesheet.
- **Each page its own hints.** Every `modulepreload` and `preload` in the shell names the routes it
  is for (`data-for`, written by `vite.config.ts`), and the Pages worker keeps only the page's own
  (`src/agent/hints.ts`). A table is hinted its page and its imports at once. Not the engine and
  not the sandbox.
- **The room and the map hinted after the first paint.** Their hints wait, inert, in a
  `<template id="after-paint">` in the shell, and `src/main.tsx` switches them on when React takes
  over. On a slow line the first paint has the line to itself; the map is still asked for well
  before the page would import it (the map is drawn no later than with the hints in the head).
- **The map before the engine.** The order desk (`room/useDesk.ts`) opens on the map alone and
  fetches the engine once the map is in. Until the rules arrive the board is drawn, the order
  desk says "Reading the rules", Ready waits, and the saved game and seals (which need the engine)
  wait too.
- **The socket alongside the summary.** `useRoom` used to dial only after the summary answered.
  It now dials at once and hangs up if the summary says there is no such table.
- **Stand-ins of Inter Tight's size.** The fallback face (the system UI face) was narrower than
  Inter Tight, so text grew when the face arrived, and the browser counted the grown loading card
  as a new, later largest paint. Arial (Apple, Windows) and Roboto (Android), scaled to Inter
  Tight's measured width and height (`styles/fonts.css`), now stand in, so the swap no longer
  reflows a page.
- **The loading note in a system face.** The note is a loading page's largest text. React paints
  the card again when it takes over, by then usually in Inter Tight, where the note measured a
  hair larger than in the stand-in at Lighthouse's 412-pixel width: a second, later largest paint.
  And even a local stand-in is loaded before text in it is drawn, a frame or two after the rest.
  In Arial, Roboto or the system face the note is drawn in the first frame and measures the same
  in both copies.
- **React takes over once the first paint is counted.** React replaced the shell's card one frame
  after it was drawn, before the browser had reported that paint, so the browser took React's
  copy, a few frames later, as the largest paint, and Lighthouse's simulation charged it with
  every byte asked for in between (that was the 3.2 to 3.4 seconds it still reported). React now
  starts when the browser reports the shell's largest paint, with timers for a page that reports
  none.

`apps/web/e2e-live/load.spec.ts` holds this in place: no engine hint on a table, the engine
requested only after the map is in, no second stylesheet, the socket dialled while a slowed
summary is still on its way, and the largest paint the shell's own card in the first frame, on a
slowed phone and three times on a fast one. What remains of the five seconds to the map is the
line itself: the summary and the socket each cost a round trip of over half a second, and the map
is 97 KB compressed.
