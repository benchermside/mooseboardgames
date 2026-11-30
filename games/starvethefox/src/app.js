import {Client} from 'boardgame.io/client';
import {StarveTheFox, allSpaces, forwardConnections, isValidTarget} from './game';
import {SocketIO} from 'boardgame.io/multiplayer'
import foxSvg from 'bundle-text:../images/fox.svg';
import sheepSvg from 'bundle-text:../images/sheep.svg';

// http://localhost:1235/?player=0   <-- the "fox".
// http://localhost:1235/?player=1   <-- the "sheep".
const params = new URLSearchParams(window.location.search);
const playerID = params.get("player");   // "0", "1", or null

/**
 * Client object for the StarveTheFox game.
 */
class StarveTheFoxClient {
    constructor(rootElem, { playerID } = {}) {
        this.client = Client({
            game: StarveTheFox,
            multiplayer: SocketIO({server: 'localhost:8001'}),
            playerID
        });
        this.client.start();
        this.rootElem = rootElem;
        this.createBoard();
        this.attachListeners();
        this.client.subscribe(state => this.update(state));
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
            const winner = state.ctx.gameover.winner;
            const winnerText = winner === "0" ? "Foxes win" : (winner === "1" ? "Sheep win" : "Draw");
            const gameoverElem = this.rootElem.querySelector("#gameover");
            gameoverElem.innerText = `Game Over - ${winnerText}`;
        }
    }
}


const appElement = document.getElementById('app');
const app = new StarveTheFoxClient(appElement, { playerID: playerID });
