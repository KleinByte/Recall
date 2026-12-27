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
| Local match history and timelines | Initial sync persists raw evidence, normalized timelines and grades. A retry can finish from retained data. A failed grade stays pending until both Grade and RVI commit. |

Schema 38 retains challenge eligibility and reverse progress, corrects queue classification and records unfinished grading work. Legacy matches with an existing Grade retain their original scoring cohort. Review separates the 0–100 Recall Score from legacy scores and uses the game's ID when selecting detailed observations. See [analytics methodology](data-integrity-and-analytics-methodology.md) and [calibration](recall-vector-index.md).

## Minimap verification

The tracker detects champion portraits and HUD features with OpenCV and ONNX. A process restart must confirm the owner and game ID through League before using a saved session. A completed game can recover saved minimap observations after an interrupted finalization. Path reconstruction stays disabled during active play.

The optional `pnpm minimap:vision:evaluate` run used the prepared spectator test split described in the [training guide](../minimap_training/README.md). A correct point matches the champion and lies within eight pixels on a 320-pixel map. Each label is matched at most once.

| Observation | Result |
| --- | ---: |
| Frames / games | 2,047 / 73 |
| Correct / accepted observations | 14,246 / 14,539 |
| Correct / visible labels | 14,246 / 18,605 |
| Precision / recall | 97.98% / 76.57% |
| Recall for crowded / isolated markers | 65.96% / 89.89% |

The test uses a known roster and sparse frames. It measures point detection. It cannot measure continuous local-player tracking or camp attribution. Locke, Yunara and Zaahen had synthetic coverage only in the separate roster check. The detector weights were unchanged.

Separate desktop simulations varied HUD scale, placement and resolution from 720p to 4K. On 43 validation frames with a 308-pixel map and stale 270-pixel setting, the corrected crop matched 312 of 381 labels, equal to the known crop. The obsolete crop matched two. A weak or hidden outer border can still reduce calibration accuracy.

## Repeatable checks

- Run `pnpm verify:ci` on Windows for type checks, tests, Electron flows, the production build, native dependencies and an unpacked package check.
- Use `pnpm minimap:roster:check` and `pnpm minimap:roster:check-remote` to compare the local model roster and current portrait data.
- To rehearse an upgrade, work on a database backup in a separate `RECALL_USER_DATA_DIR`. Check integrity and foreign keys before and after reopening, then compare grade and recipe identities, labels, timeline counts and review navigation.
- For a live check, start Recall before a Summoner's Rift practice game, confirm capture in Settings, and change the minimap size and side. After the game, check the same moments in Review, including a visible camp clear with advanced jungle timers enabled. Repeat offline after closing League.

The connected-client checks used recorded games. No new Summoner's Rift game was played during this pass. The optional keyed Match-V5 import was exercised with fixtures.
