# Northshore Plant 2 — perimeter alarm control room (proof of concept)

Reads the plant's integration gateway (fence controllers, weather, patrol tags), checks each fence alarm against the cameras and the rest of the site, shows the night operator only what needs a person, and posts every decision to the incident sink.

For what it does and does not do in plain language, read [NOTE_TO_CLIENT.md](NOTE_TO_CLIENT.md).

## Run it

Three settings, all required, all from the environment:

| Variable            | Meaning                                        |
| ------------------- | ---------------------------------------------- |
| `SANDBOX_URL`       | Base address of the gateway and camera service |
| `INCIDENT_SINK_URL` | Where incidents are POSTed                     |
| `PORT`              | Port of the control-room page                  |

```powershell
docker build -t northshore-pids-poc .
docker run --rm -e SANDBOX_URL=<url> -e INCIDENT_SINK_URL=<url> -e PORT=8080 -p 8080:8080 northshore-pids-poc
```

Then open `http://localhost:8080`. With the values in a `.env` file (see `.env.example`), `docker compose up --build` does the same.

The container talks to the sandbox host and the sink only. The page loads no fonts, map tiles or scripts from anywhere else (a test, `NoExternalUrls`, enforces this), so it works on an isolated network.

Without Docker (Node 24):

```powershell
npm ci
npm run build
node --env-file=.env dist/main.mjs
```

Two optional variables exist for testing only: `FEED_PATH` replaces the live stream with a recorded night (for example `/v1/history?from=2026-12-06T22:00:00%2B05:30&to=2026-12-07T04:00:00%2B05:30&speed=10`), and `REPLAY_REPORT` names a file to write the final state to when that replay ends.

| Command                                | What it does                                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `npm run check`                        | Types, lint, formatting and the 224 tests                                                                         |
| `npm run capture -- history --night 6` | Records a night (1–7 = 1 to 7 December, or `all`) from the gateway to `data/captures/`                            |
| `node tools/analyse/main.ts`           | Statistics over the recorded nights (add `--json` for machines); findings in [docs/analysis.md](docs/analysis.md) |
| `npm run demo`                         | The control-room page on scripted data, no sandbox needed                                                         |

## How it decides

Each alarm opens a case on its zone. The case collects evidence for up to 45 site seconds, and the rules are applied in this order (`src/incidents/Classifier.ts`):

1. **Guard there** — a patrol tag heard within one zone and 90 s, and no attack pattern → `nuisance / patrol`.
2. **Person on camera** on most frames → `intrusion / person`.
3. **Attack pattern** — three or more hits at level 70+ within 15 s of each other on one zone → `intrusion`, in any weather, camera or not. A guard on the spot or a clear animal holds it at `operator_review`; nothing makes it a nuisance.
4. **Animal on camera**, or confirmed on a neighbouring zone minutes earlier → `nuisance / animal`.
5. **Storm** — wind or rain, several other zones alarming, and no strong hit → `nuisance / weather`.
6. **Lone weak alarm** (below level 40) with nothing on camera → `nuisance / unknown`.
7. **Anything else** → `operator_review`.

Then the client's own rules are applied on top (`src/incidents/SiteRules.ts`, `data/site-rules.json`). There is one, from the client's Head of Security: every alarm on the tank-farm stretch, zones 19–23, must be seen by the operator. On those zones an alarm is published as `operator_review` the moment it arrives, is updated with its likely cause, and is never a `nuisance`.

Separately, a zone or controller that stops reporting healthy is a `sensor_fault`, or `operator_review / tamper` if that zone alarmed just before. A fence message the program cannot read goes to the operator rather than a log.

Every threshold is in `data/rules.json` with the measurement behind it. Changing a site rule is an edit to that file.

Design points that the data forced:

- **All timing runs on site time taken from the gateway's timestamps**, never the wall clock, so behaviour is the same at 1× and 10×. Controller A's own clock is 190 s slow and is ignored.
- **The gateway closes every connection after about 46 s.** The feed client opens the next connection before the old one dies, removes duplicates by message id, and counts any gap in the id sequence.
- **Controller B (east side) is undocumented.** Both dialects are decoded to one alarm type; zones are resolved through the site plan, not by assuming numbers.
- **One camera serves several zones.** A desk queues looks per camera, lets a strong alarm pre-empt a weak one, and takes a short look at weak alarms so the camera is free when it matters.

## Results on the recorded nights

All runs below replay the gateway's history at 10×, the evaluation speed, against the real camera service, with the final code.

**Whole night of 6 December (22:00–04:00), run from the Docker image:**

| Measure                              | Value                                                                            |
| ------------------------------------ | -------------------------------------------------------------------------------- |
| Fence alarm messages                 | 309                                                                              |
| Incidents                            | 255                                                                              |
| `intrusion`                          | 1 — zone 12 at 00:50, person on camera C4, during wind                           |
| `operator_review`                    | 9 — all on zones 19–23 under the client's rule (6 faint single alarms, 3 patrol) |
| `nuisance`                           | 245 — 184 weather, 40 patrol, 4 animal, 17 lone weak alarms                      |
| `sensor_fault`                       | 0                                                                                |
| Messages missed across 46 reconnects | 0                                                                                |
| Sink posts                           | 293 sent, 0 failed; the sink reports no format problems                          |

