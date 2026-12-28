import json
from decimal import Decimal

from db import get_connection, extract_from_type_dict, extract_from_type_list, DDB_dict_to_json, json_to_DDB_dict, table_name
from http_utils import authenticate_request, parse_json_body, BadRequest, Unauthorized
from util import create_id
from game_launcher import cancel_match, create_match, get_match, get_match_statuses
from routes.account_lambda import USERS_TABLE_NAME

OPEN_GAMES_TABLE_NAME = table_name("open_games")

# Match statuses where the game hasn't started yet, so the open game still
# belongs in the lobby's list. Once its match is IN_PROGRESS, or over, it's
# left out. The open game record itself is kept: the players' game pages still
# use it to look up their seats and the match's status.
_NOT_STARTED = {"CREATED", "LAUNCHING", "READY"}

def _ok(body: dict|list) -> dict:
    return {"statusCode": 200, "headers": {"Content-Type": "application/json"}, "body": json.dumps(body)}


def _setup_data(settings: str) -> dict:
    """The game's own options, from an open game's settings (a JSON string):
    everything but playerCount, which the match record already has as
    num_players. Decimals rather than floats, since DynamoDB takes no floats.
    """
    setup_data = json.loads(settings, parse_float=Decimal)
    setup_data.pop("playerCount", None)
    return setup_data


def _player_count(settings: str) -> int:
    """The number of seats, from an open game's settings (a JSON string)."""
    try:
        player_count = json.loads(settings)["playerCount"]
    except (TypeError, ValueError, KeyError) as exc:
        raise BadRequest("settings must be JSON with a playerCount.") from exc
    if not isinstance(player_count, int) or player_count < 1:
        raise BadRequest("playerCount must be a positive whole number.")
    return player_count


def _get_usernames(user_ids: list[str]) -> dict[str, str]:
    """The username of each of these users, by user ID. Users that have no
    record are left out."""
    dynamodb = get_connection()
    usernames = {}
    # BatchGetItem takes at most 100 keys per call.
    for start in range(0, len(user_ids), 100):
        request = {
            USERS_TABLE_NAME: {
                "Keys": [{"user_id": {"S": u}} for u in user_ids[start:start + 100]],
                "ProjectionExpression": "user_id, username",
            }
        }
        while request:
            response = dynamodb.batch_get_item(RequestItems=request)
            for item in response["Responses"].get(USERS_TABLE_NAME, []):
                usernames[item["user_id"]["S"]] = item["username"]["S"]
            request = response.get("UnprocessedKeys")
    return usernames


def _add_usernames(open_games: list[dict]) -> None:
    """Give each open game a usernames field: user ID -> username for each of
    its joined_users, so the lobby can show names rather than IDs."""
    user_ids = sorted({u for g in open_games for u in g["joined_users"]})
    usernames = _get_usernames(user_ids)
    for g in open_games:
        g["usernames"] = {u: usernames[u] for u in g["joined_users"] if u in usernames}


def get_open_games(event: dict, path_params: dict) -> dict:
    dynamodb = get_connection()
    # FIXME will need pagination (limitin the number of records that are read)
    response = dynamodb.scan(
        TableName=OPEN_GAMES_TABLE_NAME,
    )
    open_games = [DDB_dict_to_json(x) for x in response["Items"]]
    # The match ID is the open game's ID.
    statuses = get_match_statuses([g["open_game_id"] for g in open_games])
    body = [g for g in open_games if statuses.get(g["open_game_id"]) in _NOT_STARTED]
    _add_usernames(body)
    return _ok(body)


# Match statuses where a player who joined the game still belongs in it, so
# the lobby should take them back there.
_STILL_PLAYING = _NOT_STARTED | {"IN_PROGRESS"}


def get_my_game(event: dict, path_params: dict) -> dict:
    """The open game this user has joined that hasn't ended yet (waiting for
    players, starting up, or being played), or null if there isn't one."""
    user_id = authenticate_request(event)
    # FIXME will need pagination, like get_open_games, or an index on players.
    response = get_connection().scan(
        TableName=OPEN_GAMES_TABLE_NAME,
        FilterExpression="contains(joined_users, :uid)",
        ExpressionAttributeValues={":uid": {"S": user_id}},
    )
    my_games = [DDB_dict_to_json(x) for x in response["Items"]]
    # The match ID is the open game's ID.
    statuses = get_match_statuses([g["open_game_id"] for g in my_games])
    current = [g for g in my_games if statuses.get(g["open_game_id"]) in _STILL_PLAYING]
    # A player should only be in one game at a time; if not, pick any one.
    my_game = current[0] if current else None
    if my_game is not None:
        _add_usernames([my_game])
    return _ok({"open_game": my_game})


