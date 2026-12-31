# Beatport Local Download Userscript

This repository contains the public browser side of the Beatport queue. Existing on-demand installations keep their local helper (loader 1.6.3+). A privately enrolled remote client requires **loader 1.7.0 and core 2.2.0**. Installing a public update does not enroll, migrate, or start a server.

## Remote queue

- A private administrator provisions an exact HTTPS origin with a `/v1` base, a device-specific queue key and permission for that hostname in Tampermonkey. Do not use a wildcard permission. The loader reads the private `beatportLoader.remoteQueue.v1` value from userscript storage. Never put a profile in a URL or share it with a page.
- The Mac mini processes accepted jobs independently. **Venus** targets the music library; **iCloud Drive** saves copies outside that library. A save on the server is not a confirmation of sync to another device. Music import status is separate from file delivery. Account changes for both routes take place on the server.
- Queue requests are restricted to named routes. The remote panel never attempts local pairing, wake, account management or automatic fallback. After a timeout reconnect and check the queue before resubmitting. If your access gateway requires a login, use **Sign in**, then **Reconnect**. The queue key is not passed to the sign-in page or forwarded through redirects.
- Both direct and gateway connections require an authorized device. Use a trusted HTTPS certificate, restrict direct access to the intended LAN, and require validated identity at the tunnel before publishing the remote API. Do not expose the local helper or installer.
- The remainder of the local setup instructions applies to non-migrated installations. Manual TXT files are handled by that local queue only.

## On-demand macOS activation

Core **2.1.14** supports the separately installed launch agent. Use private Swift helper **3.1.0** or newer for the full panel. Helper **3.1.3** adds independent retry logs, safer multi-file transfers and compact issue polling. The private installer opts a browser into this mode by saving `beatportLoader.wakeTransport.v1 = 'launchd'`; public updates preserve that preference. Installing the public userscript alone does not install or enable the launch agent.

Only explicit actions use the activation socket at `127.0.0.1:17855`. Page-load discovery, queue polling and confirmed-download synchronization always use `127.0.0.1:17854`, which is available only while the helper runs. Opening Beatport, opening the queue panel, returning to a tab, or background retries cannot start the helper. The helper still exits after three idle minutes; status reads never extend that deadline. No helper process runs at login or remains alive between uses.

Launchd wake failures are reported without falling back to Hazel. Pairing uses the same explicit activation path and opens the private installer in the requesting browser; `Install Beatport Loader.command` remains the local setup fallback. The wake endpoint requires the existing private bearer key. Pairing requires a separate explicit JSON request and never returns the key or installer URL to the webpage.

## Live queue panel

Core **2.1.14** with private helper **3.1.8** verifies that a retry still refers to the failure you saw. Retry all checks the entire issue list. If the list changed, review Issues and try again. Only one retry can queue for the same item and destination at a time, even if a failed copy and a URL download overlap. Local and Venus remain independent. Older helpers keep their previous behavior.

Slow queue pages can finish rendering while progress changes. Mixed albums show separate local and Venus counts, and completed transfers hide **Send to Venus** across tabs. Album checkmark sync waits for the album to finish.

Loader **1.6.8** adds **Check shared core now** to Loader settings. The result appears inline; reload the page when prompted. **Check loader now** still checks only the published loader version. The obsolete artist/label toggle has been removed. Previously saved preferences are not erased.

Track icons follow the selected destination when both routes have jobs. Hover to see both statuses. If one is active and the other failed, select the failed route to retry it. With only one failure and no other active job, the icon still retries the original destination. On the same route active work takes priority, then the most recently updated failure (stable job ID breaks ties). Use **Issues** to choose any specific failure. Retry by ID preserves the original destination, including after a lost connection.

Helper **3.1.6** adds compact status for active jobs beyond the first 60 without extra polling. Older helpers still work but cannot report active jobs outside their preview.

A late response cannot undo a newer submission’s click protection, replace a more recent pairing status, or pull you out of Settings after a transfer. Only a visible Issues view marks failures as reviewed. Local and Venus badges also follow destination changes in other tabs.

Private helper **3.1.5** preserves retries that arrive while a worker is finishing, honors Pause before starting the next job, and protects a new batch when a TXT filename is reused. These changes require no loader reinstall.

The panel starts collapsed near the top edge, away from the player. It can move to either side, collapses on outside clicks or Escape, and never places a full-page click-blocking backdrop over Beatport. It shows real queue stages, downloaded file/byte counts, per-job destination, failures and retries, and supports pasted batches and pausing after the current job. No fabricated percentage is shown. Delivered files are not described as already imported into a music app.

