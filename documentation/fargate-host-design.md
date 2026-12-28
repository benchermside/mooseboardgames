# Fargate Game Host — Design

## Purpose

Run each boardgame.io match in its own short-lived AWS Fargate task, launched by the existing lobby when a match starts collecting players and stopped when the match ends or is abandoned. The overriding constraint is **cost that scales to zero with usage**: no always-on load balancers, NAT gateways, or other fixed-price infrastructure. Every recurring cost must be per-request, per-second, or negligible (a few cents per month).

## Decisions

| # | Decision | Choice |
|---|----------|--------|
| D1 | TLS termination for player WebSockets | CloudFront |
| D2 | How CloudFront finds the task for a match | Lambda@Edge (origin-request trigger) looking up the match in DynamoDB |
| D3 | CloudFront → task connection | Plain HTTP. No secret header. Tasks must not be reachable from the public internet; the security group admits only CloudFront. |
| D4 | Match durability | In memory only. If a container crashes, its match is lost (recorded as `ABORTED`); only final results are persisted. |
| D5 | Hosting unit | One Fargate task per match, launched with `RunTask` (not an ECS Service) |
| D6 | Origin hostname for the task | The public DNS name AWS assigns to the task's network interface |
| D7 | Which CloudFront distribution | A `/m/*` cache behavior on the distribution that already serves the site |
| D8 | Container image packaging | One image containing every game |

Notes on D6–D8:

- **D6.** CloudFront origins must be domain names, not IPs. The AWS-assigned name (`ec2-a-b-c-d.<region>.compute.amazonaws.com`) requires VPC DNS hostnames to be enabled. It avoids per-task record management and Route 53 propagation delays. Spike S2 confirms it's reliably present for Fargate ENIs.
- **D7.** The browser connects to the same origin as the site, so there's no CORS and only one certificate.
- **D8.** The container picks the game from the match record. One image is simpler to build, and the task definition is shared. Revisit if image size starts hurting cold starts.

## Proposed defaults (override in review)

These are choices that seemed to have a clear best answer; each is easy to change.

- **Routing key in the URL is a path prefix.** Players connect to `wss://<site-host>/m/<matchID>/socket.io/...`. The container configures its Socket.IO server path to `/m/<matchID>/socket.io` from its environment, so a stray connection for another match is rejected by the container itself. Fallback if boardgame.io's transport won't accept a custom path: put `matchID` in the Socket.IO query string and forward query strings to the origin.
- **The client uses WebSocket transport only** (`transports: ['websocket']`), skipping Socket.IO's HTTP long-polling. Long-polling would send every poll through CloudFront and invoke Lambda@Edge each time, adding cost and latency.
- **The container listens on port 8000** (not 80, so it can run as non-root). CloudFront allows custom-origin HTTP ports in the 1024–65535 range.
- **Tasks run on ARM64 (Graviton) at 0.25 vCPU / 0.5 GB** to start; resize after load testing. Fargate Spot is not used, because an interruption would kill the match.
- **Timeouts (all configurable):**
  - Waiting room: if not all seats join within 15 minutes, the match is `CANCELLED`.
  - Idle: if no move is made for the game's idle timeout, the match is `ABANDONED`. Each game sets its own in [game-server/src/games.js](../game-server/src/games.js), because some games have long turns; the default is 15 minutes.
  - Maximum lifetime: set per game in [game-server/src/games.js](../game-server/src/games.js) (Ur: 4 hours). The container ends the match `ABANDONED` when it's reached, and records the deadline as `expires_at` for the reaper.
  - Shutdown grace period after game over: 30 seconds.

## Architecture

### Components

- **Lobby backend (existing, Lambda + DynamoDB).** Creates the match record and issues per-seat player credentials. Additions: it launches the task and exposes match status to clients.
- **Match table (DynamoDB).** A separate `matches` table, one record per match. [match-record.md](match-record.md) lists every attribute and status, and who writes and reads each.
- **Game server container (Fargate).** A boardgame.io server hosting exactly one match.
- **Orchestration Lambda.** Just the reaper. (Launching and cancelling are done by the lobby; the container records its own address and `READY`.)
- **CloudFront `/m/*` behavior plus Lambda@Edge router.** Terminates TLS and routes each connection to the right task.

