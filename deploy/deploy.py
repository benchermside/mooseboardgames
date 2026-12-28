"""Deploy the site's code to one environment, skipping whatever hasn't changed.

Usage: uv run --no-project python deploy/deploy.py <all|lobby|games> <env> [--force]
       (or `just deploy`, `just deploy-lobby`, `just deploy-games`)

lobby  the siteAPI Lambda and html/
games  the game-server image and each game's pages (/games/<name>/)
all    games, then lobby, so the lobby never offers a game that isn't up yet

"Changed" always means different from what's in AWS now, so it doesn't matter
who deployed last or from which machine. --force deploys everything anyway.

This never changes infrastructure. Names and IDs come from the environment's
Terraform outputs. The router and reaper Lambdas are deployed by Terraform
(`just infra-apply`), not by this script.
"""
import argparse
import base64
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import build

ROOT = Path(__file__).resolve().parent.parent
ENVS_DIR = ROOT / "infra" / "envs"
REGION = "us-east-1"

# Games whose pages get deployed, by folder under games/ (also each game's
# page URL: /games/<name>/).
SITE_GAMES = ["ur", "starveTheFox"]

# The files that go into the game-server image. Keep in step with
# game-server/Dockerfile.dockerignore.
IMAGE_SOURCES = [
    "package.json",
    "package-lock.json",
    "game-server/Dockerfile",
    "game-server/Dockerfile.dockerignore",
    "game-server/package.json",
    "game-server/src/**/*",
    "lambdas/gameAPI/package.json",
    "games/*/package.json",
    "games/*/src/**/*",
]


class DeployError(Exception):
    """Something went wrong that the message explains; no traceback needed."""


def run(*command, capture=False, stdin=None, check=True):
    """Run a command from the repo root. Returns its stdout if capture is set,
    or the whole result if check is False."""
    # which() finds npm.cmd on Windows, where plain "npm" can't be started.
    program = shutil.which(command[0])
    if program is None:
        raise DeployError(f"{command[0]} isn't installed, or isn't on your PATH.")
    result = subprocess.run(
        [program, *map(str, command[1:])], cwd=ROOT, input=stdin, encoding="utf-8",
        stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.PIPE if not check else None,
    )
    if not check:
        return result
    if result.returncode != 0:
        raise DeployError(f"`{' '.join(map(str, command[:3]))} ...` failed (see above).")
    return result.stdout


def aws_json(*args):
    return json.loads(run("aws", *args, "--region", REGION, "--output", "json", capture=True) or "null")


def environment_outputs(env):
    """The environment's Terraform outputs, as (site, game_host)."""
    result = run("terraform", f"-chdir=infra/envs/{env}", "output", "-json", check=False, capture=True)
    if result.returncode != 0:
        raise DeployError(
            f"{result.stderr.strip()}\n\nCouldn't read {env}'s Terraform outputs. If this machine "
            f"hasn't been set up for {env}, run: just infra-init {env}")
    outputs = json.loads(result.stdout)
    if "site" not in outputs or "game_host" not in outputs:
        raise DeployError(f"{env} has no infrastructure yet. Run: just infra-apply {env}")
    return outputs["site"]["value"], outputs["game_host"]["value"]


# --- siteAPI ---

def deploy_api(site, force):
    build.build()
    function = site["api_function_name"]
    new_hash = base64.b64encode(hashlib.sha256(build.OUTPUT_ZIP.read_bytes()).digest()).decode()
    live_hash = aws_json("lambda", "get-function-configuration", "--function-name", function,
                         "--query", "CodeSha256")
    if new_hash == live_hash and not force:
        return False
    zip_path = build.OUTPUT_ZIP.relative_to(ROOT).as_posix()
    run("aws", "lambda", "update-function-code", "--function-name", function, "--region", REGION,
        "--zip-file", f"fileb://{zip_path}", "--query", "LastModified", "--output", "text")
    run("aws", "lambda", "wait", "function-updated", "--function-name", function, "--region", REGION)
    return True


# --- Pages ---

