// Page logic for index.html: shows the list of open games, and switches to
// the starting-game lobby when the user joins one (and back when they leave).
//
// Relies on callAPI.js having been loaded first.

// ====== State Variables ======

// All of the information about the current state of the lobby.
let lobbyState = {
    // The current logged-in user.
    currentUser: null,
    // The open-game JSON for the game whose lobby is showing, or null while the
    // list of open games is showing.
    selectedOpenGame: null,
    // The id of the top-level screen showing (see showTopElement), or null
    // before the first one is shown.
    screen: null,
    // True while a refresh of the lobby (see refreshLobby) is waiting for the API.
    refreshing: false,
}

// The games a player can create. name must match the game's own name, which
// the game server (game-server/src/games.js) and the /games/<name>/ page use.
// Each game also needs, in html/<name>/:
//   settings.html: the settings inputs shown when creating one (it may be empty).
//   settings.js: a module exporting describeSettings(settings, {ownerName}),
//     which returns the lines (strings) that tell players in the lobby what
//     an open game's settings are (it may return none).
const GAMES = [
    {name: "ur", displayName: "Ur", playerCount: 2},
    {name: "starveTheFox", displayName: "Starve the Fox", playerCount: 2},
];

// Each game's settings HTML, by game name. loadAllSettings fills it in once,
// when the page starts, so showing a game's settings never has to wait.
const settingsHtml = {};

// Each game's describeSettings function (from html/<name>/settings.js), by game
// name. loadAllSettings fills it in alongside settingsHtml.
const settingsDescribers = {};

// How often the lobby screens (the list of open games, or a game's lobby) refresh.
const LOBBY_REFRESH_INTERVAL_MS = 5000;

// What to tell players waiting in a game's lobby, by match status.
const MATCH_STATUS_MESSAGES = {
    WAITING_FOR_PLAYERS: "Waiting for players to join...",
    CREATED: "Starting the game server...",
    LAUNCHING: "Starting the game server...",
};

// ====== Helper Functions ======

/**
 * The name to show the user for an open game.
 */
function gameDisplayName(openGame) {
    const game = GAMES.find(game => game.name === openGame.game_name);
    return game?.displayName ?? openGame.game_name;
}


/**
 * The usernames of the players who have joined an open game. Falls back to a
 * player's user ID if the API didn't send their name.
 */
function playerNames(openGame) {
    return openGame.joined_users.map(userId => openGame.usernames?.[userId] ?? userId);
}


/**
 * What to show in each of an open game's seats: the joined players' usernames,
 * then "not joined" for each seat still open. openGame needs parsed_settings.
 */
function playerSlots(openGame) {
    const slots = playerNames(openGame);
    while (slots.length < openGame.parsed_settings.playerCount) {
        slots.push("not joined");
    }
    return slots;
}


/**
 * The lines describing an open game's settings, from its game's settings.js.
 * openGame needs parsed_settings. If the game's describer is missing or
 * fails, there are none, rather than breaking the lobby.
 */
function settingsDescription(openGame) {
    const describe = settingsDescribers[openGame.game_name];
    if (describe === undefined) {
        return [];
    }
    const ownerName = openGame.usernames?.[openGame.owner_user_id] ?? openGame.owner_user_id;
    try {
        return describe(openGame.parsed_settings, {ownerName});
    } catch (exc) {
        console.error(`Could not describe the settings for ${openGame.game_name}:`, exc);
        return [];
    }
}


/**
 * Show an open game's settings in settingsElem (a .game-settings element),
 * one line each.
 */
function showSettingsDescription(settingsElem, openGame) {
    settingsElem.replaceChildren(...settingsDescription(openGame).map(line => {
        const lineElem = document.createElement("div");
        lineElem.textContent = line;
        return lineElem;
    }));
}


/**
 * Return a copy of an open game from the API with a parsed_settings field
 * added. The API sends settings as a JSON-encoded string; parsed_settings is
 * that string decoded.
 */
function withParsedSettings(openGame) {
    return {...openGame, parsed_settings: JSON.parse(openGame.settings)};
}

// ====== Action Functions ======

/**
 * Join an open game through the API. If that works, switch to its lobby;
 * otherwise stay on the list and say why.
 */