### Match lifecycle (state machine)

![Match lifecycle state machine](images/match-lifecycle.svg)

<!-- Source: images/match-lifecycle.mmd. Regenerate with:
     npx @mermaid-js/mermaid-cli -i images/match-lifecycle.mmd -o images/match-lifecycle.svg -b white -->


The lobby never shows a connect URL to players until the match is `READY`.

### Launch sequence

1. A player creates an open game in the lobby. The lobby writes a `CREATED` record containing the game name, seat count, setup data, and per-seat credentials.
2. In the same request, the lobby calls `RunTask`. It passes only `MATCH_ID` as a container environment override, and tags the task with the match ID. It records the task ARN and sets status to `LAUNCHING`.
3. The container boots and reads the match record from DynamoDB. It seeds the match into boardgame.io's in-memory storage under the lobby-assigned match ID and starts the server.
4. The container finds its own public DNS name (D6). The ECS task metadata endpoint gives only its private IP and MAC address, so it looks those up with `ec2:DescribeNetworkInterfaces` ([origin.js](../game-server/src/origin.js)). Spike S2 showed the name exists before the task reaches `RUNNING`.
5. In one update, the container sets `origin_host`, `listening`, `expires_at` and status `READY`. The lobby shows waiting players the connect URL once the match is `READY`.
   - The lobby's own `LAUNCHING` write only applies while the match is still `CREATED`, so it can't undo a quick `READY`.

### Connection path

```
Browser ──wss──▶ CloudFront (/m/*) ──[Lambda@Edge origin-request]──http:8000──▶ Fargate task
```

**CloudFront behavior for `/m/*`:**
- Cache policy `CachingDisabled`.
- An origin request policy forwarding the WebSocket handshake headers (`Sec-WebSocket-Key`, `-Version`, `-Protocol`, `-Extensions`) plus whatever the routing key needs. This is the AWS managed `AllViewerExceptHostHeader` policy, because the site distributions are on CloudFront's Free flat-rate plan, which doesn't allow custom origin request policies (those need the Business tier). The Free plan does allow WebSockets, Lambda@Edge (invocations billed separately), and up to 5 cache behaviors, with 1 M requests a month.
- A placeholder custom origin, which Lambda@Edge overwrites per request.

**Lambda@Edge router (origin-request):**
- Parses `matchID` from the URI and reads the match record from DynamoDB, using an explicit region since edge functions run in many regions.
- If the match is `READY` or `IN_PROGRESS`, it sets `request.origin.custom` to the task's host, port 8000, protocol `http`.
- Otherwise it returns a generated 404 or 503 response.
- Lambda@Edge has no environment variables, so the table name and region are bundled into the code at build time.
- It caches positive lookups in module scope (the match-to-origin mapping never changes once set) and never caches misses.
- Only the WebSocket handshake goes through the router; frames on an established connection don't invoke it.

**Security group for tasks:**
- Inbound: TCP 8000 only, from the AWS-managed prefix list `com.amazonaws.global.cloudfront.origin-facing`.
- Outbound: open, needed for pulling images from ECR, DynamoDB, and CloudWatch Logs.
- Tasks run in public subnets with `assignPublicIp: ENABLED`. This is required for CloudFront to reach them and avoids a NAT gateway. The inbound rule is what keeps them off the open internet.
- Accepted residual risk (per D3): the prefix list covers all of CloudFront, so another CloudFront distribution could in principle reach a task if it knew its hostname. Player credentials are still required to join a seat.

### Authentication

The lobby generates the per-seat credentials and stores them on the match record. The container loads them at boot and puts them in the boardgame.io match metadata, so boardgame.io's standard credential check applies. Hidden information works unchanged, because `playerView` filtering runs server-side in the container.

### Shutdown

**In-container watchdog.** The container's storage adapter is a thin wrapper around boardgame.io's in-memory store. Every state write updates a last-activity timestamp and checks `ctx.gameover`.