The collapsed button always names the destination for **new** requests. The panel remembers its side; changing the destination does not redirect existing jobs. Right-click a media button (or press Shift+F10 while focused) for a one-time choice without changing the default. Each destination shows its own action: retry the exact failed job after confirmation, show active status without submitting again, or start a new download. A failed transfer reuses the prepared file. If the job changes while the menu is open, reopen the menu to review it. Shift-click still copies the link. An explicitly confirmed repeat can bypass recent-file suppression, never duplicate active work or overwrite a stored file.

In each tab, a retry blocks overlapping retries of that job until the follow-up queue read finishes, even if an older read was pending or the tab was suspended. Local and Venus retries remain independent. With helper **3.1.7** or newer, an already-handled retry from another browser refreshes the queue without starting more work. If the helper disconnects, active labels show **Last known**. Use **Start / reconnect** to refresh them; a cached failure can still be retried by its original ID.

- **Queue** shows the current phase, prepared file counts, grouped transfers and pending work. Move an item to the front, or cancel a job that has not started. Pause takes effect after the current job. **Transfer prepared files** stays available when idle and connected, even if the waiting jobs are on another page.
- **Issues** includes all unresolved failures, even those hidden by clearing history. Retry one job, retry a prepared transfer without re-downloading it, or confirm Retry all. A red failure icon retries the original job after confirmation. Temporary network errors get at most two automatic retries; permission and credential failures do not enter that loop. Reviewing Issues acknowledges the full list, including more than 200 entries. A later failure of the same job alerts again.
- **History** loads pages on demand. Search by artist, track or release, filter destination and dates, or include cleared entries. These filters stay in History when you switch views and never apply to Queue pages. Clearing hides entries but keeps saved records and audio. **Send to Venus** uses the verified local M4A and keeps the original, without re-downloading or converting. Missing or changed files are rejected; acapellas and tools stay local. On the remote queue, **Transfer queued** requires an explicit acceptance and a new job ID. If the transfer is unconfirmed, check Queue before trying again. The client never automatically repeats the transfer.
- **More** holds the list importer, account and pairing controls. Pasted URLs are normalized and deduplicated by media ID. The summary separates new jobs, retries, existing items and invalid lines. Invalid lines stay in the input for correction.

**Undo a Venus download** (remote queue, core 2.3.0+): in **History**, use the small trash icon beside an eligible completed item. This only requests a preview. For a release, choose one verified track. Check the filename and select **Move to Trash** to remove that Venus file and its Apple Music library entry, including playlist references. Cancel or Escape dismisses the preview. Removing the library entry can affect synced devices. Restoring the file alone does not restore playlists.

The server must verify ownership and the Music match, then recheck a short-lived, single-file confirmation. There is no bulk removal or automatic retry. Duplicates, unverified older downloads, iCloud Drive copies and local helpers are excluded. A separate iCloud copy keeps its checkmark. **Clear completed** only hides the history row; it never removes files.

**More → Loader settings** shows the loader running in this tab (including a private installer’s build suffix) and the active core. With an older or sleeping helper, open **Loader settings** directly in Downloads. Opening settings checks GitHub’s public `loader-version.txt` at most once an hour per installation. **Check loader now** bypasses the hour in the same tab. A failed check keeps the last known release. There is no background release polling, helper wake, automatic installation, or forced reload.

**Available** means GitHub has a release newer than both the running and installed loaders. **Installed · Reload** means Tampermonkey reported a different local version in this browser profile. After a downgrade, the higher-version tab shows this notice only if both installation dates confirm the lower version was installed later. Missing or tied dates favor the higher version, including private build numbers. Only the version and installation timestamp are shared for local installation detection. The anonymous request uses a fixed public URL, sends no page, pairing, or account data, and never executes the response. Cached startup still works offline.

The updated helper advertises these capabilities. Older helpers retain the basic queue and recent history. A clock marks queued work; blue indicates activity, amber indicates a pending transfer, and red indicates an issue. **✓ᴸ** means a recorded local-only download. Hover or focus for status and the recorded destination(s).

The browser restores **✓ downloaded** marks from the helper's saved completed-job records, including jobs submitted through TXT files or pasted lists. These marks have no expiry and remain visible after clearing History, reloading/navigating, or the helper going to sleep. A new or reset browser needs one successful connection to helper 2.0.6+ to rebuild its own cache: use **Start / reconnect** once if it is asleep. Regular queue observations check a compact revision; the full ID/timestamp list is fetched only when it changes. Reads never wake the helper or extend its idle time. Failed/incomplete jobs are not confirmed; later failed retries do not erase earlier successful downloads. Collection records mark the collection ID, not individual track IDs absent from the saved records. A checkmark means downloaded previously, not that the file is still present on disk today.

