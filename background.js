// Runs the kudos flow end to end: load the dashboard (opening Strava in a new tab if needed), then
// give kudos to the activities on the page, scrolling for more, until 100 have been checked.
// Lives in the service worker (not the popup) so it keeps going if the popup closes mid-run.
// Progress is kept in chrome.storage.session so a reopened popup picks it up.

const DASHBOARD_URL = 'https://www.strava.com/dashboard?num_entries=100';
const IDLE_STATE = { status: 'idle', given: 0, checked: 0, wanted: 0, message: '' };

// Source of truth for the current run. Storage is only a mirror for the popup.
let run = IDLE_STATE;
const isBusy = (state) => state.status === 'loading' || state.status === 'running';

function setRunState(patch) {
    run = { ...run, ...patch };
    return chrome.storage.session.set({ run });
}

// If the browser stopped the service worker mid-run, storage still says "running" and the
// popup button would stay disabled forever. On startup, clear that stale state.
const ready = chrome.storage.session.get('run').then(({ run: stored }) => {
    if (stored && isBusy(stored)) {
        return setRunState({ ...stored, status: 'error', message: 'The last run was interrupted. Try again.' });
    }
});

function todayKey() {
    // Local date, so "today" matches the user's day rather than UTC.
    return new Date().toLocaleDateString('en-CA');
}

async function recordKudos(count) {
    if (count === 0) return;
    const { dailyCounts = {} } = await chrome.storage.local.get('dailyCounts');
    const key = todayKey();
    dailyCounts[key] = (dailyCounts[key] || 0) + count;
    await chrome.storage.local.set({ dailyCounts });
}

/** Wait until the tab isn't loading any more (it may already be done). */
async function waitUntilLoaded(tabId, timeoutMs = 30000) {
    for (let waited = 0; waited < timeoutMs; waited += 250) {
        if ((await chrome.tabs.get(tabId)).status === 'complete') return;
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('Strava took too long to load. Try again.');
}

/**
 * Give kudos in the tab. If Strava replaces the page while that's running (it reloads or redirects the
 * dashboard), the browser drops it ("Frame with ID 0 was removed"): then wait for the new page and go again.
 */
async function giveKudosInTab(tabId, tries = 3) {
    for (let attempt = 1; ; attempt++) {
        // A page replaced mid-run can fail, come back with no result, or (at the wrong moment) never come back
        // at all. So also watch the tab. But the browser reports "loading" when Strava only changes the address
        // on the same page too (as it does while the feed loads), so check the page itself before giving up on
        // it: the run leaves a marker on the page, and only a page without it is a different page.
        let stopWatching;
        const replacedPage = new Promise((resolve) => {
            let checking = false;
            const listener = async (updatedTabId, changeInfo) => {
                if (updatedTabId !== tabId || changeInfo.status !== 'loading' || checking) return;
                checking = true;
                await new Promise((wait) => setTimeout(wait, 1000));
                if (!(await runStillOnPage(tabId))) resolve(null);
                checking = false;
            };
            chrome.tabs.onUpdated.addListener(listener);
            stopWatching = () => chrome.tabs.onUpdated.removeListener(listener);
        });
        const injected = chrome.scripting.executeScript({ target: { tabId }, func: giveKudosInPage }).then(([first]) => first);
        injected.catch(() => {}); // if the tab is replaced first, this one's own failure no longer matters
        try {
            const injection = await Promise.race([injected, replacedPage]);
            if (injection?.result) return injection.result;
            if (attempt >= tries) throw new Error('Strava kept reloading the page. Try again.');
        } catch (error) {
            const replaced = /frame with id|was removed|no frame|frame was|page.*navigat/i.test(error.message);
            if (!replaced || attempt >= tries) throw error;
        } finally {
            stopWatching();
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
        await waitUntilLoaded(tabId);
    }
}

/** Whether the kudos run is still going on the page in this tab (false for a new page, or one that can't be reached). */
async function runStillOnPage(tabId) {
    try {
        const [probe] = await chrome.scripting.executeScript({ target: { tabId }, func: () => window.__autoKudosRunning === true });
        return probe?.result === true;
    } catch {
        return false;
    }
}

function waitForTabComplete(tabId, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            chrome.tabs.onUpdated.removeListener(listener);
            reject(new Error('Strava took too long to load. Try again.'));
        }, timeoutMs);

        // Only a load that starts after this was asked for, and ends on a Strava page, counts: the page that
        // was there before (still loading, or a new tab's blank page) finishing first isn't mistaken for it.
        let started = false;
        function listener(updatedTabId, changeInfo, tab) {
            if (updatedTabId !== tabId) return;
            if (changeInfo.status === 'loading') started = true;
            if (started && changeInfo.status === 'complete' && tab.url?.startsWith('https://www.strava.com/')) {
                clearTimeout(timer);
                chrome.tabs.onUpdated.removeListener(listener);
                resolve();
            }
        }
        chrome.tabs.onUpdated.addListener(listener);
    });
}

