"""The reaper (design T14): a Lambda that runs every 15 minutes and cleans up
whatever the game servers and the lobby didn't.

1. Stops game-server tasks that should be gone:
   - the match is over (but not just now: a server stays up briefly after
     game over so players see the end),
   - the match is past its maximum lifetime (expires_at),
   - the server never started serving (no expires_at) within an hour,
   - or there's no match record for the task at all.
2. Marks matches ABORTED whose game server is gone without recording an
   ending (it crashed), and clears origin_host so the router stops sending
   players there. Also matches the lobby never launched (stuck CREATED).

Settings come from environment variables, set in
infra/modules/game_host/reaper.tf: CLUSTER and MATCHES_TABLE.
"""
import os
from datetime import datetime, timedelta, timezone

import boto3

TERMINAL_STATUSES = {"ENDED", "ABANDONED", "CANCELLED", "ABORTED"}
ACTIVE_STATUSES = ["CREATED", "LAUNCHING", "READY", "IN_PROGRESS"]

# A server that hasn't marked its match READY within this long is stuck.
NEVER_STARTED_AFTER = timedelta(hours=1)
# How long after a match ends before the reaper stops its server. The server
# normally exits on its own 30 s after game over.
ENDED_GRACE = timedelta(minutes=5)
# Leave alone matches that changed this recently, so the reaper never races a
# server or lobby that's in the middle of starting or stopping.
SETTLE_TIME = timedelta(minutes=5)

_ecs = None
_dynamodb = None


def _clients():
    global _ecs, _dynamodb
    if _ecs is None:
        _ecs = boto3.client("ecs")
        _dynamodb = boto3.client("dynamodb")
    return _ecs, _dynamodb


def lambda_handler(event, context):
    now = datetime.now(timezone.utc)
    tasks = running_tasks()
    stopped = stop_overdue_tasks(tasks, now)
    aborted = abort_crashed_matches(set(tasks), now)
    print(f"Checked {len(tasks)} running tasks; stopped {stopped}; aborted {aborted}")
    return {"stopped": stopped, "aborted": aborted}


def running_tasks() -> dict:
    """The cluster's tasks that are (or are about to be) running:
    task ARN -> {"match_id": the task's match_id tag or None, "created_at": datetime}."""
    ecs, _ = _clients()
    cluster = os.environ["CLUSTER"]
    arns = []
    for page in ecs.get_paginator("list_tasks").paginate(cluster=cluster, desiredStatus="RUNNING"):
        arns.extend(page["taskArns"])

    tasks = {}
    for start in range(0, len(arns), 100):  # DescribeTasks takes up to 100.
        response = ecs.describe_tasks(cluster=cluster, tasks=arns[start:start + 100], include=["TAGS"])
        for task in response["tasks"]:
            tags = {tag["key"]: tag["value"] for tag in task.get("tags", [])}
            tasks[task["taskArn"]] = {"match_id": tags.get("match_id"), "created_at": task["createdAt"]}
    return tasks


def stop_overdue_tasks(tasks: dict, now: datetime) -> list:
    """Stop each task that should be gone. Returns [(task ARN, reason)]."""
    ecs, _ = _clients()
    stopped = []
    for task_arn, task in tasks.items():
        match = _get_match(task["match_id"]) if task["match_id"] else None
        reason = why_stop(match, task["created_at"], now)
        if reason:
            ecs.stop_task(cluster=os.environ["CLUSTER"], task=task_arn, reason=f"Reaper: {reason}")
            stopped.append((task_arn, reason))
    return stopped


def why_stop(match: dict | None, task_created_at: datetime, now: datetime) -> str | None:
    """Why the task hosting this match should be stopped, or None to leave it."""
    if match is None:
        return "no match record"
    status = match["status"]["S"]
    if status in TERMINAL_STATUSES:
        if now - _time(match, "updated_at") > ENDED_GRACE:
            return f"match is {status}"
        return None
    if "expires_at" in match:
        if now > _time(match, "expires_at"):
            return "past the game's maximum lifetime"
        return None
    if now - task_created_at > NEVER_STARTED_AFTER:
        return "never started serving"
    return None


def abort_crashed_matches(running_task_arns: set, now: datetime) -> list:
    """Mark ABORTED each active match whose server is gone. Returns [(match ID, reason)]."""
    aborted = []
    for match in _active_matches():
        reason = why_abort(match, running_task_arns, now)
        if reason and _abort(match, reason):
            aborted.append((match["match_id"]["S"], reason))
    return aborted


def why_abort(match: dict, running_task_arns: set, now: datetime) -> str | None:
    """Why this active match should be marked ABORTED, or None to leave it."""
    if now - _time(match, "updated_at") < SETTLE_TIME:
        return None
    task_arn = match.get("task_arn", {}).get("S")
    if task_arn is None:
        # The lobby wrote the record but never got the task started.
        if now - _time(match, "created_at") > NEVER_STARTED_AFTER:
            return "game server was never launched"
        return None
    if task_arn not in running_task_arns:
        return "game server stopped without recording an ending"
    return None


def _abort(match: dict, reason: str) -> bool:
    """Set ABORTED, unless the status changed since we read it. Returns whether it was set."""
    _, dynamodb = _clients()
    try:
        dynamodb.update_item(
            TableName=os.environ["MATCHES_TABLE"],
            Key={"match_id": match["match_id"]},
            UpdateExpression="SET #status = :aborted, abort_reason = :reason, updated_at = :now REMOVE origin_host",
            ConditionExpression="#status = :seen",
            ExpressionAttributeNames={"#status": "status"},
            ExpressionAttributeValues={
                ":aborted": {"S": "ABORTED"},
                ":reason": {"S": reason},
                ":now": {"S": datetime.now(timezone.utc).isoformat()},
                ":seen": match["status"],
            },
        )
        return True
    except dynamodb.exceptions.ConditionalCheckFailedException:
        return False


def _get_match(match_id: str) -> dict | None:
    _, dynamodb = _clients()
    response = dynamodb.get_item(
        TableName=os.environ["MATCHES_TABLE"],
        Key={"match_id": {"S": match_id}},
        ConsistentRead=True,
    )
    return response.get("Item")


def _active_matches():
    """Every match that isn't over. A scan, which is fine at this site's size."""
    _, dynamodb = _clients()
    values = {f":s{i}": {"S": status} for i, status in enumerate(ACTIVE_STATUSES)}
    paginator = dynamodb.get_paginator("scan")
    for page in paginator.paginate(
        TableName=os.environ["MATCHES_TABLE"],
        FilterExpression=f"#status IN ({', '.join(values)})",
        ExpressionAttributeNames={"#status": "status"},
        ExpressionAttributeValues=values,
        ConsistentRead=True,
    ):
        yield from page["Items"]


def _time(match: dict, attribute: str) -> datetime:
    """A timestamp attribute as a datetime. Records written before there was a
    timestamp count as long ago."""
    value = match.get(attribute, {}).get("S")
    if value is None:
        return datetime.min.replace(tzinfo=timezone.utc)
    return datetime.fromisoformat(value)