Queue status reads coalesce overlapping download updates. Helper 3.1.3 also advertises an Issues revision. When it matches, the next summary reuses the previous list without asking SQLite to load and format every failure. Older helpers still send complete snapshots.

Core **2.3.4** rechecks the Mac mini’s download records once on the next normal queue observation, without clearing history. It verifies each changed removal or retained copy before saving the revision. If a write fails, the next observation can repair missing records without rewriting ones already saved. No retry timer is added, and an undo is never replayed.

The core retains a status refresh after successful queue actions, including Retry, Pause/Resume, and Clear History, even if a status request is already running. Overlapping actions share a fresh read after the outstanding request finishes; superseded responses cannot replace queue status. Hidden or suspended pages retain the refresh until restored. Failed actions are not retried automatically.

Track buttons stay beside titles, outside artwork, waveform, and playback controls. Saved checkmarks apply to both rows and the player. Partial row updates and nested marquee text are reconciled without duplicate controls; recycled now-playing links cannot inherit another track's temporary feedback. Download-button pointer events and Enter/Space activation do not also trigger row or player shortcuts; normal player controls and the Safari 27 buffering fix are unchanged.

The core excludes decorative scrolling-text copies from download actions and accessible names. Where download buttons sit inside a marquee, names truncate to fit while buttons stay stationary and visible; full names remain in the download-button tooltips. Artwork, waveform, player controls, and marquees without download actions are unchanged.

Page changes are batched once per animation frame. Each row is scanned once, and only visible media keep storage listeners. The tests run the same startup path as the installed script. Older or incomplete loaders receive an update instruction before controls are added.

The core handles Safari 27 mouse presses that deliver pointer-down/up without a click. Download controls activate once on a matching primary mouse release and consume any following native click, including after a repeat-download confirmation is cancelled. Dragged, cancelled, detached, disabled, or recycled controls do not activate. Shift-click copying, confirmation prompts, keyboard activation, player isolation, and Chrome's normal click handling remain intact.

The shared core turns the collapsed Downloads button red for new, unreviewed failures. Opening Issues acknowledges them (History on older helpers); pre-existing historical failures do not trigger a new alert after first installing this feature. Completed jobs use one line, e.g. **Delivered to Venus** or **3/3 files delivered locally**. A same-folder, same-filename collision is shown as **Duplicate**, leaving the existing file untouched (requires the updated private helper).

If a status request fails after active work was observed or while refreshing a successful action, the panel retries up to four times with delays of 1.5, 3, 6, and 12 seconds, even when collapsed. A current successful response or a new successful action resets the retry budget. Hidden or suspended pages pause observation and resume pending retries when restored; restoration does not replenish the budget. Ordinary idle observations do not receive these retries, and status checks never wake the helper.

Startup discovery yields to foreground queue polling as soon as polling begins. A delayed startup response or error cannot replace newer jobs, counts, failure alerts, or helper connection status, including after the queue becomes idle or a foreground request fails.

The updated helper stays available for three idle minutes, then exits completely. The panel shows the helper's actual remaining minutes/seconds, with a lightweight status refresh while visible to account for activity in other tabs. Status reads never extend the idle deadline. Work in progress keeps the helper awake. **Start / reconnect** wakes the helper and refreshes status without resuming a paused queue. Use **Resume queue** to unpause. Use **Connect Venus** or **Transfer prepared files** to deliver staged work.

The core adds **Beatport account** in the download panel. Enter the downloader username and password and choose **Save downloader account**. This updates both download modes in the existing private local configuration, clears cached sessions, and signs in on the next download; it does not change the Beatport website login or automatically retry failures. Wait for the current job to finish (or use Pause after current job) before saving. Passwords are never fetched or displayed, never saved in userscript/browser storage, and only submitted to the authenticated loopback helper. Fields clear after submission, on closing the panel/account section, and on leaving the page. This requires local helper 2.0.5 or newer; no extra loader permission is needed.

When mounted, Venus appears as a status instead of a disabled button. Connection actions stay hidden in local mode unless there are pending transfers. The UI only requests a connection; private network identity checks and credentials stay in the helper.