// Injected into the Strava page. Must be self-contained: it is serialised and has no
// access to anything else in this file.
async function giveKudosInPage() {
    // The marker the extension checks for, to tell Strava changing the address on this page from a new page.
    window.__autoKudosRunning = true;
    try {
        return await giveKudos();
    } finally {
        window.__autoKudosRunning = false;
    }

    async function giveKudos() {
        const WANTED = 100;
        const CLICK_INTERVAL_MS = 400;
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const findButtons = () => Array.from(document.querySelectorAll('button[data-testid="kudos_button"]'));

        function isKudosGiven(button) {
            const title = (button.getAttribute('title') || '').toLowerCase();
            const svg = button.querySelector('svg');
            return title === 'view all kudos' ||
                svg?.getAttribute('data-testid') === 'filled_kudos' ||
                svg?.getAttribute('fill') === '#fc5200';
        }

        // The feed renders client-side, so wait until the button count stops changing.
        let buttons = [];
        for (let waited = 0, stableFor = 0; waited < 20000 && stableFor < 1500; waited += 500) {
            await sleep(500);
            const found = findButtons();
            stableFor = found.length > 0 && found.length === buttons.length ? stableFor + 500 : 0;
            buttons = found;
        }

        if (buttons.length === 0) {
            return { success: false, message: 'No kudos buttons found. Strava may have changed its page layout.' };
        }

        // Strava no longer shows 100 entries up front (num_entries is capped), and loads more of the feed
        // as you scroll. So give kudos to the activities on the page, then scroll to the bottom (pressing any
        // "load more" style button) for the next batch, and so on, until 100 activities have been checked or
        // the feed stops growing. Kudos go out while the feed loads, and the ones already given stay given
        // if loading stalls. Activities are tracked one by one (not by position), in case Strava takes
        // older ones off the page as you scroll further down.
        const loadMoreButton = () => Array.from(document.querySelectorAll('main button, main a[role="button"]'))
            .find((el) => /^(load|show|see) more/i.test(el.textContent.trim()) && el.offsetParent !== null);
        const checked = new Set();
        const clicked = [];
        const report = () => chrome.runtime.sendMessage({ type: 'progress', given: clicked.length, checked: checked.size, wanted: WANTED });
        report();

        // Ask for the next batch first, then give kudos to this one while it loads.
        const loadMore = () => {
            findButtons().at(-1)?.scrollIntoView({ block: 'end' });
            window.scrollTo(0, document.documentElement.scrollHeight);
            loadMoreButton()?.click();
        };
        const hasNew = () => findButtons().some((button) => !checked.has(button));

        for (let misses = 0; checked.size < WANTED && misses < 3;) {
            const fresh = findButtons().filter((button) => !checked.has(button)).slice(0, WANTED - checked.size);
            if (checked.size + fresh.length < WANTED) loadMore();
            for (const button of fresh) {
                checked.add(button);
                if (isKudosGiven(button)) continue;
                button.click();
                clicked.push(button);
                report();
                await sleep(CLICK_INTERVAL_MS);
            }
            report();
            if (checked.size >= WANTED) break;

            // Wait up to 4 seconds for activities not seen yet (they've usually arrived already).
            if (!hasNew()) loadMore();
            for (let waited = 0; waited < 4000 && !hasNew(); waited += 250) await sleep(250);
            await sleep(300); // let the rest of the new batch render
            misses = hasNew() ? 0 : misses + 1;
        }
        window.scrollTo(0, 0);

        // Give Strava a moment to update the buttons, then count only the kudos that stuck.
        await sleep(1500);
        const confirmed = clicked.filter(isKudosGiven).length;
        return { success: true, attempted: clicked.length, confirmed, checked: checked.size };
    }
}

