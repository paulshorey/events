# Countyfairgrounds organizer date review, December 1, 2026

Four of five rejected listings have organizer-supported event dates. Jackson County Fair remains open. The directory reported an end date before the start for each of the five in run `8a32013a-b77f-4b77-9385-b56bccb4f71f`. Kansas page 16, Minnesota page 23 and Oklahoma page 36 retain the original claims. [Dashboard run](http://localhost:4700/?tab=runs&run=8a32013a-b77f-4b77-9385-b56bccb4f71f)

| Directory ID and listing | Directory start → end | Organizer evidence in saved HTML | Review outcome |
|---|---|---|---|
| 518 · Leavenworth County Fair, Tonganoxie, KS | 2027-08-27 → 2027-07-31 | The fair heading reads `July 27 - 31, 2027`. [Fair organizer](https://leavenworthcountyfair.com/fair/) | July 27–31, 2027 |
| 23184 · Magic of Lights, Eagan, MN | 2027-11-20 → 2027-01-02 | `11/20/2026-1/2/2027` appears beneath the Viking Lakes location heading. The page gives an Eagan street address. [Event organizer](https://magicoflights.com/locations/viking-lake-mn/) | November 20, 2026–January 2, 2027 |
| 24491 · Oddities and Curiosities Expo, Tulsa, OK | 2027-06-26 → 2027-06-07 | `June 26-27, 2027` appears on the promoter's ticket page for Tulsa Expo Center. The organizer's schedule independently gives the same two local dates at Expo Square in Tulsa. [Ticket listing](https://www.showpass.com/tulsa-oddities-curiosities-expo-2027/) · [Organizer schedule](https://odditiesandcuriositiesexpo.com/pages/schedule-tickets) | June 26–27, 2027 |
| 4621 · Freeborn County Fair, Albert Lea, MN | 2027-09-03 → 2027-08-08 | The county fair page now reads `August 3 - August 8, 2027`. The earlier search-engine copy displayed the 2026 edition. [County fair office](https://freeborncountymn.gov/490/Freeborn-County-Fair) | August 3–8, 2027 |
| 4675 · Jackson County Fair, Jackson, MN | 2027-08-27 → 2027-07-31 | The organizer still prints `July 28-August 1, 2026`. Another header group shows `July 27 - July 31` alongside a countdown targeted to `2027-07-27`. Its displayed range lacks a year. [Fair organizer](https://www.jacksoncountyfairmn.com/) | Unresolved. Recheck once the organizer explicitly dates the 2027 range. |

The Minnesota directory row for Magic of Lights links to the organizer’s Viking Lakes location page. The organizer confirms its 2026–27 season there. Which season the directory intended remains uncertain. The review retains both claims.

## Date precision

Each confirmed range has calendar-day precision. Magic of Lights gives separate operating hours by weekday. The Tulsa ticket listing shows June 26 at 10 a.m. and June 27 at 5 p.m. CDT. The organizer's embedded tour feed agrees on both local dates and gives a different closing instant. Use the dates alone for the correction. The schedule page identifies the widget's artist as `1f266042-a39d-4e3a-9be3-d451b13ac1cb`. Its Tulsa tour event is `e57cd95a-197d-4cd2-9a78-786283703522`. [Organizer's tour feed](https://cdn.seated.com/api/tour/1f266042-a39d-4e3a-9be3-d451b13ac1cb?include=tour-events)

## Replaying the evidence

The primary checkout holds the captured bytes, fetch manifest and proposed review records in `.artifacts/organizer-date-evidence-2026-12-01/`. Each item's HTML file is named for its directory ID. All five returned HTTP 200 at `2026-12-01T22:05:15Z`. Each record in `reviews.json` identifies the final HTTPS URL, UTC observation time, SHA-256 digest, local capture filename, matching text and proposed decision. `manifest.json` also covers the supplementary organizer schedule captures. The dated Showpass event is visible in ordinary HTML. The independent schedule corroboration is stored in `24491-schedule.json`.

| File in evidence directory | SHA-256 |
|---|---|
| `518.html` | `940e5f6b7880aa214acaa747d78edafe40515811de148b4f0b7c2d79e89bc4db` |
| `23184.html` | `10c063cef159c1e233e16c03b8c88cbe8a55e4c532ab86b2a3a8bb38cf512df1` |
| `24491.html` | `8e49c47cef033151beace13643f950a317ee460131f3623cd30e472082cd86bf` |
| `4621.html` | `a44b3b1032861b1a7ad14cb376669889ba2e54c64be4e94c961b56e7cc76b64b` |
| `4675.html` | `b21ef6dc5fe404a9c149ec2914b0a2b9eb6f4b7d3b1f0685b8ac92de468881a1` |
| `24491-schedule.json` | `2d6251d4bc27a29d427504d13b3896bb3dc5d9dfc608fd037ffa5e8e7cee9fb0` |