async function joinGame(openGame) {
    const errorMessageElem = document.getElementById("join-game-error-message");
    const response = await joinOpenGame(openGame.open_game_id);
    if (!response.ok) {
        errorMessageElem.textContent = `Could not join game: ${response.body?.error ?? response.status}`;
        return;
    }
    if (response.body.message === "gameFull") {
        errorMessageElem.textContent = "That game is full.";
        return;
    }
    // "joined" or "alreadyInGame"

    // openGame was fetched before we joined, so re-fetch to get a copy whose
    // joined_users includes us.
    await goToLobby(openGame.open_game_id, errorMessageElem);
}


/**
 * Create an open game of the game picked on the list screen, with this user
 * as its owner and first player, then go to its lobby. Creating one starts a
 * game server, so the button is disabled until the API answers.
 */
async function createGame() {
    const errorMessageElem = document.getElementById("create-game-error-message");
    const buttonElem = document.getElementById("create-game-button");
    const gameName = document.getElementById("create-game-name").value;
    const game = GAMES.find(game => game.name === gameName);
    buttonElem.disabled = true;
    try {
        // playerCount goes last, so a game's settings can't replace it.
        const settings = JSON.stringify({...readSettings(), playerCount: game.playerCount});
        const response = await createOpenGame(game.name, settings);
        if (!response.ok) {
            errorMessageElem.textContent = `Could not create game: ${response.body?.error ?? response.status}`;
            return;
        }
        await goToLobby(response.body.open_game_id, errorMessageElem);
    } finally {
        buttonElem.disabled = false;
    }
}


/**
 * Fetch the open game with this ID and show its lobby. If that fails, stay
 * on the list and put the reason in errorMessageElem.
 * FIXME: It would be better to fetch just this open game, or to have the
 * create and join calls return it.
 */
async function goToLobby(openGameId, errorMessageElem) {
    const gamesResponse = await getOpenGames();
    if (!gamesResponse.ok) {
        errorMessageElem.textContent = `Could not load the game: ${gamesResponse.body?.error ?? gamesResponse.status}`;
        return;
    }
    const openGame = gamesResponse.body.find(game => game.open_game_id === openGameId);
    if (openGame === undefined) {
        errorMessageElem.textContent = "That game no longer exists.";
        return;
    }
    errorMessageElem.textContent = "";
    showStartingGameLobby(withParsedSettings(openGame));
}


/**
 * Leave the game whose lobby is showing through the API. If that works, go
 * back to a refreshed list of open games; otherwise stay in the lobby and say
 * why.
 */
async function leaveGame() {
    const errorMessageElem = document.getElementById("leave-game-error-message");
    const openGame = lobbyState.selectedOpenGame;
    const response = await leaveOpenGame(openGame.open_game_id);
    if (!response.ok) {
        errorMessageElem.textContent = `Could not leave game: ${response.body?.error ?? response.status}`;
        return;
    }
    // "left" or "notInGame"
    errorMessageElem.textContent = "";
    lobbyState.selectedOpenGame = null;
    showViewGamesLobby();
}


/**
 * Delete the game whose lobby is showing (only its owner can), which also
 * stops its game server. If that works, go back to a refreshed list of open
 * games; otherwise stay in the lobby and say why.
 */
async function deleteGame() {
    const errorMessageElem = document.getElementById("leave-game-error-message");
    const openGame = lobbyState.selectedOpenGame;
    const response = await deleteOpenGame(openGame.open_game_id);
    if (!response.ok) {
        errorMessageElem.textContent = `Could not delete game: ${response.body?.error ?? response.status}`;
        return;
    }
    errorMessageElem.textContent = "";
    lobbyState.selectedOpenGame = null;
    showViewGamesLobby();
}


/**
 * Log in through the API with the username and password from the login
 * screen. If that works (the API sets the login cookie), go to the list of
 * open games; otherwise stay on the login screen and say why.
 */
async function logInUser() {
    const errorMessageElem = document.getElementById("login-error-message");
    const usernameElem = document.getElementById("login-username");
    const passwordElem = document.getElementById("login-password");
    const response = await logIn(usernameElem.value, passwordElem.value);
    if (!response.ok) {
        errorMessageElem.textContent = `Could not log in: ${response.body?.error ?? response.status}`;
        return;
    }
    errorMessageElem.textContent = "";
    passwordElem.value = ""; // a security measure
    lobbyState.currentUser = response.body.user_id;
    showHomeScreen();
}