def create_open_game(event: dict, path_params: dict) -> dict:
    dynamodb = get_connection()
    user_id = authenticate_request(event)
    bodyJSON = parse_json_body(event)
    """Need this for a new open_game
        open_game_id  (type string) (PK)
        game_name  (type enum)
        settings  (type settings)
        joined_users (type list user_id, in the order they joined)
        owner_user_id (type string)
    """
    open_game = {
        "open_game_id" : create_id("og"),
        "game_name" : bodyJSON["game_name"],
        "settings" : bodyJSON["settings"],
        "joined_users" : [user_id],
        "owner_user_id" : user_id,
    }

    # Start the game server now, so it's ready by the time the seats fill.
    # The match ID is the open game's ID.
    player_count = _player_count(open_game["settings"])
    setup_data = _setup_data(open_game["settings"])
    if not create_match(open_game["open_game_id"], open_game["game_name"], player_count, setup_data):
        return {
            "statusCode": 503,
            "headers": {"Content-Type": "application/json"},
            "body": json.dumps({"error": "Couldn't start a game server; try again."}),
        }

    #add to database
    item = json_to_DDB_dict({k: v for k, v in open_game.items() if k != "joined_users"})
    # joined_users is a list, not a set, so it keeps the order players joined
    # in: the order the lobby shows them and the order of their seats.
    # (json_to_DDB_dict would make a list of strings a set.)
    item["joined_users"] = {"L": [{"S": u} for u in open_game["joined_users"]]}
    response = dynamodb.put_item(
        TableName=OPEN_GAMES_TABLE_NAME,
        Item=item,
    )
    return _ok({"open_game_id": open_game["open_game_id"]})


def delete_open_game(event: dict, path_params: dict) -> dict:
    dynamodb = get_connection()
    user_id = authenticate_request(event)
    target_game = path_params["open_game_id"]
    response = dynamodb.get_item(
        TableName=OPEN_GAMES_TABLE_NAME,
        Key={"open_game_id": {"S": target_game}},
        ProjectionExpression="owner_user_id",
    )
    item = response.get("Item")
    if item is None:
        raise BadRequest(f"There is no open game with id {target_game}.")
    if DDB_dict_to_json(item)["owner_user_id"] != user_id:
        raise Unauthorized("You are not the owner of that game.")

    # The match ID is the open game's ID. Cancelling also stops its server.
    if not cancel_match(target_game):
        raise BadRequest("That game has already started.")

    dynamodb.delete_item(
        TableName=OPEN_GAMES_TABLE_NAME,
        Key={"open_game_id": {"S": target_game}},
    )
    return _ok({"message": f"deleted game {target_game}"})


def join_open_game(event: dict, path_params: dict) -> dict:
    dynamodb = get_connection()
    user_id = authenticate_request(event)
    target_game = path_params["open_game_id"]
    response = dynamodb.get_item(
        TableName=OPEN_GAMES_TABLE_NAME,
        Key={"open_game_id": {"S": target_game}},
        ProjectionExpression="joined_users, settings",
    )
    item = response.get("Item")
    if item is None:
        raise BadRequest(f"There is no open game with id {target_game}.")
    open_game = DDB_dict_to_json(item)

    current_players = open_game["joined_users"]
    if user_id in current_players:
        return _ok({"message": "alreadyInGame"})

    player_count = _player_count(open_game["settings"])
    if len(current_players) >= player_count:
        return _ok({"message": "gameFull"})

    # Add the player to the end of the list. The condition re-checks, as part
    # of the write, that they aren't in it and there's still a seat, so two
    # players joining at once can't overfill the game or add someone twice.
    try:
        dynamodb.update_item(
            TableName=OPEN_GAMES_TABLE_NAME,
            Key={"open_game_id": {"S": target_game}},
            UpdateExpression="SET joined_users = list_append(joined_users, :new_player)",
            ConditionExpression=("attribute_exists(open_game_id)"
                                 " AND NOT contains(joined_users, :uid)"
                                 " AND size(joined_users) < :seats"),
            ExpressionAttributeValues={
                ":new_player": {"L": [{"S": user_id}]},
                ":uid": {"S": user_id},
                ":seats": {"N": str(player_count)},
            },
        )
    except dynamodb.exceptions.ConditionalCheckFailedException:
        # The game changed since we read it: deleted, filled, or the same
        # player joined from another tab. Look again to say which.
        response = dynamodb.get_item(
            TableName=OPEN_GAMES_TABLE_NAME,
            Key={"open_game_id": {"S": target_game}},
            ProjectionExpression="joined_users",
        )
        item = response.get("Item")
        if item is None:
            raise BadRequest(f"There is no open game with id {target_game}.")
        if user_id in DDB_dict_to_json(item)["joined_users"]:
            return _ok({"message": "alreadyInGame"})
        return _ok({"message": "gameFull"})
    return _ok({"message": "joined"})