The helper is installed separately; this public loader contains no pairing secret. Click **Pair this browser** when setup is needed: the configured activation method (launchd or a Hazel wake file) asks the installed helper to open its private installer in your normal Safari or Chrome session (other browsers use the system default). Approve **Update** in Tampermonkey and reload Beatport. If it says **Reinstall** or warns about resetting settings, cancel. The helper gives each private pairing copy a newer fourth version component so it updates the existing script while preserving preferences; future public patch versions still sort higher. No secret needs to be copied, and later public updates preserve pairing. The button requires the current private helper; the local Install Beatport Loader.command remains a fallback. Advanced connection settings contains manual repair, but is not required when the panel says connected.

Requests use Tampermonkey's localhost grant and authenticated loopback requests. Status reads never launch or keep the helper alive. No always-running helper is required; the local helper exits after its idle grace period. Only legacy Hazel installations require browser downloads to save to the Hazel-watched Downloads folder.

The private helper accepts Safari's UUID-shaped `safari-web-extension://` request origin only with the correct private bearer key and exact loopback Host. Ordinary foreign website origins remain blocked. Address/origin rejections are reported separately from an invalid pairing key.

For manual retries with helper 3.1.3, change only the `.log` extension to `.txt`: `beatportdl-localonly-retry-failed.log` stays local; `beatportdl-retry-failed.log` targets the library. The original mixed retry filename recovers saved local-only failures. **Issues → Retry** is the simplest way to preserve the original destination. A failed **Send to Venus** retries the verified copy by ID; a fresh URL submission does not reuse that failed copy. Browser clicks still create no per-track TXT files.

## Features

- Adds download buttons only for tracks, releases, playlists, and charts. On a multi-track release, use the button beside the album title for the whole release or the buttons in the track list for individual tracks. Artist and label names remain navigation links, including in the player.
- Adds one page-title action for each supported Beatport media page, including library playlists.
- Describes each download action in its tooltip and accessible name, including the link or page title, media scope, local FLAC download, and Shift-click copy shortcut.
- Reconciles controls during Beatport single-page navigation without repeatedly rescanning the entire document.
- Blocks duplicate submissions for 1.5 seconds per item and destination across controls in the same tab. A failed request releases only its own protection, so you can retry immediately without a late failure clearing a newer request’s protection.
- Cleans temporary browser object URLs on a timer or when the page closes.
- Deduplicates repeated links within the same list row and supports Shift-click to copy a canonical Beatport URL.
- Whole artist and label catalogs can still be pasted into **Add a list of links**. This always requires confirmation, regardless of the legacy loader’s artist/label preference.
- Confirmed downloads keep **✓** across history clears and ask before downloading again. An explicit server-confirmed removal updates the remaining destinations or clears the checkmark for the last copy. Older replies without `removed_keys` can still add legacy marks for other items, but only a removal-aware response can change an exact record or confirm a re-download for that item. Recently submitted but unconfirmed items show **↻**; that separate reminder lasts 90 days. Submission cleanup never deletes confirmed-download marks.
- After the last remote copy is removed, a recorded download from the old local helper still prompts once before re-downloading. This requires both a local destination flag and a valid download timestamp. It does not restore a checkmark, count as an iCloud or Venus copy, or bypass server duplicate checks. A remaining iCloud copy or a later confirmed download uses its own destination and timestamp.
- Processes repeated row links once per batch and limits title-control work to relevant changes.
- Provides a destination selector in the queue panel synchronized with the loader menu. Each job retains the destination selected when it was submitted.
- On Safari 27 only, selects standard MediaSource buffering for Beatport's signed-in HLS player to prevent seeks beyond the buffered audio from freezing. Chrome and other browser versions are untouched; no browser security or privacy settings are changed.

## Installation

Current versions on `main`:

| Component | Version | How it is installed and updated |
| --- | --- | --- |
| Loader (`beatport-local-loader.user.js`) | **1.7.0** | Installed and updated by Tampermonkey. |
| Shared core (`beatport-local-hazel.user.js`) | **2.3.4** | Downloaded, validated, and cached by the loader. |