def sync_pages(site, folder, prefix, force, ignore_prefix=None):
    """Make the site bucket's files under prefix match folder, then clear
    CloudFront's cached copies. Returns whether anything changed.

    Files are compared by content: the bucket's encryption (SSE-S3) makes each
    ETag the file's MD5. `aws s3 sync` compares timestamps, and every build
    makes new ones. Keys starting with ignore_prefix are left alone.
    """
    bucket = site["site_bucket"]
    local = {
        prefix + path.relative_to(folder).as_posix(): path
        for path in sorted(folder.rglob("*"))
        if path.is_file() and path.suffix != ".map" and path.name != ".DS_Store"
    }
    if not local:
        raise DeployError(f"There are no files to deploy in {folder}.")

    objects = aws_json("s3api", "list-objects-v2", "--bucket", bucket, "--prefix", prefix,
                       "--query", "Contents[].{key: Key, etag: ETag}") or []
    live = {
        item["key"]: item["etag"].strip('"') for item in objects
        if ignore_prefix is None or not item["key"].startswith(ignore_prefix)
    }
    changed = [key for key, path in local.items()
               if force or live.get(key) != hashlib.md5(path.read_bytes()).hexdigest()]
    removed = [key for key in live if key not in local]
    if not changed and not removed:
        return False

    # HTML goes last, so a page never refers to a file that isn't there yet.
    for keys in ([k for k in changed if not k.endswith(".html")],
                 [k for k in changed if k.endswith(".html")]):
        if keys:
            with tempfile.TemporaryDirectory() as staging:
                for key in keys:
                    target = Path(staging, key)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(local[key], target)
                run("aws", "s3", "cp", staging, f"s3://{bucket}/", "--recursive",
                    "--region", REGION, "--no-progress")
    for key in removed:
        run("aws", "s3", "rm", f"s3://{bucket}/{key}", "--region", REGION)

    try:
        run("aws", "cloudfront", "create-invalidation", "--distribution-id", site["site_distribution_id"],
            "--paths", f"/{prefix}*", "--query", "Invalidation.Id", "--output", "text")
    except DeployError as exc:
        # The next run would find the files unchanged and not try this again.
        raise DeployError(f"{exc}\nThe files were uploaded, but CloudFront may still serve old "
                          "copies. Deploy again with --force.") from exc
    return True


def build_game_pages():
    for game in SITE_GAMES:
        shutil.rmtree(ROOT / "games" / game / "dist", ignore_errors=True)
        run("npm", "run", "build", "-w", f"games/{game}")


# --- Game-server image ---

def image_source_hash():
    digest = hashlib.sha256()
    paths = {path for pattern in IMAGE_SOURCES for path in ROOT.glob(pattern)
             if path.is_file() and path.name != ".DS_Store"}
    for name, path in sorted((path.relative_to(ROOT).as_posix(), path) for path in paths):
        # They're all text. Ignore Windows line endings, so that every
        # developer's machine gets the same hash.
        content = path.read_bytes().replace(b"\r\n", b"\n")
        digest.update(f"{name}\0{len(content)}\0".encode())
        digest.update(content)
    return digest.hexdigest()[:16]


def deploy_image(game_host, force):
    """Build and push the image as :latest, which new matches use. Matches
    already running keep the image they started with."""
    repo_url = game_host["ecr_repository_url"]
    registry, repo_name = repo_url.split("/", 1)
    source_tag = f"src-{image_source_hash()}"
    images = aws_json("ecr", "describe-images", "--repository-name", repo_name,
                      "--filter", "tagStatus=TAGGED", "--query", "imageDetails[].imageTags") or []
    if not force and any("latest" in tags and source_tag in tags for tags in images):
        return False

    password = run("aws", "ecr", "get-login-password", "--region", REGION, capture=True)
    run("docker", "login", "--username", "AWS", "--password-stdin", registry, stdin=password)
    # --pull and --no-cache: --force is how to pick up a newer base image.
    fresh = ["--pull", "--no-cache"] if force else []
    run("docker", "buildx", "build", "--platform", "linux/arm64", "--provenance=false", *fresh,
        "-f", "game-server/Dockerfile", "-t", f"{repo_url}:latest", "-t", f"{repo_url}:{source_tag}",
        "--push", ".")
    return True


def main():
    parser = argparse.ArgumentParser(description="Deploy the site's code to one environment.")
    parser.add_argument("what", choices=["all", "lobby", "games"])
    parser.add_argument("env")
    parser.add_argument("--force", action="store_true", help="deploy even what hasn't changed")
    args = parser.parse_args()

    envs = sorted(path.parent.name for path in ENVS_DIR.glob("*/main.tf"))
    if args.env not in envs:
        raise DeployError(f"There's no environment called {args.env!r}. Environments: {', '.join(envs)}")

    print(f"Deploying {args.what} to {args.env}", flush=True)
    site, game_host = environment_outputs(args.env)

    steps = []
    if args.what in ("all", "games"):
        build_game_pages()  # First, so a broken build stops before anything is deployed.
        steps.append(("game-server image", lambda: deploy_image(game_host, args.force)))
        for game in SITE_GAMES:
            steps.append((f"{game} pages", lambda game=game: sync_pages(
                site, ROOT / "games" / game / "dist", f"games/{game}/", args.force)))
    if args.what in ("all", "lobby"):
        steps.append(("siteAPI", lambda: deploy_api(site, args.force)))
        steps.append(("lobby pages", lambda: sync_pages(
            site, ROOT / "html", "", args.force, ignore_prefix="games/")))

    results = []
    try:
        for name, step in steps:
            print(f"\n== {name} ==", flush=True)
            results.append((name, "FAILED"))
            results[-1] = (name, "deployed" if step() else "unchanged")
    finally:
        print(f"\nSummary for {args.env}:")
        for name, outcome in results:
            print(f"  {name:<20} {outcome}")
        for name, _ in steps[len(results):]:
            print(f"  {name:<20} not reached")
        sys.stdout.flush()


if __name__ == "__main__":
    try:
        main()
    except (DeployError, subprocess.CalledProcessError) as exc:
        sys.exit(f"\nError: {exc}")
