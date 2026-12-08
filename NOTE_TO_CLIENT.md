# Northshore Plant 2 perimeter alarms — note on the proof of concept

To: Anil, Northshore Plant 2 · Re: CID-TH-PIDS

## What it does

The night operator gets one screen: the fence on a map, and a short list of the alarms that need a person. Every fence alarm is checked against what else the site knows — the nearest camera, the guards' patrol tags, the weather, and the state of the fence controllers — and is then either **raised** (likely intrusion, or unexplained and needs a look, or part of the fence has gone blind) or **recorded with its reason** (guard walking past, animal on camera, wind or rain). Nothing is deleted: every suppressed alarm is listed with why.

**On your recorded night of 6 December, played ten times faster than real time, 309 fence alarms became 10 items for the operator:** the person at zone 12 at 00:50, raised as an intrusion in the middle of the wind with the camera picture attached, and 9 alarms on the tank-farm stretch shown under your insurer's rule. The other 245 were recorded with a reason: 184 wind, 40 guards on patrol, 4 animals seen on camera, 17 single faint alarms with nothing on camera. On the night of 2 December, the cut at zone 24 is raised as an intrusion at 01:47 with a person on camera.

The rules it follows: a person on camera, or three or more hard hits a few seconds apart on one zone, is an intrusion, whatever the weather; an alarm is only dismissed on positive evidence; anything unexplained after 45 seconds goes to the operator; an intrusion is never downgraded automatically. **Your insurer's condition is built in: every alarm on zones 19–23 is shown to the operator at once and never filtered**, with the likely cause attached.

## What is real and what is mocked

- **Real:** it reads your gateway's live feed (both fence controllers, weather, patrol tags), points and reads your cameras, and posts incidents in the agreed format. It was tested against the seven recorded nights and the camera service you provided.
- **Not real yet:** the "nights" are your recordings, not the live plant. Acknowledging an alarm on the screen is stored only in the program's memory and is not sent anywhere. There is no login, no history after a restart, and no alert outside the screen (siren, phone, radio).
- **Assumed, not confirmed by you:** every rule except the tank-farm one. In particular, alarms where the camera confirms an animal at the tree line are recorded, not raised; you did not say which you want. Each rule is one entry in a settings file and can be changed without touching the program.

## What I found that you should know

1. **The east controller (zones 19–26) speaks a different message format from the documented one.** The fence cut on 3 December produced five clear, strong alarms on zone 24 at 01:47 — more than four hours before it was found. We read that controller correctly now; I would like to know whether your panel ever did.
2. **The connection to the gateway drops about every 46 seconds.** The program reconnects and loses nothing, but the cause should be fixed at the gateway.
3. **Controller A's clock is 3 minutes 10 seconds slow.** We use the gateway's time instead.
4. **Zone 9 has no camera**, and one camera covers five zones on the east side. Alarms there cannot be checked as well as elsewhere.
5. **Animals visit the tree line (zones 14–16) most nights** — ten visits in seven nights, three in the register.

## What phase 1 needs

1. Your remaining site rules in writing (response times, animals at the tree line, what a disabled zone means).
2. The east controller's documentation, which you expect after Friday, and the list of states either controller can report.
3. A machine on the plant network, and one person from security to review a week of results with us.
4. A decision on where alarms go besides the screen, and where operator actions are kept.

## How long

Estimate, to be confirmed after items 1–3: **6 to 8 weeks** — 2 weeks running silently beside the current panel to compare, 3–4 weeks to add operator log, login, restart-safe storage and alerting, 1–2 weeks of supervised trial on night shift.

## Risks

- **Missing an intruder is the cost that matters.** The system is set to raise when unsure, so expect some unnecessary reviews rather than silence.
- **Seven nights is a small sample** with two real events. No night had moderate wind or light rain, so those thresholds are untested, as is a person who climbs slowly and quietly.
- **A guard's tag currently explains alarms near it.** An intruder beside a patrol would still be raised on the strong pattern, but a weak one would not. This needs your view.
- **The cameras are the main witness.** A camera that is busy, down or fogged turns a decision into a review.