/**
 * Create an account through the API with the username, email, and password
 * from the login screen. If that works (the API logs the new user in and sets
 * the login cookie), go to the list of open games; otherwise stay on the
 * login screen and say why.
 */
async function signUpUser() {
    const errorMessageElem = document.getElementById("create-account-error-message");
    const usernameElem = document.getElementById("create-account-username");
    const emailElem = document.getElementById("create-account-email");
    const passwordElem = document.getElementById("create-account-password");
    const response = await signUp(usernameElem.value, emailElem.value, passwordElem.value);
    if (!response.ok) {
        errorMessageElem.textContent = `Could not create account: ${response.body?.error ?? response.status}`;
        return;
    }
    errorMessageElem.textContent = "";
    passwordElem.value = ""; // a security measure
    lobbyState.currentUser = response.body.user_id;
    showViewGamesLobby();
}

/**
 * Log the user out through the API (which deletes the login cookie), then go
 * to the login screen. That happens even if the API call fails, since there's
 * nowhere else sensible to go.
 */
async function logOutUser() {
    try {
        await logOut();
    } catch (exc) {
        // A network failure shouldn't stop the user from reaching the login screen.
        console.error("Log out failed:", exc);
    }
    lobbyState.currentUser = null;
    showLoginScreen();
}

// ====== Functions for Rendering Content ======

/** Show a particular top-level screen, hiding all the others. */
function showTopElement(elementName) {
    // Only the starting-game lobby keeps an open game selected.
    if (elementName !== "starting-game-lobby") {
        lobbyState.selectedOpenGame = null;
    }
    document.getElementById("login-screen").hidden = true;
    document.getElementById("view-games-lobby").hidden = true;
    document.getElementById("starting-game-lobby").hidden = true;
    document.getElementById(elementName).hidden = false;
    lobbyState.screen = elementName;
}

/**
 * Go to a not-logged-in state and display the login/signup screen.
 */
function showLoginScreen() {
    lobbyState.currentUser = null;
    showTopElement("login-screen");
}

/**
 * Build the element for one player, from the player-view-template in
 * index.html: a slot in a game's lobby, or a name in the list of open games.
 * player is the text to show in it.
 */
function makePlayerViewElement(player) {
    const templateElem = document.getElementById("player-view-template");
    const elementElem = templateElem.content.firstElementChild.cloneNode(true);
    elementElem.textContent = player;
    return elementElem;
}


/**
 * Show where a logged-in user belongs: the lobby of the game they've joined if
 * it hasn't ended (checkMatch then takes them on to the game page once it's
 * running), and otherwise the list of open games.
 */
async function showHomeScreen() {
    const response = await getMyGame();
    if (response.ok && response.body.open_game !== null) {
        showStartingGameLobby(withParsedSettings(response.body.open_game));
    } else {
        // Can't tell (an error) or not in a game: the list is the safe place.
        showViewGamesLobby();
    }
}


/**
 * Show the "view games lobby" where the user views the available games and chooses one to
 * join. Fetches the current list of open games from the API and show one entry for each.
 * While it's showing, refreshLobby keeps the list up to date.
 */
async function showViewGamesLobby() {
    const response = await getOpenGames();
    if (!response.ok) {
        // Show the screen anyway, with the problem in place of the list; the
        // next refresh replaces it with the list if the API answers then.
        document.getElementById("open-games").textContent =
            `Could not load open games: ${response.body?.error ?? response.status}`;
    } else {
        showOpenGames(response.body);
    }

    // Swap the display
    showTopElement("view-games-lobby");
}


/** Replace the list of open games on screen with these open games from the API. */
function showOpenGames(openGamesFromApi) {
    const openGames = openGamesFromApi.map(withParsedSettings);
    document.getElementById("open-games").replaceChildren(...openGames.map(makeOpenGameElement));
}


/**
 * Refresh whichever lobby screen is showing: the list of open games, or the
 * players in the selected game's lobby and whether its match is starting.
 * startUpPage runs this every LOBBY_REFRESH_INTERVAL_MS, the whole time
 * the page is open; it does nothing in a hidden browser tab, on other screens,
 * or if the last refresh is still waiting for the API. If a refresh fails,
 * what's on screen stays and the next refresh tries again.
 */
