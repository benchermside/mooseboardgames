import json
import traceback
from typing import Callable

from http_utils import BadRequest, Unauthorized
from routes import open_games, account_lambda, session


def _response(status_code: int, body: dict) -> dict:
    return {
        "statusCode": status_code,
        "headers": {"Content-Type": "application/json"},
        "body": json.dumps(body),
    }


_ROUTES: dict[tuple[str, str], Callable] = {
    ("GET",    "/open-games"):                open_games.get_open_games,
    ("POST",   "/open-games"):                open_games.create_open_game,
    ("DELETE", "/open-games/{open_game_id}"): open_games.delete_open_game,
    ("PUT",    "/open-games/{open_game_id}"): open_games.join_open_game,
    ("PUT",    "/open-games/leave/{open_game_id}"): open_games.leave_open_game,
    ("GET",    "/open-games/{open_game_id}/match"): open_games.get_match_connection,
    ("GET",    "/my-game"):                   open_games.get_my_game,
    ("POST",   "/account-login"):             account_lambda.login,
    ("POST",   "/account-signup"):            account_lambda.create_user,
    ("POST",   "/account-logout"):            account_lambda.logout,
    ("GET",    "/validate-login"):             account_lambda.validate_login,
    ("POST",   "/start-session"):             session.start_session,
}


def _match_route(method: str, path: str) -> tuple[Callable | None, dict]:
    """Match method+path against the route table, returning (handler_fn, path_params). 
    Only works if perams in _ROUTES are surrounded with '/'. """
    path_parts = path.split("/")
    for (route_method, route_path), handler in _ROUTES.items():
        if method != route_method:
            continue
        route_parts = route_path.split("/")
        if len(route_parts) != len(path_parts):
            continue
        params = {}
        for rp, pp in zip(route_parts, path_parts):
            if rp.startswith("{") and rp.endswith("}"):
                params[rp[1:-1]] = pp
            elif rp != pp:
                break
        else:
            return handler, params
    return None, {}


def lambda_handler(event: dict, context) -> dict:
    try:
        print("start file")
        print("entered lambda handler")
        http = event.get("requestContext", {}).get("http", {})
        method = http.get("method", "")
        path = http.get("path", "")
        print("the method is", method, "the path is", path)
        handler, path_params = _match_route(method, path)
        if handler is None:
            return _response(404, {"error": "Not found!!"})
        return handler(event, path_params)
    except BadRequest as exc:
        return _response(400, {"error": str(exc)})
    except Unauthorized as exc:
        return _response(401, {"error": str(exc)})
    except Exception as exc:
        # Log the full stack trace as ONE CloudWatch entry. CloudWatch starts a
        # new log event on each newline, so swap "\n" for "\r" to keep it together.
        print(traceback.format_exc().replace("\n", "\r"))
        return _response(500, {"error": str(exc)})


