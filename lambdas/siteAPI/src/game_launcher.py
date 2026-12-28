"""Create a match and start its game server (design T10).

When a player creates an open game, the lobby writes a match record (see
documentation/match-record.md) and starts a Fargate task to host the match.
The match ID is the open game's ID.

The game server settings come from environment variables, which Terraform
sets on the siteAPI Lambda. When they aren't set (local development, most
tests), the match record is written but no server is started.
"""
import os
import secrets
from datetime import datetime, timezone

import boto3
from boto3.dynamodb.types import TypeSerializer

from db import get_connection, table_name

MATCHES_TABLE_NAME = table_name("matches")

_ecs = None


def get_ecs():
    """Return a boto3 ECS client, creating it on first use."""
    global _ecs
    if _ecs is None:
        _ecs = boto3.client("ecs", region_name=os.environ.get("AWS_REGION", "us-east-1"))
    return _ecs


def get_match(match_id: str) -> dict | None:
    """The match record, in DynamoDB format, or None if there isn't one."""
    response = get_connection().get_item(
        TableName=MATCHES_TABLE_NAME,
        Key={"match_id": {"S": match_id}},
        # The game server may have marked it READY moments ago.
        ConsistentRead=True,
    )
    return response.get("Item")


def get_match_statuses(match_ids: list[str]) -> dict[str, str]:
    """The status of each of these matches, by match ID. Matches that have no
    record are left out."""
    dynamodb = get_connection()
    statuses = {}
    # BatchGetItem takes at most 100 keys per call.
    for start in range(0, len(match_ids), 100):
        request = {
            MATCHES_TABLE_NAME: {
                "Keys": [{"match_id": {"S": m}} for m in match_ids[start:start + 100]],
                "ProjectionExpression": "match_id, #status",
                "ExpressionAttributeNames": {"#status": "status"},
            }
        }
        while request:
            response = dynamodb.batch_get_item(RequestItems=request)
            for item in response["Responses"].get(MATCHES_TABLE_NAME, []):
                statuses[item["match_id"]["S"]] = item["status"]["S"]
            request = response.get("UnprocessedKeys")
    return statuses


def launch_config() -> dict | None:
    """The game server settings, or None if launching isn't configured."""
    if not os.environ.get("GAME_CLUSTER"):
        return None
    return {
        "cluster": os.environ["GAME_CLUSTER"],
        "task_definition": os.environ["GAME_TASK_DEFINITION"],
        "container_name": os.environ["GAME_CONTAINER_NAME"],
        "subnets": os.environ["GAME_SUBNETS"].split(","),
        "security_group": os.environ["GAME_SECURITY_GROUP"],
    }


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def create_match(match_id: str, game_name: str, num_players: int,
                 setup_data: dict | None = None) -> bool:
    """Write the match record and start its game server.

    setup_data is the game's options (e.g. {"hostRole": "fox"}). The game
    server passes it to the game's setup as boardgame.io setupData. Numbers in
    it must be ints or Decimals, not floats, since DynamoDB takes no floats.

    Returns False if the server couldn't be started. The match is then
    ABORTED, with the reason in launch_error.
    """
    dynamodb = get_connection()
    credentials = {str(seat): {"S": secrets.token_urlsafe(16)} for seat in range(num_players)}
    now = _now()
    item = {
        "match_id": {"S": match_id},
        "status": {"S": "CREATED"},
        "game_name": {"S": game_name},
        "num_players": {"N": str(num_players)},
        "credentials": {"M": credentials},
        "created_at": {"S": now},
        "updated_at": {"S": now},
    }
    if setup_data:
        item["setup_data"] = TypeSerializer().serialize(setup_data)
    dynamodb.put_item(TableName=MATCHES_TABLE_NAME, Item=item)

    config = launch_config()
    if config is None:
        print(f"Game launching isn't configured; match {match_id} stays CREATED")
        return True

    try:
        task_arn = _run_task(config, match_id)
    except Exception as exc:
        print(f"Couldn't start the game server for {match_id}: {exc}")
        _set_status(match_id, "ABORTED", {"launch_error": {"S": str(exc)}})
        return False

    try:
        _set_status(match_id, "LAUNCHING", {"task_arn": {"S": task_arn}})
    except get_connection().exceptions.ConditionalCheckFailedException:
        # The server already marked the match READY (it was very quick), or
        # the match is over. Leave the status alone; just keep the task ARN.
        get_connection().update_item(
            TableName=MATCHES_TABLE_NAME,
            Key={"match_id": {"S": match_id}},
            UpdateExpression="SET task_arn = :task_arn, updated_at = :now",
            ExpressionAttributeValues={":task_arn": {"S": task_arn}, ":now": {"S": _now()}},
        )
    return True


