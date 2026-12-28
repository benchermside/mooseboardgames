// How the lobby shows a Starve the Fox game's settings (see loadAllSettings in
// index.js). The settings are the ones settings.html collects.

// What each hostRole choice in settings.html means.
const HOST_ROLES = {
    fox: "the fox",
    sheep: "the sheep",
    random: "a random side",
};

/**
 * The lines describing these settings to players in the lobby. ownerName is
 * the username of the player who created the game.
 */
export function describeSettings(settings, {ownerName}) {
    const role = HOST_ROLES[settings.hostRole] ?? HOST_ROLES.random;
    return [`${ownerName} plays ${role}`];
}
