import {Client} from 'boardgame.io/client';
import {StarveTheFox, allSpaces, forwardConnections, isValidTarget, sideOf} from './game';
import {SocketIO} from 'boardgame.io/multiplayer'
import {siteMatchFromUrl, watchMatch} from '../../shared/siteMatch';
import foxSvg from 'bundle-text:../images/fox.svg';
import sheepSvg from 'bundle-text:../images/sheep.svg';

/**
 * Client object for the StarveTheFox game.
 */
class StarveTheFoxClient {
    constructor(rootElem, { matchID, playerID, credentials, multiplayer }) {
        this.client = Client({
            game: StarveTheFox,
            multiplayer,
            matchID,
            playerID,
            credentials,
        });
        this.client.start();
        this.rootElem = rootElem;
        this.createBoard();
        this.attachListeners();
        this.client.subscribe(state => this.update(state));
        if (matchID) {
            watchMatch(this.client, matchID, change => this.showConnection(change));
        }
    }

    /** Show how the connection to a site-hosted match stands (design T16). */
    showConnection(change) {
        const banner = this.rootElem.querySelector(".connectionBanner");
        banner.replaceChildren();
        banner.hidden = change.state === "connected";
        if (change.state === "connecting") {
            banner.textContent = change.reconnecting
                ? "Lost the connection to the game. Reconnecting…"
                : "Connecting to the game…";
        } else if (change.state === "over") {
            banner.append(change.message + " ");
            const lobbyLink = document.createElement("a");
            lobbyLink.href = "/";
            lobbyLink.textContent = "Back to the lobby";
            banner.append(lobbyLink);
            this.rootElem.querySelector("svg.board").classList.add("match-over");
        }
    }

    /** Called once at the start to make the spaces clickable. */
    attachListeners() {
        const hitTargets = this.rootElem.querySelectorAll(".hitTarget");
        hitTargets.forEach(hitTarget => {
            hitTarget.onclick = () => {
                const state = this.client.getState();
                if (state === null) {
                    return;
                }
                const spaceId = hitTarget.dataset.id;
                if (state.G.currentMoveStart === null) {
                    this.client.moves.liftPiece(spaceId);
                } else {
                    this.client.moves.placePiece(spaceId);
                }
            };
        });
    }

    /** Called once at the start to set up the board. */
    createBoard() {
        const lines = Array.from(forwardConnections, connection => {
            const x1 = connection[0];
            const y1 = connection[1];
            const x2 = connection[2];
            const y2 = connection[3];
            return `<line class="edge" x1="${x1}.5" y1="${y1}.5" x2="${x2}.5" y2="${y2}.5"/>`;
        });

        const spaces = Array.from(allSpaces, spaceId => {
            let x = spaceId[0];
            let y = spaceId[1];
            return `<circle class="space" data-id="${spaceId}" cx="${x}.5" cy="${y}.5" r="0.2"/>`
        });

        const fence = ``;

        const hitTargets = Array.from(allSpaces, spaceId => {
            let x = spaceId[0];
            let y = spaceId[1];
            return `<circle class="hitTarget" data-id="${spaceId}" cx="${x}.5" cy="${y}.5" r="0.4"/>`
        });

        const defs = `<defs><symbol id="fox">${foxSvg}</symbol><symbol id="sheep">${sheepSvg}</symbol></defs>`;

        this.rootElem.innerHTML =
            `<p class="connectionBanner" hidden></p>` +
            `<p class="side"></p>` +  // filled in by update, once the game state arrives
            `<svg class="board" viewBox="0 0 7 7">` +
            `${defs}` +
            `${lines.join("")}` +
            `${spaces.join("")}` +
            `<rect class="fence" x="2.05" y="0.05" width="2.9" height="2.9"/>` +
            `${hitTargets.join("")}` +
            `<g id="pieces"></g>` +
            `</svg>` +
            `<p id="gameover"></p>`
    }

    /** Called after every state change to update the rendering of the board. */
    update(state) {
        if (state === null) {
            return;
        }
        // Which side each seat plays is in the game state (chosen from the
        // game's settings), so say which side this player is.
        const side = sideOf(state.G, this.client.playerID);
        this.rootElem.querySelector(".side").textContent = side === undefined ? "" : `You are the ${side}.`;

        const piecesSvg = [];
        const spaces = this.rootElem.querySelectorAll(".space");
        spaces.forEach(space => {
            const spaceId = space.dataset.id;
            const contentCode = state.G.board[spaceId];
            // if it's my turn, mark the pieces that can move.
            const moveable = state.isActive && state.G.moveablePieces.includes(spaceId);
            const moveClass = moveable ? "moveable" : "";
            if (contentCode === "F") {
                piecesSvg.push(
                    `<use href="#fox" class="${moveClass}" x="${spaceId[0]}.1" y="${spaceId[1]}.1" width="0.8" height="0.8"/>`);
            }
            if (contentCode === "S") {
                piecesSvg.push(
                    `<use href="#sheep" class="${moveClass}" x="${spaceId[0]}.1" y="${spaceId[1]}.1" width="0.8" height="0.8"/>`);
            }
            space.classList.toggle("moveStart", state.G.currentMoveStart === spaceId);
            space.classList.toggle("target", isValidTarget(state.G, state.ctx.currentPlayer, spaceId));
        });
        this.rootElem.querySelector("#pieces").innerHTML = piecesSvg.join("");
        if (state.ctx.gameover !== undefined) {
            const gameoverElem = this.rootElem.querySelector("#gameover");
            gameoverElem.innerText = `Game Over - ${this.winnerText(state.G, state.ctx.gameover.winner)}`;
        }
    }

    /** What to say about who won: winner is a playerID, or null (draw). */
    winnerText(G, winner) {
        if (winner === null || winner === undefined) {
            return "Draw";
        }
        const sideText = sideOf(G, winner) === "fox" ? "Foxes win" : "Sheep win";
        const me = this.client.playerID;
        if (sideOf(G, me) === undefined) {
            return sideText;  // watching, not playing
        }
        return `${sideText}. ${winner === me ? "You win!" : "You lose."}`;
    }
}


/**
 * How to connect, from the page's URL.
 *
 * On the site, the lobby sends each player here with the match in the URL's
 * fragment (see siteMatchFromUrl in games/shared/siteMatch.js).
 *
 * Without that, it's local testing with `npm run play`, against the
 * stand-alone server on port 8001:
 *   http://localhost:1235/?player=0
 *   http://localhost:1235/?player=1
 * Which of them is the fox is picked at random; the page says which.
 */
function connectionSettings() {
    const siteMatch = siteMatchFromUrl();
    if (siteMatch) {
        return siteMatch;
    }
    const params = new URLSearchParams(window.location.search);
    return {
        playerID: params.get("player"),   // "0", "1", or null
        multiplayer: SocketIO({server: 'localhost:8001'}),
    };
}

const appElement = document.getElementById('app');
const app = new StarveTheFoxClient(appElement, connectionSettings());
