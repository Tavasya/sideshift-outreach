# SideShift outreach

Playwright invite script and the shared creator do-not-contact list for Visibletrader.

## Setup

Install Node.js, then run:

```sh
npm ci
npx playwright install chromium
node sideshift-bulk-invite.mjs
```

In the browser, log into SideShift, open Discover > Creators, apply your filters, and select the Visibletrader Creator Campaign job. The target is 500 new invitations per run; `CHECKPOINT = 0` disables the review pause. The bot sends whichever message template SideShift loads, without selecting a template or validating its wording. Review the loaded message before starting. `SENDER_NAME` is Rex for the one-time sender-name prompt.

From a second terminal in this directory:

```sh
touch go
```

The script sends real invitations and uses invite credits. To stop, run `touch stop` or press Ctrl+C. If a checkpoint is enabled, `touch continue` resumes after the checkpoint.

## Shared list

`SideShift Outreach.csv` contains Rex's current-team do-not-contact list (22 entries as of November 29, 2026). The script merges it with shared `invited.json` on startup. Historical contacts outside these files are not automatically excluded.

`invited.json` is tracked in Git and saved after each creator is processed, including failed, unconfirmed, and excluded entries. Before each run, pull the latest changes from the shared repository. After each run, commit and push `invited.json` so the other person can pull the updated list. Saving the file does not automatically commit or push it.

If both people change `invited.json`, resolve conflicts by keeping the combined set of names from both versions. Coordinate runs: each bot loads the list at startup, so pushing during another person’s run does not update their running bot. Both people must use the same repository or sync changes between their forks.

Other runtime files (`invites.csv`, browser login profile, control flags, diagnostics, source exports, and backups) remain local and excluded from Git.


The bot supports the newer SideShift invite dialog, retries send clicks up to three times, and checks the remaining invite count or dialog closure for confirmation. Failed, unconfirmed, and stalled-discovery diagnostics are saved under `debug/` as screenshots and popup details; these remain local.

Shared invite history was initialized on November 29, 2026 using Rex’s `SideShift Invited Creators 2026-11-28.csv`: 486 unique names (22 team members and 464 creators, including sent, unconfirmed, and excluded entries). The prior history is saved in `invited.json.before-rex-import-20261129.bak`; the source CSV and backup remain excluded from Git.
