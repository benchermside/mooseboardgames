set windows-shell := ["powershell.exe", "-NoLogo", "-Command"]

site_api := "lambdas/siteAPI"
compose := "docker compose -f local/compose.yaml"

# List just commands
default:
    @just --list

# Run the whole site locally: site on :8080, API on :3000, DynamoDB on :8000 (Ctrl+C to stop)
dev:
    {{compose}} up --build --watch

# Stop and remove the local containers (local data is kept)
down:
    {{compose}} down

# Put the local DynamoDB tables back to just the sample data (one user, no games)
db-reset:
    {{compose}} run --rm db-init python local_db.py --reset

# Play a game locally against yourself: `just play ur` or `just play starveTheFox` (Ctrl+C to stop)
play game:
    npm run play -w games/{{game}}

# Run all tests
test:
    cd {{site_api}}; uv run pytest tests/ -v
    uv run --project {{site_api}} pytest lambdas/reaper -v -p no:cacheprovider
    npm test -w game-server

# Package src/ + dependencies into deployment.zip for Lambda upload
build:
    uv run --no-project python deploy/build.py

# Deploy all code that has changed: games, then lobby. Leaves infrastructure alone. `just deploy dev --force` skips the change checks
deploy env="dev" *flags:
    uv run --no-project python deploy/deploy.py all {{env}} {{flags}}

# Deploy the lobby, if changed: the siteAPI Lambda and html/
deploy-lobby env="dev" *flags:
    uv run --no-project python deploy/deploy.py lobby {{env}} {{flags}}

# Deploy the games, if changed: the game-server image and each game's pages
deploy-games env="dev" *flags:
    uv run --no-project python deploy/deploy.py games {{env}} {{flags}}

# Set up Terraform on this machine for an environment (once each)
infra-init env="dev":
    terraform -chdir=infra/envs/{{env}} init

# Show what Terraform would change in AWS (changes nothing)
infra-plan env="dev":
    terraform -chdir=infra/envs/{{env}} plan

# Apply Terraform changes to AWS, after showing the plan and asking
infra-apply env="dev":
    terraform -chdir=infra/envs/{{env}} apply
