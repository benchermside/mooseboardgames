// Container entrypoint: host the one match named by MATCH_ID, until it's over.
//
// Environment:
//   MATCH_ID                        required; the lobby sets it per task
//   MATCHES_TABLE                   required; set in the task definition
//   OPEN_GAMES_TABLE                the lobby's open games, whose record for
//                                   this match is deleted once it's over. If
//                                   unset, it's left alone.
//   PORT                            default 8000
//   AWS_REGION                      set by Fargate; defaults to us-east-1
//   DYNAMODB_ENDPOINT_URL           only for running against DynamoDB Local
//   WAITING_ROOM_TIMEOUT_SECONDS    default 900: every seat must connect by then
//   IDLE_TIMEOUT_SECONDS            longest gap between moves. Normally unset:
//                                   each game has its own (games.js). Setting
//                                   it overrides that, e.g. for testing.
//   MAX_LIFETIME_SECONDS            the longest the match may run. Likewise
//                                   normally unset: each game has its own.
//   GAME_OVER_GRACE_SECONDS         default 30: how long to stay up after game over
//   ECS_CONTAINER_METADATA_URI_V4   set by Fargate; used to find the task's public
//                                   DNS name. Unset locally, where there's none.
import { EC2Client } from '@aws-sdk/client-ec2';
import { GAMES } from './games.js';
import { hostMatch } from './host.js';
import { DEFAULT_TIMEOUTS } from './lifecycle.js';
import { log } from './log.js';
import { MatchTable } from './match-record.js';
import { OpenGamesTable } from './open-games.js';
import { findOriginHost } from './origin.js';

function requireEnv(name) {
    const value = process.env[name];
    if (!value) {
        console.error(`${name} is not set`);
        process.exit(1);
    }
    return value;
}

/** Milliseconds from an environment variable in seconds, or the default (which may be undefined). */
function secondsEnv(name, defaultMs = undefined) {
    const value = process.env[name];
    if (value === undefined || value === '') {
        return defaultMs;
    }
    const seconds = Number(value);
    if (!(seconds > 0)) {
        console.error(`${name} must be a positive number of seconds, not ${JSON.stringify(value)}`);
        process.exit(1);
    }
    return seconds * 1000;
}

log('STARTING');
const matchID = requireEnv('MATCH_ID');
const region = process.env.AWS_REGION ?? 'us-east-1';
const table = new MatchTable({
    tableName: requireEnv('MATCHES_TABLE'),
    region,
    endpoint: process.env.DYNAMODB_ENDPOINT_URL || undefined,
});
const openGames = process.env.OPEN_GAMES_TABLE
    ? new OpenGamesTable({
        tableName: process.env.OPEN_GAMES_TABLE,
        region,
        endpoint: process.env.DYNAMODB_ENDPOINT_URL || undefined,
    })
    : undefined;

/**
 * The match is over, or this server can't host it: take its open game out of
 * the lobby, then exit. If the delete fails, the record just stays; the lobby
 * already leaves finished games out of its list.
 */
async function finish(code) {
    if (openGames !== undefined) {
        try {
            await openGames.delete(matchID);
            log('REMOVED OPEN GAME');
        } catch (err) {
            log(`COULDN'T REMOVE OPEN GAME ${err.message}`);
        }
    }
    process.exit(code);
}

const timeouts = {
    waitingRoomMs: secondsEnv('WAITING_ROOM_TIMEOUT_SECONDS', DEFAULT_TIMEOUTS.waitingRoomMs),
    gameOverGraceMs: secondsEnv('GAME_OVER_GRACE_SECONDS', DEFAULT_TIMEOUTS.gameOverGraceMs),
};
// Per-game settings, which these override only when set.
const perGameOverrides = { idleMs: 'IDLE_TIMEOUT_SECONDS', maxLifetimeMs: 'MAX_LIFETIME_SECONDS' };
for (const [key, name] of Object.entries(perGameOverrides)) {
    const overrideMs = secondsEnv(name);
    if (overrideMs !== undefined) {
        timeouts[key] = overrideMs;
    }
}

// StopTask sends SIGTERM; Ctrl+C sends SIGINT when running by hand. Until the
// lifecycle exists nobody can have connected, so just exit.
let lifecycle;
const onStopSignal = () => {
    if (lifecycle === undefined) {
        log('STOP SIGNAL while starting; exiting');
        process.exit(0);
    }
    lifecycle.onStopSignal();
};
process.on('SIGTERM', onStopSignal);
process.on('SIGINT', onStopSignal);

let hosted;
try {
    const originHost = await findOriginHost({
        metadataUri: process.env.ECS_CONTAINER_METADATA_URI_V4,
        ec2: new EC2Client({ region }),
    });
    log(`ORIGIN ${originHost ?? '(none: not on Fargate)'}`);
    hosted = await hostMatch({ matchID, table, games: GAMES, port: Number(process.env.PORT ?? 8000), originHost, timeouts, exit: finish });
} catch (err) {
    // Nobody can connect, so the match is over. Exiting stops the task. If
    // this write fails too, the reaper marks the match ABORTED later.
    log(`FAILED ${err.message}`);
    await table.setStatus(matchID, 'ABORTED').catch(writeErr => log(`COULDN'T MARK ABORTED ${writeErr.message}`));
    await finish(1);
}

if (hosted.outcome === 'already-over') {
    log(`NOT HOSTING: match is already ${hosted.status}`);
    await finish(0);
}
lifecycle = hosted.lifecycle;
log(`LISTENING port=${hosted.port} matchID=${matchID}`);