async function refreshLobby() {
    if (document.hidden || lobbyState.refreshing) {
        return;
    }
    lobbyState.refreshing = true;
    try {
        if (lobbyState.screen === "view-games-lobby") {
            await refreshOpenGames();
        } else if (lobbyState.screen === "starting-game-lobby") {
            await refreshStartingGameLobby();
        }
    } catch (exc) {
        console.error("Could not refresh the lobby:", exc);  // a network failure
    } finally {
        lobbyState.refreshing = false;
    }
}


/** Fetch the list of open games again and show it, if it's still showing. */
async function refreshOpenGames() {
    const response = await getOpenGames();
    if (lobbyState.screen === "view-games-lobby" && response.ok) {
        showOpenGames(response.body);
    }
}


/**
 * Fetch the selected game again, show who has joined it now, and check
 * whether its match can start (checkMatch goes to the game page once it can).
 * If the user is no longer in that game (its owner deleted it, or its match
 * ended), go back to the list of open games.
 */
async function refreshStartingGameLobby() {
    const openGame = lobbyState.selectedOpenGame;
    const response = await getMyGame();
    if (lobbyState.selectedOpenGame !== openGame || !response.ok) {
        return;  // The player left this lobby while we were asking, or an error.
    }
    const myGame = response.body.open_game;
    if (myGame === null || myGame.open_game_id !== openGame.open_game_id) {
        showViewGamesLobby();
        return;
    }
    lobbyState.selectedOpenGame = withParsedSettings(myGame);
    showLobbyPlayers(lobbyState.selectedOpenGame);
    await checkMatch();
}


/**
 * Build the element for one open game, from the open-game-template in
 * index.html.
 */
function makeOpenGameElement(openGame) {
    const templateElem = document.getElementById("open-game-template");
    const elementElem = templateElem.content.firstElementChild.cloneNode(true);
    const joinedCount = openGame.joined_users.length;
    const playerCount = openGame.parsed_settings.playerCount;
    elementElem.querySelector(".game-name").textContent = gameDisplayName(openGame);
    elementElem.querySelector(".player-count").textContent = `${joinedCount} of ${playerCount} Players`;
    showSettingsDescription(elementElem.querySelector(".game-settings"), openGame);
    elementElem.querySelector(".player-views").replaceChildren(
        ...playerSlots(openGame).map(makePlayerViewElement));
    elementElem.querySelector("button").addEventListener("click", () => joinGame(openGame));
    return elementElem;
}


/**
 * Hide the list of open games and show the lobby for the given open game.
 */
function showStartingGameLobby(openGame) {
    lobbyState.selectedOpenGame = openGame;
    const startingGameLobbyElem = document.getElementById("starting-game-lobby");
    startingGameLobbyElem.querySelector(".game-name").textContent = gameDisplayName(openGame);
    showSettingsDescription(startingGameLobbyElem.querySelector(".game-settings"), openGame);

    showLobbyPlayers(openGame);

    // The owner can't leave their own game, only delete it.
    const isOwner = openGame.owner_user_id === lobbyState.currentUser;
    document.getElementById("leave-open-game-button").hidden = isOwner;
    document.getElementById("delete-open-game-button").hidden = !isOwner;
    document.getElementById("leave-game-error-message").textContent = "";

    // Swap the display
    showTopElement("starting-game-lobby");

    // Check right away; after this, refreshLobby checks again regularly.
    document.getElementById("match-status").textContent = "";
    checkMatch();
}


/** Show the seats in the starting-game lobby for this open game. */
function showLobbyPlayers(openGame) {
    document.getElementById("player-views").replaceChildren(
        ...playerSlots(openGame).map(makePlayerViewElement));
}


/**
 * Ask the API whether the selected game's match can start (design T12). Once
 * it can, go to the game page with this player's seat and credential.
 * Otherwise show how things stand; refreshLobby asks again shortly.
 */
