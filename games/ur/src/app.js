import { Client } from 'boardgame.io/client';
import { Ure } from './game';
import { SocketIO } from 'boardgame.io/multiplayer'
import { siteMatchFromUrl, watchMatch } from '../../shared/siteMatch';

class UreClient {
    constructor(rootElement, { matchID, playerID, credentials, multiplayer }) {
        this.client = Client({
            game: Ure,
            multiplayer,
            matchID,
            playerID,
            credentials,
        });
        this.client.start();
        this.rootElement = rootElement;
        this.createBoard();
        this.attachListeners();
        this.client.subscribe(state => this.update(state));
        if (matchID) {
            watchMatch(this.client, matchID, change => this.showConnection(change));
        }
    }
    /** Show how the connection to a site-hosted match stands (design T16). */
    showConnection(change) {
        const banner = this.rootElement.querySelector(".connectionBanner");
        const playArea = this.rootElement.querySelector(".playArea");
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
            playArea.classList.add("match-over");
        }
    }
    createBoard() {
        const rows = [[], [], []];
        // Hidden pieces for each player; show one by removing its "hidden" class.
        const player0Piece = `<div class="piece player-0 hidden"></div>`;
        const player1Piece = `<div class="piece player-1 hidden"></div>`;
        // Cells 14 and 15 aren't board spaces; they show piles of finished and remaining pieces.
        const pile = `<div class="pile"></div>`;
        for (let i=12; i != 4; i = (i + 1)%16){
            if (i === 14){
                rows[0].push(`<td class="cell pileCell clickable" data-id="${i.toString() + "t"}">${pile}</td>`);
                rows[2].push(`<td class="cell pileCell clickable" data-id="${i.toString() + "b"}">${pile}</td>`);
            }
            else if (i === 15){
                rows[0].push(`<td class="cell pileCell" data-id="${i.toString() + "t"}">${pile}</td>`);
                rows[2].push(`<td class="cell pileCell" data-id="${i.toString() + "b"}">${pile}</td>`);
            }
            else {
                rows[0].push(`<td class="cell clickable" data-id="${i.toString() + "t"}">${player1Piece}</td>`);
                rows[2].push(`<td class="cell clickable" data-id="${i.toString() + "b"}">${player0Piece}</td>`);
            }
        }

        for (let i=11; i > 3; i = i - 1){
            rows[1].push(`<td class="cell clickable" data-id="${i.toString()}">${player1Piece}${player0Piece}</td>`);
        }
        for (let i = 0; i < 3; i++) {
            rows[i] = `<tr>${rows[i].join('')}</tr>`;
        }

        this.rootElement.innerHTML = `
        <p class="connectionBanner" hidden></p>
        <div class="playArea">
            <div>
                <div class="coinArea" data-player="1">
                    <div class="coin red" data-id="coinP1N0"></div>
                    <div class="coin red" data-id="coinP1N1"></div>
                    <div class="coin red" data-id="coinP1N2"></div>
                    <div class="coin red" data-id="coinP1N3"></div>
                    <button class="rollButton" data-id="1roll">roll</button>
                </div>
            </div>
            <table>${rows.join('')}</table>
            <div>
                <div class="coinArea" data-player="0">
                    <div class="coin red" data-id="coinP0N0"></div>
                    <div class="coin red" data-id="coinP0N1"></div>
                    <div class="coin red" data-id="coinP0N2"></div>
                    <div class="coin red" data-id="coinP0N3"></div>
                    <button class="rollButton" data-id="0roll">roll</button>
                </div>
            </div>
            <p class="winner"></p>
        </div>
        `;
    }
    attachListeners() {
        // This event handler will read the cell id from a cell’s
        // `data-id` attribute and make the `clickCell` move.
        const handleCellClick = event => {
            const cellId = event.currentTarget.dataset.id;
            const id = parseInt(cellId);
            // "t" for the top row, "b" for the bottom row, "m" for the middle row.
            const lastChar = cellId.charAt(cellId.length - 1);
            const row = (lastChar === "t" || lastChar === "b") ? lastChar : "m";
            this.client.moves.clickCell(id, row);
        };
        // Attach the event listener to each of the board cells.
        const cells = this.rootElement.querySelectorAll('.clickable');
        cells.forEach(cell => {
            cell.onclick = handleCellClick;
        });
        // Each roll button's data-id starts with the player it rolls for ("0roll" or "1roll").
        this.rootElement.querySelectorAll(".rollButton").forEach(button => {
            button.onclick = event => {
                const rollingPlayer = event.currentTarget.dataset.id.charAt(0);
                this.client.moves.roll(rollingPlayer);
            };
        });
    }
    update(state) {
        if (state === null) {
            return;
        }
        const cells = this.rootElement.querySelectorAll('.cell');
        cells.forEach(cell => {
            const cellId = cell.dataset.id;
            const row = cellId.charAt(cellId.length - 1);
            if (cell.classList.contains("pileCell")){
                // 14 is where pieces finish; 15 stands in for the start (-1).
                const player = row === "t" ? "1" : "0";
                const count = parseInt(cellId) === 14 ? state.G[player].finishedPieces : state.G[player].remainingPieces;
                cell.firstElementChild.className = `pile pile-${player}-${count}`;
            }
            else {
                let cellIdInt;
                if (row === "t"){
                    cellIdInt = parseInt(cellId.substring(0, cellId.length - 1));
                    if (state.G.board[cellIdInt]["1"]){
                        cell.firstElementChild.classList.remove("hidden");
                    }
                    else{
                        cell.firstElementChild.classList.add("hidden");
                    }
                }
                else if (row === "b"){
                    cellIdInt = parseInt(cellId.substring(0, cellId.length - 1));
                    if (state.G.board[cellIdInt]["0"]){
                        cell.firstElementChild.classList.remove("hidden");
                    }
                    else{
                        cell.firstElementChild.classList.add("hidden");
                    }
                }
                else {
                    cellIdInt = parseInt(cellId);
                    if (state.G.board[cellIdInt]["1"]){
                        cell.firstElementChild.classList.remove("hidden");
                    }
                    else{
                        cell.firstElementChild.classList.add("hidden");
                    }
                    if (state.G.board[cellIdInt]["0"]){
                        cell.lastElementChild.classList.remove("hidden");
                    }
                    else{
                        cell.lastElementChild.classList.add("hidden");
                    }
                }
                if ([3,7,13].includes(cellIdInt)) {
                    cell.classList.add("flower");
                }
            }
        });
        const coinAreas = this.rootElement.querySelectorAll('.coinArea');
        coinAreas.forEach(coinArea => {
            const activePlayersCoins = coinArea.dataset.player === state.ctx.currentPlayer;
            const thisPlayerActive = this.client.playerID === state.ctx.currentPlayer;
            const isRolling = state.G.step === "rolling"

            const rollNeeded = activePlayersCoins && thisPlayerActive && isRolling;
            coinArea.classList.toggle("roll-needed", rollNeeded);
            const coinsDisabled = !activePlayersCoins;
            coinArea.classList.toggle("coins-disabled", coinsDisabled);
        });
        const coins = this.rootElement.querySelectorAll('.coin');
        coins.forEach(coin => {
            const coinID = coin.dataset.id;
            const coinPlayer = coinID.charAt(5);
            const coinNumber = parseInt(coinID.charAt(7));
            const coinResult = state.G[coinPlayer].dice[coinNumber];
            if (coinResult === 1){
                coin.style.backgroundColor = "#83f70e";
                coin.innerHTML = "1";
            }
            else if(coinResult === 0){
                coin.style.backgroundColor = "#db1118";
                coin.innerHTML = "0";
            }
            else if(coinResult === null){
                coin.style.backgroundColor = "#db1118";
                coin.innerHTML = "0";
            }
        });
        this.rootElement.querySelector(".winner").textContent = this.winnerText(state.ctx.gameover);
    }
    /** What to say about the game's outcome, or "" while it's still going. */
    winnerText(gameover) {
        if (gameover === undefined) {
            return "";
        }
        const me = this.client.playerID;
        if (me === null || me === undefined) {
            return `Player ${gameover.winner} won.`;
        }
        return gameover.winner === me ? "You won!" : "You lost.";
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
 *   http://localhost:1234/?player=0
 *   http://localhost:1234/?player=1
 */
function connectionSettings() {
    const siteMatch = siteMatchFromUrl();
    if (siteMatch) {
        return siteMatch;
    }
    const params = new URLSearchParams(window.location.search);
    return {
        playerID: params.get("player"),   // "0", "1", or null
        multiplayer: SocketIO({ server: "localhost:8001" }),
    };
}

const appElement = document.getElementById('app');
const app = new UreClient(appElement, connectionSettings());