async function runKudos(tabId) {
    await ready;
    if (isBusy(run)) return;

    run = IDLE_STATE;
    await setRunState({ status: 'loading' });

    try {
        let tab = await chrome.tabs.get(tabId);
        // tab.url is only visible for Strava tabs (our host permission), so undefined means "not Strava".
        // Then open the dashboard in a new tab and work there, leaving the user's page alone.
        const openedTab = !tab.url?.startsWith('https://www.strava.com/');
        if (openedTab) {
            tab = await chrome.tabs.create({ url: 'about:blank', active: true, index: tab.index + 1 });
            tabId = tab.id;
        }

        if (tab.url !== DASHBOARD_URL || tab.status !== 'complete') {
            const loaded = waitForTabComplete(tabId);
            await chrome.tabs.update(tabId, { url: DASHBOARD_URL });
            await loaded;
        }
        // Logged out, Strava sends the dashboard to its login page instead.
        if (!(await chrome.tabs.get(tabId)).url?.startsWith('https://www.strava.com/dashboard')) {
            throw new Error('Log in to Strava in this tab, then try again.');
        }

        // The popup closed when the new tab took focus: open it again there, so the run can be watched.
        if (openedTab) {
            try {
                await chrome.action.openPopup({ windowId: tab.windowId });
            } catch (error) {
                console.warn('Could not reopen the popup:', error.message);
            }
        }

        await setRunState({ status: 'running' });
        const result = await giveKudosInTab(tabId);

        if (!result?.success) throw new Error(result?.message || 'Something went wrong on the page.');

        await recordKudos(result.confirmed);
        await setRunState({ status: 'done', ...result, message: summarise(result) });
    } catch (error) {
        await setRunState({ status: 'error', message: error.message });
    }
}

function summarise({ attempted, confirmed }) {
    if (attempted === 0) return 'Everyone already has your kudos.';
    const plural = (n) => `${n} ${n === 1 ? 'activity' : 'activities'}`;
    const missed = attempted - confirmed;
    if (missed === 0) return `Gave kudos to ${plural(confirmed)}.`;
    const retry = 'Strava may be rate limiting - try again later.';
    return confirmed === 0
        ? `Couldn't give kudos to ${plural(missed)}. ${retry}`
        : `Gave kudos to ${plural(confirmed)}. ${missed} more didn't go through. ${retry}`;
}

// Open the popup by itself when you arrive on Strava, as a nudge to give kudos.
// The shortest time between two automatic openings: 0 opens it every time you arrive (for testing);
// 24 * 60 * 60 * 1000 would make it once a day.
const AUTO_OPEN_EVERY_MS = 0;

// Arriving means a tab finishing loading a Strava page when it wasn't on Strava before, so moving
// between pages within Strava doesn't count. Which tabs are on Strava is kept in session storage,
// since the browser can stop this service worker between events.
// Tab events are handled one at a time, in order: two pages finishing close together would otherwise
// both read the list of Strava tabs before either saved its change.
let tabEvents = Promise.resolve();
const inOrder = (fn) => (tabEvents = tabEvents.then(fn).catch((error) => console.warn(error)));

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    // Leaving is spotted as soon as a page that isn't Strava starts loading; arriving once a Strava page has loaded.
    if (changeInfo.status === 'loading' || changeInfo.status === 'complete') {
        const isStrava = !!tab.url?.startsWith('https://www.strava.com/'); // only visible for Strava tabs (our host permission)
        inOrder(() => onTabChanged(tabId, tab, isStrava, changeInfo.status === 'complete'));
    }
});

async function onTabChanged(tabId, tab, isStrava, loaded) {
    const { stravaTabs = [] } = await chrome.storage.session.get('stravaTabs');
    const wasStrava = stravaTabs.includes(tabId);
    if (!isStrava && wasStrava) await chrome.storage.session.set({ stravaTabs: stravaTabs.filter((id) => id !== tabId) });
    if (!isStrava || !loaded || wasStrava) return;
    await chrome.storage.session.set({ stravaTabs: [...stravaTabs, tabId] });
    if (!tab.active) return;

    await ready;
    if (isBusy(run)) return; // the extension's own run is loading the dashboard
    const { lastAutoOpen = 0 } = await chrome.storage.local.get('lastAutoOpen');
    if (Date.now() - lastAutoOpen < AUTO_OPEN_EVERY_MS) return;
    try {
        await chrome.action.openPopup({ windowId: tab.windowId });
        await chrome.storage.local.set({ lastAutoOpen: Date.now() });
    } catch (error) {
        // Older browsers only let an extension open its popup from a click; then it simply doesn't open.
        console.warn('Could not open the popup by itself:', error.message);
    }
}

chrome.tabs.onRemoved.addListener((tabId) => inOrder(async () => {
    const { stravaTabs = [] } = await chrome.storage.session.get('stravaTabs');
    if (stravaTabs.includes(tabId)) await chrome.storage.session.set({ stravaTabs: stravaTabs.filter((id) => id !== tabId) });
}));

chrome.runtime.onMessage.addListener((message, sender) => {
    if (message.type === 'start') {
        runKudos(message.tabId);
    } else if (message.type === 'progress' && sender.tab) {
        setRunState({ given: message.given, checked: message.checked, wanted: message.wanted });
    }
});
