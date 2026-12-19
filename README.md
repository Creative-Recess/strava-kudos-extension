# Strava: Auto Kudos

A browser extension that gives kudos to the 100 most recent activities in your Strava feed, in one click.
Works in Chrome, Brave and other Chromium browsers.

## Installation

It isn't in the Chrome Web Store, so it's installed from this folder:

1. Get the code: on GitHub, click **Code** → **Download ZIP** and unzip it, or `git clone https://github.com/Creative-Recess/strava-kudos-extension.git`.
2. Open your browser's extensions page: `brave://extensions` in Brave, `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (toggle in the top right).
4. Click **Load unpacked** and select this folder.
5. Pin the extension from the puzzle-piece menu in the toolbar so it's one click away.

After pulling new changes, click the reload icon on the extension's card, then refresh any open Strava tab.

## Usage

1. Click the extension icon, then **Give Kudos**.
   On any page that isn't Strava, the button says **Open Strava & give kudos**: it opens your Strava dashboard in a new tab and works there.
2. You need to be logged in to Strava.

The extension loads your dashboard and gives kudos to every activity you haven't already kudosed, scrolling the feed for more as it goes, until it has checked your 100 most recent activities.
You can close the popup while it runs - reopen it to check progress.
The popup also opens by itself when you arrive on Strava from another site, as a nudge (moving between pages within Strava doesn't count).
For now that's every time you arrive; `AUTO_OPEN_EVERY_MS` at the bottom of `background.js` sets the shortest gap between automatic openings, e.g. `24 * 60 * 60 * 1000` for once a day.
The popup also shows how many kudos you've given today, in the last 7 days and all time.
Those go up as each kudos lands, so a run that stops partway still counts what it gave.

## How it works

- `background.js` (service worker) runs the whole flow, so it isn't interrupted when the popup closes.
  It navigates the tab to `/dashboard?num_entries=100` (opening a new tab first if the current one isn't on Strava), waits for the page to load, then injects a function that finds every `button[data-testid="kudos_button"]`.
- Strava no longer shows 100 entries up front, whatever `num_entries` says, and loads more as you scroll.
  So the function gives kudos to the activities on the page while asking for the next batch (scrolling to the bottom of the feed, and pressing any "load more" style button), and repeats until it has checked 100 activities or the feed stops growing.
  Kudos go out while the feed is still loading, and activities are tracked one by one, in case Strava takes older posts off the page as you scroll.
  The popup shows how many kudos it has given and how many activities it has checked so far.
- Buttons that already show kudos (filled icon, or a "View all kudos" title) are skipped.
- The rest are clicked one at a time, 400ms apart, to stay well clear of Strava's rate limits.
- Each activity is scrolled into view, clicked, and checked a moment later by finding its button again (by its `/activities/<id>` link), since Strava redraws the button after a kudos.
  Only kudos that actually show are counted, each as it lands.
- Run state lives in `chrome.storage.session` and daily totals in `chrome.storage.local`; `popup.js` just renders them.
- Opening by itself: `background.js` watches tabs load, keeps the list of tabs on Strava in `chrome.storage.session`, and calls `chrome.action.openPopup()` when a tab arrives on Strava.
  That needs a recent Chromium (Chrome 127 or later); on older ones the call fails quietly and the popup only opens from a click.

## Troubleshooting

- **The popup doesn't open by itself** - the browser may not allow it (it needs Chrome 127 or later, or a Brave built on it).
  Open the extension's service worker console from its card on the extensions page to see the warning.
- **"Log in to Strava in this tab, then try again."** - Strava sent the dashboard to its login page.
- **Fewer than 100 activities** - the feed stopped growing before 100 (a quiet feed, or Strava changed how it loads more).
  The loading loop is the `for (let misses = 0; ...)` block in `giveKudosInPage`.
- **"No kudos buttons found."** - Strava has probably changed its page markup.
  Inspect a kudos button on the dashboard and update the selector in `giveKudosInPage` in `background.js`.
- **"N kudos didn't go through"** - Strava rejected some kudos, most likely due to rate limiting.
  Wait a while and run it again; it will only retry the ones that are missing.

## Icons

`icons/icon.svg` is the source design (`icons/icon-small.svg` is the simplified 16px version without the sparkles).
The PNGs in `icons/` are exported from them.
The thumbs-up shape is adapted from [Lucide](https://lucide.dev) (ISC licence).

## Licence

MIT, see [LICENSE](LICENSE).
