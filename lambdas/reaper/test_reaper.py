"""Tests for the reaper. Run with `just test` (it uses the siteAPI's Python
environment, which has boto3, moto and pytest)."""
import os
import sys
from datetime import datetime, timedelta, timezone

import boto3
import pytest
from moto import mock_aws

sys.path.insert(0, os.path.dirname(__file__))

os.environ.update({
    "AWS_ACCESS_KEY_ID": "testing",
    "AWS_SECRET_ACCESS_KEY": "testing",
    "AWS_SESSION_TOKEN": "testing",
    "AWS_DEFAULT_REGION": "us-east-1",
    "CLUSTER": "games",
    "MATCHES_TABLE": "matches",
})
os.environ.pop("AWS_PROFILE", None)

import lambda_function as reaper

NOW = datetime.now(timezone.utc)


def ago(**kwargs) -> str:
    return (NOW - timedelta(**kwargs)).isoformat()


def from_now(**kwargs) -> str:
    return (NOW + timedelta(**kwargs)).isoformat()


class FakeECS:
    """Stands in for the boto3 ECS client: a set of running tasks."""

    def __init__(self):
        self.tasks = {}  # ARN -> {"match_id", "created_at"}
        self.stopped = []

    def add(self, arn, match_id=None, started=timedelta(minutes=10)):
        self.tasks[arn] = {"match_id": match_id, "created_at": NOW - started}

    def get_paginator(self, name):
        assert name == "list_tasks"
        fake = self

        class Paginator:
            def paginate(self, cluster, desiredStatus):
                assert (cluster, desiredStatus) == ("games", "RUNNING")
                yield {"taskArns": list(fake.tasks)}

        return Paginator()

    def describe_tasks(self, cluster, tasks, include):
        assert include == ["TAGS"]
        return {"tasks": [{
            "taskArn": arn,
            "createdAt": self.tasks[arn]["created_at"],
            "tags": [{"key": "match_id", "value": self.tasks[arn]["match_id"]}] if self.tasks[arn]["match_id"] else [],
        } for arn in tasks]}

    def stop_task(self, cluster, task, reason):
        self.stopped.append(task)


@pytest.fixture(autouse=True)
def aws(monkeypatch):
    with mock_aws():
        dynamodb = boto3.client("dynamodb")
        dynamodb.create_table(
            TableName="matches",
            KeySchema=[{"AttributeName": "match_id", "KeyType": "HASH"}],
            AttributeDefinitions=[{"AttributeName": "match_id", "AttributeType": "S"}],
            BillingMode="PAY_PER_REQUEST",
        )
        ecs = FakeECS()
        monkeypatch.setattr(reaper, "_ecs", ecs)
        monkeypatch.setattr(reaper, "_dynamodb", dynamodb)
        yield ecs, dynamodb


@pytest.fixture
def ecs(aws):
    return aws[0]


@pytest.fixture
def dynamodb(aws):
    return aws[1]


def put_match(dynamodb, match_id, status, **attributes):
    item = {"match_id": {"S": match_id}, "status": {"S": status}, "updated_at": {"S": ago(hours=1)}, "created_at": {"S": ago(hours=1)}}
    item.update({name: {"S": value} for name, value in attributes.items()})
    dynamodb.put_item(TableName="matches", Item=item)


def get_match(dynamodb, match_id):
    return dynamodb.get_item(TableName="matches", Key={"match_id": {"S": match_id}})["Item"]


# --- Stopping tasks ---

def test_a_healthy_match_is_left_alone(ecs, dynamodb):
    ecs.add("t1", "m1")
    put_match(dynamodb, "m1", "IN_PROGRESS", task_arn="t1", expires_at=from_now(hours=2))
    assert reaper.lambda_handler({}, None) == {"stopped": [], "aborted": []}
    assert ecs.stopped == []


def test_stops_a_task_past_its_maximum_lifetime(ecs, dynamodb):
    ecs.add("t1", "m1")
    put_match(dynamodb, "m1", "IN_PROGRESS", task_arn="t1", expires_at=ago(minutes=1))
    reaper.lambda_handler({}, None)
    assert ecs.stopped == ["t1"]