- **Game over:** write the result and status `ENDED`, wait out the grace period, then exit 0.
- **Idle timeout:** write status `ABANDONED`, then exit.
- **Waiting room timeout:** status `CANCELLED`, then exit.

Because the game server is the task's only essential container, its exit stops the task.

**SIGTERM handler.** `StopTask` (used by lobby cancel and the reaper) sends SIGTERM. The handler records a terminal status if none is set yet, then exits.

**Startup failure.** If the container can't start serving (bad record, no public DNS name), it marks the match `ABORTED` and exits.

**Reaper (EventBridge schedule, every 15 minutes).** This catches hung processes, crashes, and anything the other paths miss:
- **Stop tasks that should be gone.** Stops any task tagged with a match ID whose match record is past its `expires_at` (the game's maximum lifetime, written by the container), or is already terminal. A task with no `expires_at` (it never got as far as listening) is stopped after a fixed fallback, such as 1 hour from its start.
- **Crashes (per D4).** For each match that isn't terminal but whose task has stopped, mark it `ABORTED` and clear `origin_host`, so the router stops routing to the old task.

### Client

- The boardgame.io client uses the SocketIO transport with `server` set to the site's own host. Its `socketOpts` set the per-match path and websocket-only transport.
- On disconnect, the client asks the lobby for the match status. If the status is terminal (`ENDED`, `ABANDONED`, `ABORTED`), it shows that outcome instead of retrying.

### Cost profile

| Item | Cost basis |
|------|-----------|
| Fargate vCPU and memory | Per second, 1-minute minimum per task |
| Public IPv4 address | Hourly, only while a task runs |
| CloudFront requests and data transfer | Per request and per GB |
| Lambda@Edge | Per invocation (one per connection) |
| DynamoDB | On-demand, per request |
| ECR | Per GB of image storage |
| CloudWatch Logs | Per GB ingested, with a retention limit set |

There is no ALB, no NAT gateway, and no provisioned capacity, so idle cost is a few cents per month.

## Tasks

### Phase 0 — Spikes (de-risk before building)

- **S1.** End-to-end hello world: a browser WebSocket connects through CloudFront and a Lambda@Edge origin-request rewrite to a Fargate task on HTTP port 8000. Confirm the upgrade works and idle connections survive with Socket.IO pings.
- **S2.** Confirm that Fargate task ENIs in a public subnet expose a public DNS name (D6), and measure how quickly it's available after `RUNNING`.
- **S3.** boardgame.io server internals:
  - Seed a match with an externally chosen match ID and credentials into in-memory storage.
  - Set a custom Socket.IO server path.
  - Wrap the storage adapter for activity tracking.
  - Fall back to the query-string routing key if a custom path isn't possible.
- **S4.** Measure cold start, from `RunTask` to `READY`, with a realistic image. If it's too slow, try a slimmer base image or SOCI lazy loading.

### Phase 1 — Infrastructure (IaC)

- **T1.** VPC public subnets for game tasks, with DNS hostnames enabled. Create the task security group with the CloudFront prefix-list inbound rule.
- **T2.** Set up the container platform:
  - ECR repository.
  - ECS cluster.
  - ARM64 task definition, with the game server as the single essential container and `stopTimeout` set.
  - Execution role.
  - Task role scoped to the match table.
  - Log group with retention.
- **T3.** Extend the match table schema with status, task ARN, origin host, listening flag, timestamps, and result. Enable a stream if it's used for the `READY` transition.
- **T4.** CloudFront `/m/*` behavior on the site's existing distribution (per D7): cache and origin request policies, and a placeholder origin. The origin must be **HTTP only, port 8000**; with HTTPS only, CloudFront rejects the router's rewrite (`502 LambdaValidationError`). Set the origin connection timeout to 2–3 s (see S4 in [RESULTS.md](../spikes/RESULTS.md)).
- **T5.** Lambda@Edge router: build-time configuration, IAM role with read access to the match table, versioned deployment in us-east-1, association with the behavior.
- **T5a.** Run S1 on the dev distribution, which Phase 0 deferred: launch a spike task by hand, then check the WebSocket upgrade, survival through 20 idle minutes, and that the router runs once per connection. If it fails, revisit D1/D2 before Phase 3.

### Phase 2 — Game server container

*Done, and run on dev on 2026-11-23:*
- *The task answered through `dev.mooseboardgames.com` 23 s after `RunTask`.*
- *Both seats connected and the record went to `IN_PROGRESS`.*
- *`StopTask` mid-game recorded `ABORTED`, and the container exited 0 within 10 ms of the signal.*

- **T6.** Entrypoint. Read `MATCH_ID`, load the match record, seed the boardgame.io match with its credentials, start the server on the per-match path, and set `listening`. *Done: [game-server/](../game-server/).*
- **T7.** Activity-tracking storage wrapper and watchdog: game over, idle, and waiting-room timeouts, each writing its terminal status before exit. *Done: [game-server/src/lifecycle.js](../game-server/src/lifecycle.js). The container also sets `IN_PROGRESS` once every seat is connected, which ends the waiting room. Timeouts are set by environment variables (see [main.js](../game-server/src/main.js)).*
- **T8.** SIGTERM handler and the graceful shutdown sequence. *Done: a stop signal records `CANCELLED` while waiting or `ABORTED` mid-game, unless an ending is already recorded, then exits at once (well inside the task's 30 s stop timeout).*
- **T9.** Container image build: one image for all games (per D8), non-root user, small base image. *Done: [game-server/Dockerfile](../game-server/Dockerfile), about 69 MB on `node:22-alpine`.*

### Phase 3 — Orchestration

- **T10.** Launch the task when the lobby creates a match: `RunTask` with overrides and tags, then record the task ARN and set `LAUNCHING`. *Built, without a separate Lambda: the lobby's "create open game" request does it directly, in [lambdas/siteAPI/src/game_launcher.py](../lambdas/siteAPI/src/game_launcher.py). The settings and permission come from [launch.tf](../infra/modules/game_host/launch.tf).*
  - *The match ID is the open game's ID.*
  - *If `RunTask` fails, the match becomes `ABORTED` with the reason in `launch_error`, no open game is created, and the request returns 503.*
  - *Tasks are tagged `match_id` and started by `lobby`. The match ID is also `RunTask`'s idempotency token.*
  - *Locally (`just dev`), launching isn't configured, so the match record is written but no task is started.*
- **T11.** Record the task's origin host and set `READY`. *Built, without a task-state Lambda: the container finds its own public DNS name at startup ([origin.js](../game-server/src/origin.js)) and writes it with `listening` and `READY` in one update.*
  - *If startup fails, the container marks the match `ABORTED` itself. Crashes after that are left to the reaper (T14).*
  - *Running locally, there's no public name, so `origin_host` isn't set; the match still becomes `READY`.*
- **T12.** Lobby tells waiting players the match is `READY`, with the connect URL and each player's own credential. *Built as `GET /open-games/{id}/match` in [open_games.py](../lambdas/siteAPI/src/routes/open_games.py), for the lobby page to poll (`getMatchConnection` in [callAPI.js](../html/callAPI.js); the page doesn't call it yet).*
  - *It hands out the path, seat and credential only once every seat in the open game is taken and the match is `READY` or `IN_PROGRESS`. Otherwise it returns just the status.*
  - *Seats go to players in sorted order of user ID, so nothing extra is stored.*
  - *The open-games routes now use the real login (the session cookie) instead of hard-coded user IDs.*
- **T13.** Lobby cancel path: `StopTask` and set `CANCELLED`. *Built: deleting an open game (`DELETE /open-games/{id}`) cancels its match, in `cancel_match` in [game_launcher.py](../lambdas/siteAPI/src/game_launcher.py).*
  - *`CANCELLED` is written first, and only if the match is `CREATED`, `LAUNCHING` or `READY`. Then `StopTask`. The server's stop handler finds the match already over and keeps that ending.*
  - *A game being played (`IN_PROGRESS`) can't be deleted: the request returns 400 and nothing changes. A match that's already over is left alone, and the open game is still deleted.*
  - *If `StopTask` fails, the request still succeeds: the server ends itself when its waiting room times out.*
- **T14.** Reaper Lambda on an EventBridge schedule: stops overdue tasks, and marks matches whose task has stopped `ABORTED`. *Built: [lambdas/reaper/lambda_function.py](../lambdas/reaper/lambda_function.py), run every 15 minutes by [reaper.tf](../infra/modules/game_host/reaper.tf).*
  - *It stops a task when its match is over (more than 5 minutes ago, so the game-over grace period isn't cut short), past `expires_at`, has no `expires_at` an hour after the task started, or has no match record.*
  - *It marks a match `ABORTED` (with `abort_reason`, and clears `origin_host`) when the match isn't over but its task isn't running, or it's been `CREATED` for an hour with no task.*
  - *It leaves alone any match changed in the last 5 minutes, so it never races a server or the lobby. A task it stops in one run has its match checked only in the next, giving the server time to record its own ending.*

### Phase 4 — Client

- **T15.** Configure the client's SocketIO transport (server, path, websocket-only) from the connect URL the lobby provides. *Built:*
  - *The lobby page polls `GET /open-games/{id}/match` every 3 s while a player waits. Once the match is `READY`, it sends them to `/games/<game>/index.html#match=…&player=…&credentials=…`. The seat and credential are in the fragment, so they never reach a server or its logs.*
  - *The game page ([games/ur/src/app.js](../games/ur/src/app.js)) connects to its own host at `/m/<match>/socket.io`, websocket only. Without a match in the URL it's in local test mode (`npm run play`).*
  - *`just deploy-games` builds each game and uploads it under `/games/<game>/`.*
  - *Adding a game: its boardgame.io `name` must equal its folder under `games/` (it's also the page URL, and S3 paths are case-sensitive). Register it in [game-server/src/games.js](../game-server/src/games.js), in `GAMES` in [html/index.js](../html/index.js), and in `site_games` in the Justfile. Its page connects with `siteMatchFromUrl` and `watchMatch` from [games/shared/siteMatch.js](../games/shared/siteMatch.js). Hosted now: `ur` and `starveTheFox`.*
- **T16.** Disconnect handling and UI for the terminal statuses. *Built, in [games/shared/siteMatch.js](../games/shared/siteMatch.js) (`watchMatch`), shared by every game page; Ur shows it in a banner above the board.*
  - *Before the first connection the banner says "Connecting…", and after a drop it says "Reconnecting…". Socket.IO keeps retrying on its own.*
  - *A match can also end without a final game state (abandoned, cancelled, or the server crashed). So if the page has been disconnected for 3 s, it asks the lobby `GET /open-games/{id}/match` for the status, and asks again every 5 s. If the status is terminal, it stops the client, says how the match ended, links back to the lobby, and greys out the board.*
  - *The lobby's list (`GET /open-games`) shows only open games whose match hasn't started: `CREATED`, `LAUNCHING` or `READY`. Once a match is `IN_PROGRESS` or over, its open game drops off the list.*
  - *When the game server exits after its match is over, it deletes the open game ([open-games.js](../game-server/src/open-games.js), with the table name from `OPEN_GAMES_TABLE`). After that, `GET /open-games/{id}/match` answers with just the match's status if the match is over, so the game page and the waiting lobby still learn how it ended. A server that crashes doesn't delete it; that record stays, hidden from the list.*
  - *Each game shows its own result from `ctx.gameover` (Ur: "You won!" or "You lost."). `watchMatch` also checks `ctx.gameover`, so when a game finishes, the result and the link back to the lobby appear together, right away. The page disconnects then; it doesn't wait for the server to shut down 30 s later.*

### Phase 5 — Operations and verification

- **T17.** Alarms for:
  - Tasks failing to start.
  - Matches stuck in `LAUNCHING`.
  - Running task count above a threshold.
  - Lambda@Edge errors. These are logged in the region of the edge location that served the request, so aggregate them.
- **T18.** AWS Budgets alert on monthly spend.
- **T19.** Load test with many concurrent matches. Check the regional Fargate vCPU quota and `RunTask` rate limits, and request increases if needed.
- **T20.** Failure drills. Kill a task mid-game and verify `ABORTED` handling end to end. Let a match idle out. Abandon a waiting room.