Install [`beatport-local-loader.user.js`](https://raw.githubusercontent.com/gusthedev/beatport-local-downloader-userscript/main/beatport-local-loader.user.js) in Tampermonkey once. The loader installs the shared core automatically; do not install the core as a second userscript.

Disable or remove older copies of **Beatport Local FLAC Download (Hazel)** after enabling the loader to avoid running two copies at once.

## Updates

Update **Beatport Local Download Loader** to **1.7.0** in Tampermonkey, then reload all open Beatport tabs. Use **Update** on the existing script, not a fresh install or settings reset. This preserves pairing, routing and wake preferences. The loader distinguishes the active version from a newer cached version. An empty second tab adopts a successful first download without a duplicate request. Running tabs are never hot-swapped.

**Pairing:** A public update never sets or clears the pairing code. A private installer can fill a missing or malformed code. The first numbered private installer preserves a valid existing code and records its build number (the fourth version component). Only a newer private build can automatically replace a valid code. Reloading, reopening a tab or receiving an older build won't undo **Save pairing**. The marker stores just the build number, not another copy of the code.

If a valid-looking but rejected code survives migration, request **Pair this browser again** for a newer private build, or use **More → Advanced connection settings → Save pairing**. An installer without a usable build number cannot rotate a valid code. Updating the shared core alone does not change the loader or the separately maintained private installer.

- **Shared core:** The loader fetches `beatport-local-hazel.user.js` from `main` through `api.github.com`, using the raw-source response format. This avoids stale branch revisions from the raw edge. Its permissions cover `api.github.com` and the paired local helper at `127.0.0.1`.
- **Loader itself:** Tampermonkey's `@updateURL` and `@downloadURL` remain unchanged and point to `beatport-local-loader.user.js` on `raw.githubusercontent.com`. A shared-core update does not update the installed loader or its permissions.

On first use, the loader downloads, validates, and starts the shared core. After that it tries the cached core at `document-start`. With an active core, automatic update checks on page load run at most hourly using conditional requests. A newer core is cached for the next Beatport page load.

Loader **1.6.8** keeps one core for offline startup. An invalid download leaves the cache intact. If a saved core fails during startup, the loader discards it and blocks the same failing code from being saved again. There is no automatic return to an older version. Check for an updated core when online. Late responses from other tabs cannot overwrite a newer update.

To fetch the current core immediately, choose **Downloads → Loader settings → Check shared core now** (under **More** when connected), or use Tampermonkey's **Check for shared-core updates now** menu command, then reload Beatport. Use **Show shared-core status** to check the active and cached versions; the current core is **2.3.4**. Other menu commands show the download panel or switch new jobs between normal and local-only routing.

Enter or Space expands the account section. Enter inside a credential field submits the form. The fields clear immediately on submission.

### Safari 27 playback

The current loader grants access to Beatport's page player through `unsafeWindow`, which the core uses for the Safari 27 playback fix. On Safari 27 only, the fix selects standard MediaSource buffering for Beatport's signed-in HLS player to prevent seeks beyond the buffered audio from freezing. Chrome and other browser versions are untouched; no browser security or privacy settings are changed. Credentials remain local and are neither read nor sent by the fix.

Remove the temporary standalone **Beatport Safari Playback Fix** if previously installed, then reload Beatport. When the core starts after playback has already begun, the corrected buffering preference takes effect on the next track load.

## Privacy

This repository does not distribute a server address, user pairing keys, account settings or personal file paths. The default queue address is loopback. A remote client sends the selected media URLs, destination and queue operations to the privately configured service and reads status from it. GitHub version checks do not include that connection profile. Never publish a paired loader, configuration, queue database or personal logs.

## Development checks

Development requires Node.js `>=26.13.1`. Use the version pinned in `.node-version` to match CI.

Run `npm ci` followed by `npm test`. The tests (including jsdom browser fixtures) cover accepted and rejected Beatport URLs, canonicalization, current page rows/player landmarks, cross-browser DOM wrappers, mutation batching, single-page navigation, singleton startup, single-core caching and failed-update recovery, manual cache bypass, loader requirements, direct queue submissions, Hazel wake/pairing files, copy/confirmation behavior, duplicate prevention, and temporary URL cleanup.

Changes to `beatport-local-hazel.user.js` must change its semantic `@version` relative to the PR base or the previous main revision. Keep `CORE_VERSION` equal to `@version`; CI enforces this consistency even when the core is unchanged. CI compares the tested PR merge result with its exact base, or the main push tip with the push's previous revision, fetching only that base at depth one. Dependency-only (including Dependabot), workflow-only, documentation-only, and loader-only changes do not require a core bump. Only bump a loader version when that loader changes.

When changing the loader version, update `loader-version.txt` with the same public three-part version. Tests compare it with the loader header; never include a private installer build.

To run the same check locally with the base and candidate commits available locally (CI uses the PR merge commit as the candidate):

```sh
node scripts/check-shared-core-version.cjs <base-sha> <candidate-sha> beatport-local-hazel.user.js CORE_VERSION
```