async function checkMatch() {
    const openGame = lobbyState.selectedOpenGame;
    const statusElem = document.getElementById("match-status");
    const response = await getMatchConnection(openGame.open_game_id);
    if (lobbyState.selectedOpenGame !== openGame) {
        return;  // The player left this lobby while we were asking.
    }
    if (!response.ok) {
        statusElem.textContent = `Could not check the game: ${response.body?.error ?? response.status}`;
    } else {
        const connection = response.body;
        if (connection.status === "READY" || connection.status === "IN_PROGRESS") {
            window.location.href = gamePageUrl(openGame.game_name, connection);
            return;
        }
        const message = MATCH_STATUS_MESSAGES[connection.status];
        if (message === undefined) {
            // CANCELLED, ABORTED, and so on: the match is over.
            statusElem.textContent = `This game can't start (${connection.status}).`;
            return;
        }
        statusElem.textContent = message;
    }
}

async function checkLogin() {
    return await validateLogin();
}

/**
 * The game page for a match, e.g. /games/ur/index.html#match=...&player=...
 * The seat and credential go after "#", so they never reach a server or its
 * logs.
 */
function gamePageUrl(gameName, connection) {
    const fragment = new URLSearchParams({
        match: connection.match_id,
        player: connection.player_id,
        credentials: connection.credentials,
    });
    return `/games/${encodeURIComponent(gameName)}/index.html#${fragment}`;
}

/**
 * Download every game's settings HTML (html/<name>/settings.html) into
 * settingsHtml, and its settings describer (html/<name>/settings.js) into
 * settingsDescribers. The downloads run at the same time. A game whose
 * settings HTML can't be loaded gets no settings, and one whose describer
 * can't be loaded shows none in the lobby, rather than stopping the page from
 * starting.
 */
async function loadAllSettings() {
    await Promise.all(GAMES.flatMap(game => [
        (async () => {
            try {
                // The path is relative to the page (index.html).
                const response = await fetch(`${game.name}/settings.html`);
                if (!response.ok) {
                    throw new Error(`status ${response.status}`);
                }
                settingsHtml[game.name] = await response.text();
            } catch (exc) {
                console.error(`Could not load the settings for ${game.name}:`, exc);
                settingsHtml[game.name] = "";
            }
        })(),
        (async () => {
            try {
                // import() paths are relative to this script, which sits next to index.html.
                const module = await import(`./${game.name}/settings.js`);
                settingsDescribers[game.name] = module.describeSettings;
            } catch (exc) {
                console.error(`Could not load the settings describer for ${game.name}:`, exc);
            }
        })(),
    ]));
}


/**
 * Show the settings for the game the user picked to create (from
 * settingsHtml, so loadAllSettings must have finished).
 */
function fillSettingsContainer(gameName) {
    document.getElementById("settings-container").innerHTML = settingsHtml[gameName] ?? "";
}


/**
 * Read the settings the user chose for the game they're creating: every
 * input in the settings container that has a name, as {name: value}. A
 * checkbox gives true or false; any other input gives its value as a string.
 */
function readSettings() {
    const settings = {};
    for (const input of document.querySelectorAll("#settings-container [name]")) {
        settings[input.name] = input.type === "checkbox" ? input.checked : input.value;
    }
    return settings;
}

async function startUpPage(){
    document.getElementById("login-button").addEventListener("click", logInUser);
    document.getElementById("create-account-button").addEventListener("click", signUpUser);
    document.getElementById("log-out-button").addEventListener("click", logOutUser);
    document.getElementById("leave-open-game-button").addEventListener("click", leaveGame);
    document.getElementById("delete-open-game-button").addEventListener("click", deleteGame);
    document.getElementById("create-game-button").addEventListener("click", createGame);
    document.getElementById("create-game-name").replaceChildren(
    ...GAMES.map(game => new Option(game.displayName, game.name)));
    // Runs for as long as the page is open; refreshLobby itself decides
    // whether there's anything to do.
    setInterval(refreshLobby, LOBBY_REFRESH_INTERVAL_MS);
    // Load the settings and check the login at the same time.
    const [, loginCheck] = await Promise.all([loadAllSettings(), checkLogin()]);
    document.getElementById("create-game-name").addEventListener(
        "change", event => fillSettingsContainer(event.target.value));
    // Show the settings for whichever game starts out selected.
    fillSettingsContainer(document.getElementById("create-game-name").value);
    if (loginCheck.ok){
        lobbyState.currentUser = loginCheck.body.user_id;
        showHomeScreen();
    } else {
        showLoginScreen();
    }
}

// ====== Initial Setup Actions ======

startUpPage()