# How many times leave_open_game tries again if the list of players changes
# between reading it and removing the player.
_LEAVE_ATTEMPTS = 3


def leave_open_game(event: dict, path_params: dict) -> dict:
    dynamodb = get_connection()
    user_id = authenticate_request(event)
    target_game = path_params["open_game_id"]
    for _ in range(_LEAVE_ATTEMPTS):
        response = dynamodb.get_item(
            TableName=OPEN_GAMES_TABLE_NAME,
            Key={"open_game_id": {"S": target_game}},
            ProjectionExpression="owner_user_id, joined_users",
        )
        item = response.get("Item")
        if item is None:
            raise BadRequest(f"There is no open game with id {target_game}.")
        open_game = DDB_dict_to_json(item)
        if open_game["owner_user_id"] == user_id:
            raise BadRequest("The owner cannot leave their own game, only delete it.")
        if user_id not in open_game["joined_users"]:
            return _ok({"message": "notInGame"})

        # A list item can only be removed by its position. The condition checks
        # the player is still at that position, in case someone else joined or
        # left since we read the list; if not, read it again and retry.
        position = open_game["joined_users"].index(user_id)
        try:
            dynamodb.update_item(
                TableName=OPEN_GAMES_TABLE_NAME,
                Key={"open_game_id": {"S": target_game}},
                UpdateExpression=f"REMOVE joined_users[{position}]",
                ConditionExpression=f"joined_users[{position}] = :uid",
                ExpressionAttributeValues={":uid": {"S": user_id}},
            )
        except dynamodb.exceptions.ConditionalCheckFailedException:
            continue
        return _ok({"message": "left"})
    raise RuntimeError(f"Couldn't remove {user_id} from {target_game}: its players kept changing")




# Match statuses where the game server is up and players can connect.
_CONNECTABLE = {"READY", "IN_PROGRESS"}
# Match statuses where the match is over for good.
_OVER = {"ENDED", "ABANDONED", "CANCELLED", "ABORTED"}


def get_match_connection(event: dict, path_params: dict) -> dict:
    """What a player needs to connect to their open game's match (design T12).

    Only once every seat is taken and the game server is READY (or the game is
    in progress) does this hand out the connect path and the player's own seat
    credential. Before that, it returns just a status, and the lobby asks again.
    """
    user_id = authenticate_request(event)
    open_game_id = path_params["open_game_id"]
    response = get_connection().get_item(
        TableName=OPEN_GAMES_TABLE_NAME,
        Key={"open_game_id": {"S": open_game_id}},
        ProjectionExpression="joined_users, settings",
    )
    item = response.get("Item")
    if item is None:
        # The game server deletes the open game once the match is over. Say
        # how it ended: that's no secret, so anyone may ask.
        match = get_match(open_game_id)
        if match is not None and match["status"]["S"] in _OVER:
            return _ok({"status": match["status"]["S"]})
        raise BadRequest(f"There is no open game with id {open_game_id}.")
    open_game = DDB_dict_to_json(item)

    joined_users = open_game["joined_users"]
    if user_id not in joined_users:
        raise BadRequest("You haven't joined that game.")
    if len(joined_users) < _player_count(open_game["settings"]):
        return _ok({"status": "WAITING_FOR_PLAYERS"})

    # The match ID is the open game's ID.
    match = get_match(open_game_id)
    if match is None:
        raise BadRequest(f"Open game {open_game_id} has no match.")
    status = match["status"]["S"]
    if status not in _CONNECTABLE:
        return _ok({"status": status})

    # Seats go to the players in the order they joined, so the owner (who
    # joins by creating the game) is always seat 0. Seats are only handed out
    # once every seat is taken, so the order can't change after that.
    seat = str(joined_users.index(user_id))
    credentials = match["credentials"]["M"].get(seat)
    if credentials is None:
        raise RuntimeError(f"Match {open_game_id} has no seat {seat}: more players joined than it has seats")
    return _ok({
        "status": status,
        "match_id": open_game_id,
        "path": f"/m/{open_game_id}",
        "player_id": seat,
        "credentials": credentials["S"],
    })
