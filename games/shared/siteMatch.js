// What every game page needs to play a match hosted on the site (design T15
// and T16): connecting to the match's game server, and noticing when that
// connection is lost or the match is over.

import { SocketIO } from 'boardgame.io/multiplayer';

// The siteAPI that goes with the site serving this page. Keep in step with
// API_BASE_URLS in html/callAPI.js.
const API_BASE_URLS = {
    "localhost": "http://localhost:3000",
    "127.0.0.1": "http://localhost:3000",
    "dev.mooseboardgames.com": "https://dev-api.mooseboardgames.com",
    "mooseboardgames.com": "https://api.mooseboardgames.com",
};

// Match statuses that mean the match is over for good (see match-record.md),
// and what to tell the player about each.
const TERMINAL_MESSAGES = {
    ENDED: "The game is over.",
    ABANDONED: "This game was ended because no one moved for too long, or it ran past its time limit.",
    CANCELLED: "This game was cancelled before it started.",
    ABORTED: "The game server stopped unexpectedly, so this game has ended.",
};

// How long to wait, once not connected, before asking the lobby whether the
// match is over; and how often to ask again while it isn't.
const FIRST_CHECK_MS = 3000;
const RECHECK_MS = 5000;


/**
 * The match this page is for, from the URL's fragment, or null if there isn't
 * one (local testing). The lobby sends each player to e.g.
 *   /games/ur/index.html#match=og_abc&player=0&credentials=xyz
 * The fragment never reaches a server or its logs.
 *
 * Returns {matchID, playerID, credentials, multiplayer}, ready to pass to
 * boardgame.io's Client. The game server is reached through this site's own
 * host, at /m/<match>/socket.io, websocket only.
 */
export function siteMatchFromUrl() {
    const fragment = new URLSearchParams(window.location.hash.slice(1));
    const matchID = fragment.get("match");
    if (!matchID) {
        return null;
    }
    return {
        matchID,
        playerID: fragment.get("player"),
        credentials: fragment.get("credentials"),
        multiplayer: SocketIO({
            server: window.location.origin,
            socketOpts: { path: `/m/${matchID}/socket.io`, transports: ["websocket"] },
        }),
    };
}


/**
 * Ask the lobby for a match's status ("READY", "ENDED", ...), or null if it
 * couldn't be found out (network trouble, not logged in, ...). The match ID
 * is the open game's ID.
 */
async function fetchMatchStatus(matchID) {
    const base = API_BASE_URLS[window.location.hostname];
    if (base === undefined) {
        return null;
    }
    try {
        const response = await fetch(`${base}/open-games/${encodeURIComponent(matchID)}/match`, {
            credentials: "include",  // send the session cookie
        });
        if (!response.ok) {
            return null;
        }
        return (await response.json()).status ?? null;
    } catch (exc) {
        return null;
    }
}


/**
 * Watch a started boardgame.io client's connection to its match (design T16).
 *
 * While it's connected, nothing happens. Once it's been disconnected for a
 * few seconds (or never managed to connect), ask the lobby for the match's
 * status. If the match is over, stop the client, so it no longer tries to
 * reconnect, and report the outcome. Otherwise leave Socket.IO to keep
 * reconnecting, and ask again shortly.
 *
 * onChange is called with one of:
 *   {state: "connected"}
 *   {state: "connecting", reconnecting}   not connected; reconnecting is
 *                            true if it had been connected before
 *   {state: "over", status, message}   the match is over; the client is stopped
 */
export function watchMatch(client, matchID, onChange) {
    let everConnected = false;
    let over = false;
    let timer = null;
    let lastReported = null;

    function report(change) {
        const key = JSON.stringify(change);
        if (key !== lastReported) {
            lastReported = key;
            onChange(change);
        }
    }

    async function check() {
        timer = null;
        if (over || client.transport.isConnected) {
            return;
        }
        const status = await fetchMatchStatus(matchID);
        if (over || client.transport.isConnected) {
            return;  // Reconnected (or stopped) while we were asking.
        }
        const message = TERMINAL_MESSAGES[status];
        if (message !== undefined) {
            over = true;
            client.stop();
            report({ state: "over", status, message });
            return;
        }
        timer = setTimeout(check, RECHECK_MS);
    }

    function connectionChanged() {
        if (over) {
            return;
        }
        if (client.transport.isConnected) {
            everConnected = true;
            clearTimeout(timer);
            timer = null;
            report({ state: "connected" });
            return;
        }
        report({ state: "connecting", reconnecting: everConnected });
        if (timer === null) {
            timer = setTimeout(check, FIRST_CHECK_MS);
        }
    }

    // The client tells its subscribers whenever the connection comes or goes,
    // even before it has any game state.
    client.subscribe(connectionChanged);
}
