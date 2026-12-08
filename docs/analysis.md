# Seven recorded nights: what the feeds show

Every figure here is printed by `node tools/analyse/main.ts` (add `--json` for one machine-readable document) over the recordings in `data/captures/`, which are not in the repository; record them with `npm run capture -- history --night all`. Times are site time (+05:30) on the gateway clock. A night is named by the date it starts on. "Level" is controller A's `level` or controller B's `intensity` × 100.

## The two real events

| Event                            | When                              | What the fence sent                                                                                          | Around it                                                                                                     |
| -------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Fence cut, zone 24 (found 06:10) | night of 2 Dec, 01:47:20–01:47:48 | Controller B, `E-06`: 5 alarms about 7 s apart, intensity 0.80 0.88 0.76 0.90 0.83 (`m-0008917`…`m-0008926`) | Calm, no tag nearby, no other zone alarming. First tag at that reader afterwards: 02:34:31, the 02:00 patrol. |
| Person at zone 12 (logged 00:52) | night of 6 Dec, 00:50:10–00:50:42 | Controller A: 5 alarms about 8 s apart, level 74 86 79 81 72 (`m-0030855`…`m-0030868`)                       | Gusts of 58 km/h. The 73 other north-side bursts within ten minutes were single alarms peaking at 30–65.      |

Of 1,150 alarms in 1,110 bursts, "four or more alarms on one zone with a median gap of 10 s or less" matches these two and nothing else.

## What explains the rest

| Cause                    | Share                         | Signature                                                                                                                                                                |
| ------------------------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Weather                  | 538 bursts                    | North/north-west wind gusting 45–60 km/h sets off only the north side, single alarms peaking at 65 or less. Rain of 8–12 mm/h sets off all sides, peaking at 44 or less. |
| Patrols                  | 265 bursts                    | A tag on the same or next zone within a minute; peak 60 or less. All 14 scheduled patrols ran, 47.7 minutes each, clockwise.                                             |
| Animals at the tree line | 10 visits (3 in the register) | 6–10 alarms over 3–4 minutes, 15–44 s apart, level 40–80, wandering between zones 14, 15 and 16, in calm weather.                                                        |
| Background               | 217 lone alarms               | Calm weather, level 5–35, every side, 23–37 a night. Cause not determined.                                                                                               |
| Sensor fault             | 1                             | Zone 3 reported `NO_RESP`, a state the protocol does not document, 03:12:03–03:18:03 on the night of 1 Dec. No alarms near it.                                           |

## Things the documents do not say

- Controller A's clock is a fixed 190.2 s slow; every other source is within 1.4 s of the gateway.
- Controller B's intensity × 100 is comparable to A's level (patrol medians 41 and 35; rain 19 and 19).
- 269 lines carry a gateway time up to 0.3 s earlier than the line before, so arrival order is not time order.
- 189 weather readings report a gust lower than the mean wind.
- The supervisor's east-side walk on the night of 5 Dec (03:15–03:34) is not in the register. Tags G-05 to G-08 never appear.
- The guard sent to zone 12 on 7 Dec left no tag trace.

## What seven nights cannot tell us

- The wind or rain level at which alarms start: no gust between 25 and 44 km/h and no rain between 0 and 8 mm/h was recorded.
- What strong wind from any direction other than north/north-west does.
- Whether the seven unlogged tree-line visits were animals.
- How a controller that goes silent behaves: no heartbeat gap occurred.