**Key windows from other nights:**

| Window                                                               | Result                                                                                 |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Fence cut, zone 24, 3 Dec 01:47 (found at 06:10, no response logged) | `intrusion / person`, camera C7                                                        |
| Monkeys, zones 15–16, 7 Dec 02:50                                    | 4 × `nuisance / animal`, nothing raised                                                |
| Rain, 6 Dec 01:48–01:58, 22 alarms                                   | 15 weather and 3 lone weak alarms recorded; 3 on zone 21 shown under the client's rule |
| Patrol past zones 16–24, 3 Dec 02:23–02:36                           | zones 19 and 20 shown with cause `patrol`; the rest `nuisance / patrol`                |
| Zone 3 `NO_RESP`, 2 Dec 03:12–03:18                                  | `sensor_fault`, updated when the zone came back after 360 s                            |

Not measured: the other five nights end to end, and the time from first alarm to first post. By rule the attack pattern raises on the third hard hit (16 s after the first for zone 12); a test covers that, but a wall-clock figure against the sandbox was not taken.

## Layout

```
src/gateway/       feed client (reconnect, dedupe), decoder for both controller dialects
src/site/          the site plan: zones, controllers, cameras, distances
src/clock/         site clock and timers driven by message time
src/evidence/      cameras, patrol tags, weather, zone health, animal sightings
src/incidents/     the case, the classifier, the rules loader, the sink client
src/engine/        ties the above together
src/control-room/  HTTP server, live push, and the page (inline SVG map)
data/rules.json    thresholds, each with its reason
data/site-rules.json  the client's own rules (zones the operator must always see)
tools/             capture, analyse, camera-trial, demo
test/              unit tests per class and whole-engine scenarios; fixtures use the documented formats and example values only
```

## Where AI helped

All of it. This repository was written by an AI coding agent (Claude) working for the owner of the exercise, who set the constraints, chose the stack, and reviewed. The lead agent read the brief and plant documents, recorded the seven nights, wrote the engine, and ran it against the sandbox. Three delegated agents did bounded jobs: the control-room page, the statistical analysis of the recordings, and the test suite. The one message to the client so far (site rules, animals at the tree line, the east controller) was also drafted and sent by the agent, on the owner's explicit instruction and after he approved the exact text.

## Where AI was wrong, and how it was caught

1. **It reported the guards as intruders.** The first classifier trusted the camera above everything: a person on camera meant intrusion. On the first run against the real sandbox, the 00:00 patrol walking past zone 32 at 00:46 on 7 December came up as an intrusion with 0.86 confidence — the camera was right, it was a person, and they were wearing tags G-03 and G-04. Caught by reading the first live result against the patrol-tag feed, not by a test. The tag check now comes before the camera verdict, and a tag never overrides the attack pattern.
2. **It missed the real intruder on camera in the same run.** The camera had already looked at zone 12 for a weak wind alarm and was busy with other wind alarms when the real hits came, so the verdict was "camera shows nothing". Caught the same way. Fixed with pre-emption, short looks for weak alarms, and counting only frames taken after the first strong hit.
3. **Its own engine had five bugs that its own review did not see.** A separate agent, told to write tests without touching the code, found them: a gust's first hit on the camera-less zone 9 briefly paged the operator; a controller dead from the start was never reported; a zone already faulty at start-up was never reported; repeated unreadable messages were dropped after the first; and a change between two unknown fault states was missed. All five are fixed and their tests pass.
4. **Its own test rig spoiled its evidence for hours.** The cameras follow whichever feed was started most recently. The agent had left a recorder running on the live stream, which reconnects every 46 s, and each reconnect pulled the cameras away from the night being replayed. Results kept saying "camera inconclusive" and the agent kept adjusting the logic to compensate. Caught only when a replay of a monkey visit showed nothing on camera, and a direct read of the same camera for the same minutes showed animals on every frame. Stopping the recorder fixed it; a guard now rejects any camera frame whose time is more than 20 s from the feed's.
5. **It assumed a WebSocket stays open.** Every connection died at 46 s. Five client variants were tried before accepting it as the gateway's behaviour and designing for it.

## Known limits

- One site rule is confirmed by the client (zones 19–23). The rest are inferred from the register; he did not answer whether camera-confirmed animals should be shown, and has no documents for the east controller yet.
- Seven nights contain two real events; thresholds for moderate wind and light rain are untested because no such weather was recorded.
- Acknowledgements and incident history live in memory and are lost on restart.
- There is no offline scorer or local stand-in for the sandbox: whole-night results come from replaying the gateway's history with `FEED_PATH` and `REPLAY_REPORT`, so they need the sandbox and its cameras.
- The Node.js image version is pinned in one place, the `NODE_IMAGE` argument at the top of the `Dockerfile`; package versions are pinned by `package-lock.json`.
- Isolation was checked three ways, none of them a full proof: the built files contain no outside address (only the SVG namespace string); the page test above; and the image run on a Docker `--internal` network, where an outside request from inside the container failed and the service stayed up, retrying the sandbox. It was not run on a network that allows the sandbox host and nothing else.