@pytest.mark.parametrize("status", ["ENDED", "ABANDONED", "CANCELLED", "ABORTED"])
def test_stops_a_task_whose_match_ended_a_while_ago(ecs, dynamodb, status):
    ecs.add("t1", "m1")
    put_match(dynamodb, "m1", status, task_arn="t1", expires_at=from_now(hours=2), updated_at=ago(minutes=6))
    reaper.lambda_handler({}, None)
    assert ecs.stopped == ["t1"]


def test_leaves_a_task_whose_match_just_ended(ecs, dynamodb):
    ecs.add("t1", "m1")
    put_match(dynamodb, "m1", "ENDED", task_arn="t1", expires_at=from_now(hours=2), updated_at=ago(seconds=20))
    reaper.lambda_handler({}, None)
    assert ecs.stopped == []


def test_stops_a_task_that_never_started_serving(ecs, dynamodb):
    ecs.add("t1", "m1", started=timedelta(hours=2))
    ecs.add("t2", "m2", started=timedelta(minutes=2))
    put_match(dynamodb, "m1", "LAUNCHING", task_arn="t1")
    put_match(dynamodb, "m2", "LAUNCHING", task_arn="t2")
    reaper.lambda_handler({}, None)
    assert ecs.stopped == ["t1"]


def test_stops_a_task_with_no_match(ecs, dynamodb):
    ecs.add("t1", "m_gone")
    ecs.add("t2")  # no match_id tag
    reaper.lambda_handler({}, None)
    assert sorted(ecs.stopped) == ["t1", "t2"]


# --- Marking crashed matches ABORTED ---

@pytest.mark.parametrize("status", ["LAUNCHING", "READY", "IN_PROGRESS"])
def test_a_match_whose_task_is_gone_is_aborted(ecs, dynamodb, status):
    put_match(dynamodb, "m1", status, task_arn="t_dead", origin_host="ec2-1-2-3-4.compute-1.amazonaws.com")
    result = reaper.lambda_handler({}, None)
    assert result["aborted"] == [("m1", "game server stopped without recording an ending")]

    match = get_match(dynamodb, "m1")
    assert match["status"] == {"S": "ABORTED"}
    assert "origin_host" not in match
    assert match["abort_reason"] == {"S": "game server stopped without recording an ending"}


def test_a_match_that_changed_recently_is_left_alone(ecs, dynamodb):
    put_match(dynamodb, "m1", "LAUNCHING", task_arn="t_new", updated_at=ago(seconds=30))
    reaper.lambda_handler({}, None)
    assert get_match(dynamodb, "m1")["status"] == {"S": "LAUNCHING"}


def test_a_match_never_launched_is_aborted_after_an_hour(ecs, dynamodb):
    put_match(dynamodb, "m_old", "CREATED", created_at=ago(hours=2))
    put_match(dynamodb, "m_new", "CREATED", created_at=ago(minutes=10))
    reaper.lambda_handler({}, None)
    assert get_match(dynamodb, "m_old")["status"] == {"S": "ABORTED"}
    assert get_match(dynamodb, "m_new")["status"] == {"S": "CREATED"}


def test_finished_matches_are_not_touched(ecs, dynamodb):
    put_match(dynamodb, "m1", "ENDED", task_arn="t_dead")
    reaper.lambda_handler({}, None)
    assert get_match(dynamodb, "m1")["status"] == {"S": "ENDED"}


def test_a_task_stopped_this_run_does_not_abort_its_match_this_run(ecs, dynamodb):
    # Its server gets the stop signal and records its own ending.
    ecs.add("t1", "m1")
    put_match(dynamodb, "m1", "IN_PROGRESS", task_arn="t1", expires_at=ago(minutes=1))
    result = reaper.lambda_handler({}, None)
    assert result["aborted"] == []
    assert get_match(dynamodb, "m1")["status"] == {"S": "IN_PROGRESS"}