def cancel_match(match_id: str) -> bool:
    """Cancel a match that hasn't started (design T13): set CANCELLED, then
    stop its game server.

    Returns False, changing nothing, if the game is already being played.
    Returns True if it was cancelled, or there's nothing to cancel (the match
    is already over, or there's no match record).
    """
    dynamodb = get_connection()
    try:
        response = dynamodb.update_item(
            TableName=MATCHES_TABLE_NAME,
            Key={"match_id": {"S": match_id}},
            UpdateExpression="SET #status = :cancelled, updated_at = :now",
            ConditionExpression="#status IN (:created, :launching, :ready)",
            ExpressionAttributeNames={"#status": "status"},
            ExpressionAttributeValues={
                ":cancelled": {"S": "CANCELLED"},
                ":now": {"S": _now()},
                ":created": {"S": "CREATED"},
                ":launching": {"S": "LAUNCHING"},
                ":ready": {"S": "READY"},
            },
            ReturnValues="ALL_NEW",
        )
    except dynamodb.exceptions.ConditionalCheckFailedException:
        match = get_match(match_id)
        return match is None or match["status"]["S"] != "IN_PROGRESS"

    # CANCELLED is recorded first, so when the server gets the stop signal it
    # finds the match already over and leaves it that way.
    task_arn = response["Attributes"].get("task_arn", {}).get("S")
    config = launch_config()
    if task_arn and config:
        try:
            get_ecs().stop_task(cluster=config["cluster"], task=task_arn, reason="Open game deleted by its owner")
        except Exception as exc:
            # Not worth failing the request: the server ends itself when its
            # waiting room times out, and the reaper catches anything left.
            print(f"Couldn't stop the game server for {match_id}: {exc}")
    return True


def _run_task(config: dict, match_id: str) -> str:
    """Start the game server task for the match and return its ARN."""
    response = get_ecs().run_task(
        cluster=config["cluster"],
        taskDefinition=config["task_definition"],
        launchType="FARGATE",
        count=1,
        # If this is ever retried for the same match, ECS starts only one task.
        clientToken=match_id,
        startedBy="lobby",
        networkConfiguration={
            "awsvpcConfiguration": {
                "subnets": config["subnets"],
                "securityGroups": [config["security_group"]],
                # Needed for CloudFront to reach the task (there's no NAT gateway).
                "assignPublicIp": "ENABLED",
            },
        },
        overrides={
            "containerOverrides": [{
                "name": config["container_name"],
                "environment": [{"name": "MATCH_ID", "value": match_id}],
            }],
        },
        tags=[{"key": "match_id", "value": match_id}],
    )
    tasks = response.get("tasks") or []
    if not tasks:
        reasons = "; ".join(f.get("reason", "") for f in response.get("failures") or [])
        raise RuntimeError(f"RunTask started no task: {reasons or 'no reason given'}")
    return tasks[0]["taskArn"]


def _set_status(match_id: str, status: str, extra: dict) -> None:
    """Move the match on from CREATED to status, and set other attributes (in
    DynamoDB format). Raises ConditionalCheckFailedException if the match is
    no longer CREATED, so this never undoes the game server's READY."""
    values = {":status": {"S": status}, ":now": {"S": _now()}, ":created": {"S": "CREATED"}}
    sets = ["#status = :status", "updated_at = :now"]
    for name, value in extra.items():
        values[f":{name}"] = value
        sets.append(f"{name} = :{name}")
    get_connection().update_item(
        TableName=MATCHES_TABLE_NAME,
        Key={"match_id": {"S": match_id}},
        UpdateExpression="SET " + ", ".join(sets),
        ConditionExpression="#status = :created",
        ExpressionAttributeNames={"#status": "status"},
        ExpressionAttributeValues=values,
    )
