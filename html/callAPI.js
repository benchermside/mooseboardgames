// Browser-side wrappers for the siteAPI lambda endpoints.
//
// Every function here returns a promise for a {ok, status, body} object, where
// body is the parsed JSON the API sent back. Error statuses are NOT thrown --
// the caller checks ok (or status) and decides what to do about them. On an
// error the lambda puts a human-readable message in body.error.

// The API that goes with the site serving this page (no trailing slash).
// Locally (see local/README.md) that's the local gateway.
const API_BASE_URLS = {
    "localhost": "http://localhost:3000",
    "127.0.0.1": "http://localhost:3000",
    "dev.mooseboardgames.com": "https://dev-api.mooseboardgames.com",
    "mooseboardgames.com": "https://api.mooseboardgames.com",
};
const API_BASE_URL = API_BASE_URLS[location.hostname];
if (API_BASE_URL === undefined) {
    throw new Error(`No API is set up for pages served from ${location.hostname}`);
}


/**
 * Make one call to the API and return {ok, status, body}.
 *
 * path is appended to API_BASE_URL (it should start with "/"). body, if given,
 * is JSON-encoded and sent as the request body. The session cookie is sent
 * along automatically because of credentials: "include".
 *
 * An error status is reported, not thrown: ok is false, status is the HTTP
 * status code, and body.error is the message the lambda returned. Only a
 * network failure, or a body that isn't valid JSON, rejects.
 */
async function callAPI(method, path, body) {
    const options = {
        method: method,
        credentials: "include",  // send the session cookie
    };
    if (body !== undefined) {
        options.headers = {"Content-Type": "application/json"};
        options.body = JSON.stringify(body);
    }

    const response = await fetch(API_BASE_URL + path, options);

    // A body is expected on every route, but don't blow up on an empty one.
    const text = await response.text();
    let parsed = null;
    if (text !== "") {
        try {
            parsed = JSON.parse(text);
        } catch (exc) {
            throw new Error(`API returned a body that isn't JSON: ${text}`);
        }
    }

    return {
        ok: response.ok,
        status: response.status,
        body: parsed,
    };
}


/**
 * Get the list of all open games.
 *
 * On success body is a list of open-game objects, each with open_game_id,
 * game_name, settings, joined_users, owner_user_id, and usernames (user ID ->
 * username for each of joined_users). Note that settings is
 * a JSON-encoded string, not an object.
 */
async function getOpenGames() {
    return await callAPI("GET", "/open-games");
}


/**
 * Start a new open game, with the caller as its owner and only joined user.
 *
 * gameName is the enum naming which game it is; settings is that game's
 * settings JSON (it must include playerCount). On success body is
 * {open_game_id}.
 */
async function createOpenGame(gameName, settings) {
    return await callAPI("POST", "/open-games", {
        game_name: gameName,
        settings: settings,
    });
}


/**
 * Delete an open game. Only the game's owner may do this.
 *
 * On success body is {message}. If the caller doesn't own the game the API
 * answers 401 and body.error explains why.
 */
async function deleteOpenGame(openGameId) {
    return await callAPI("DELETE", `/open-games/${encodeURIComponent(openGameId)}`);
}


/**
 * Join an open game.
 *
 * On success body is {message}, where message is "joined", "alreadyInGame",
 * or "gameFull".
 */
async function joinOpenGame(openGameId) {
    return await callAPI("PUT", `/open-games/${encodeURIComponent(openGameId)}`);
}


/**
 * Leave an open game you had joined.
 *
 * On success body is {message}, where message is "left" or "notInGame". The
 * API answers 400 if the caller is the game's owner, since owners delete
 * their game instead of leaving it.
 */
async function leaveOpenGame(openGameId) {
    return await callAPI("PUT", `/open-games/leave/${encodeURIComponent(openGameId)}`);
}


/**
 * Get what you need to connect to an open game's match, once it can start.
 *
 * On success body is {status}. Once every seat is taken and the game server
 * is up (status "READY" or "IN_PROGRESS"), it also has match_id, path (where
 * the boardgame.io client connects, e.g. "/m/<match_id>"), player_id (your
 * seat) and credentials (your seat's secret). Before that, status is
 * "WAITING_FOR_PLAYERS" or the server's start-up status ("CREATED",
 * "LAUNCHING"), so ask again in a few seconds. Any other status means the
 * match is over.
 */
async function getMatchConnection(openGameId) {
    return await callAPI("GET", `/open-games/${encodeURIComponent(openGameId)}/match`);
}


/**
 * Get the open game you've joined that hasn't ended yet: waiting for players,
 * starting up, or being played.
 *
 * On success body is {open_game}, where open_game is an open-game object (like
 * getOpenGames returns), or null if you aren't in a game.
 */
async function getMyGame() {
    return await callAPI("GET", "/my-game");
}


/**
 * Log in to an existing account.
 *
 * On success body is {user_id} and the API sets the session cookie. A wrong
 * username or password gets a 401, with the same body.error either way.
 */
async function logIn(username, password) {
    return await callAPI("POST", "/account-login", {
        username: username,
        password: password,
    });
}


/**
 * Create a new account and log in to it.
 *
 * username is 2-20 letters, digits, '_' or spaces (not starting or ending
 * with a space); password is 8-64 characters. On success body is {user_id}
 * and the API sets the session cookie. A bad field or a username that is
 * already taken gets a 400, and body.error explains why.
 */
async function signUp(username, email, password) {
    return await callAPI("POST", "/account-signup", {
        username: username,
        email: email,
        password: password,
    });
}


/**
 * Log out, ending the login cookie and the session.
 *
 * On success body is {message}.
 */
async function logOut() {
    return await callAPI("POST", "/account-logout");
}

/**
 * checks if you are correctly logged in.
 * 
 * On success body is {"user_id": user_id}.
 */
async function validateLogin() {
    return await callAPI("GET", "/validate-login");
}
