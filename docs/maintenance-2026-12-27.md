# Recall 3.7.3 maintenance checks

The compatibility target is [League patch 26.24](https://www.leagueoflegends.com/en-us/news/game-updates/league-of-legends-patch-26-24-notes/). The connected Windows client reported the 16.24 family. The bundled catalog uses [Data Dragon 16.24.1](https://ddragon.leagueoflegends.com/api/versions.json).

## League client and history

These are read-only integrations verified against the available client. Riot describes the [League Client API](https://developer.riotgames.com/docs/lol) as unsupported, so clients and regions may differ.

| Local source | What to check |
| --- | --- |
| `/lol-patch/v1/game-version` | The sidebar shows the build family alongside connection status. A missing version leaves connection status intact. |
| `/lol-game-data/assets/v1/champion-summary.json` | The catalog can populate before the full inventory becomes available. A new offline profile can browse the bundled roster. |
| `/lol-game-data/assets/v1/items.json` and `cherry-augments.json` | Current names and icons appear in Review. Saved items and augment summaries remain usable after disconnect. |
| `/lol-game-queues/v1/queues` and gameflow | Check the current Arena, Mayhem, URF and League Classic queues. Arena shows squads and recorded events without inventing two-team statistics or unsupported map playback. |
| Local match history and timelines | If the account-specific route is unavailable, Recall checks ownership on the current-summoner response before accepting it. Initial sync persists raw evidence, normalized timelines and grades. A retry can finish from retained data. A failed grade stays pending until both Grade and RVI commit. |

Schema 38 retains challenge eligibility and reverse progress, corrects queue classification and records unfinished grading work. Legacy matches with an existing Grade retain their original scoring cohort. Review separates the 0–100 Recall Score from legacy scores and uses the game's ID when selecting detailed observations. See [analytics methodology](data-integrity-and-analytics-methodology.md) and [calibration](recall-vector-index.md).

The upgrade rehearsal covered 207 graded lobbies. A fresh sync graded 15 of those lobbies again with its own local reference. All 2,220 participant grade records matched their letter bands and stored breakdowns. The checks reconciled 11,550 component contributions, including the neutral weight for missing evidence. Across 139,500 metric observations, all available scores were within range and unavailable scores stayed empty. These checks validate internal consistency. They cannot establish how well grades predict future performance.

A grade depends on the local comparison group and available evidence. The same history produced identical grades and 9,300 identical metric observations across repeated clean syncs. A different frozen reference can produce a different grade for the same performance. Recall now excludes the subject match even if Riot supplies its regional ID after the original local reference was frozen.

### Repairing older recordings

Older recordings sometimes kept the previous match ID after a missed transition. Recall checks the capture clock before using saved levels, runes, deaths and live events. It joins live kills to post-game events one to one. Ambiguous player names cannot override a known participant. For affected local timelines, the repair reads the original linked payload, rechecks the observations and updates the derived timeline. It never moves recordings between games or replaces a selected Match-V5 timeline with local data.

The schema upgrade alone preserved the stored scores. Replaying the repair on a copy corrected 44 timelines with stale or unresolved live events. All 307 retained timelines kept their original payload links and capture dates. The corrected evidence changed three of 207 owner scores, including two letter changes. All retained their original grading recipes. An interrupted run can resume from the saved evidence.

Review reuses up to eight sets of personal records per open database. A local write or a commit from a worker invalidates the summaries before reuse. The cache excludes active transactions and holds no decoded timelines. The same record values were returned in 427 comparisons with uncached queries.

The gameflow test starts with a saved session, withholds the current game ID, then switches games without an end event. It also resets the clock with no transition event while the old ID is still being reported. It checks that each game receives its own snapshots, a delayed terminal event cannot close the new game, and quitting interrupts post-game retries. The HTTP and WebSocket feeds in this test are synthetic.

The same test signs in another account on the existing League connection. A conflicting local draft identity or confirmed switch in gameflow pauses capture until Recall checks the signed-in account. The first frame from the new Practice game must appear only under the new account.

## Minimap verification

The tracker detects champion portraits and HUD features with OpenCV and ONNX. A process restart must confirm the owner and game ID through League before using a saved session. A completed game can recover saved minimap observations after an interrupted finalization. Path reconstruction stays disabled during active play. Recordings can supply death and respawn times even without a League timeline. Older minimap chunks lack a capture-session ID. Roster and elapsed-time checks can reject contradictions, but a reused key with a matching champion, side and plausible clock may be indistinguishable.

### Practice Tool playback

**Review → Practice** appears when the current account has a completed Summoner’s Rift Practice Tool recording with a verified local champion. The picker requires a continuous pair of observations meeting the 0.68 playback threshold or a separately confirmed local camp clear. Playback shows only the local champion and local clears. The strip under the scrubber marks observed movement. Use the position button to jump between sightings and the first-clear list to seek to a camp. Missing positions stay blank. Practice has no competitive scoreboard and stays out of grades, sessions and match statistics.

On an isolated history copy, 13 runs opened with observed movement and one opened with a local camp clear only. One interrupted analysis was rebuilt from saved chunks. Six more practice games had insufficient evidence. All 20 remained outside competitive history. The Electron checks exercised selection, fractional-second seeking, expanding and closing the map, and reopening without a League connection.

The 16.24 client identifies queue 3140 as Multiplayer Practice Tool Custom. Both the queue and the mode can identify a run. A usable later client summary can repair a missing game duration and its per-minute rates. It leaves valid clocks, conflicting source values and imported Match-V5 durations intact.

### Detector measurements

The optional `pnpm minimap:vision:evaluate` run used the prepared spectator test split described in the [training guide](../minimap_training/README.md). A correct point matches the champion and lies within eight pixels on a 320-pixel map. Each label is matched at most once.

| Observation | Result |
| --- | ---: |
| Frames / games | 2,047 / 73 |
| Correct / accepted observations | 14,280 / 14,574 |
| Correct / visible labels | 14,280 / 18,605 |
| Precision / recall | 97.98% / 76.75% |
| Recall for crowded / isolated markers | 66.29% / 89.89% |

The detector now keeps two nearby teammates for roster assignment when it strongly recognizes two different champions. The separate validation split gained 22 correct points and lost two false points. On the test split the change added 34 correct points in crowds and one false point overall. Isolated results were unchanged.

The test uses a known roster and sparse frames. It measures point detection. It cannot measure continuous local-player tracking or camp attribution. Locke, Yunara and Zaahen had synthetic coverage only in the separate roster check. The detector weights were unchanged.

Separate desktop simulations varied HUD scale, placement and resolution from 720p to 4K. On 43 validation frames with a 308-pixel map and stale 270-pixel setting, the corrected crop matched 312 of 381 labels, equal to the known crop. The obsolete crop matched two. A weak or hidden outer border can still reduce calibration accuracy.

## Repeatable checks

- Run `pnpm verify:ci` on Windows for type checks, tests, Electron flows, the production build, native dependencies and an unpacked package check.
- Check the dependency graph with `pnpm audit` and `pnpm audit --prod`. Run `pnpm install --frozen-lockfile` when testing the native build from a fresh checkout.
- Use `pnpm minimap:roster:check` and `pnpm minimap:roster:check-remote` to compare the local model roster and current portrait data.
- To rehearse an upgrade, work on a database backup in a separate `RECALL_USER_DATA_DIR`. Check integrity and foreign keys before and after reopening, then compare grade and recipe identities, labels, timeline counts and review navigation.
- For a live check, start Recall before a Summoner's Rift practice game, confirm capture in Settings, and change the minimap size and side. After the game, check the same moments in Review → Practice, including a visible camp clear with advanced jungle timers enabled. Repeat offline after closing League.

The connected-client checks used recorded games. No new Summoner's Rift game was played during this pass. The optional keyed Match-V5 import was exercised with fixtures.
