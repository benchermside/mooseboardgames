set windows-shell := ["powershell.exe", "-NoLogo", "-Command"]

site_api := "lambdas/siteAPI"
site_api_function_name := "mooseboardgames-siteAPI-dev"
compose := "docker compose -f local/compose.yaml"
# Games whose pages deploy-site builds and uploads, by folder under games/
# (also each game's name and page URL: /games/<name>/).
site_games := "ur starveTheFox"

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

# Build siteAPI and upload deployment.zip to the Lambda function
deploy: build
    cd {{site_api}}; aws lambda update-function-code --function-name {{site_api_function_name}} --zip-file fileb://deployment.zip

# Upload the site: html/ (the lobby page) and each game's page under /games/<name>/, then clear CloudFront's cached copies. env: dev
deploy-site env="dev":
    $ErrorActionPreference = "Stop"; foreach ($game in "{{site_games}}".Split(" ")) { if (Test-Path games/$game/dist) { Remove-Item games/$game/dist -Recurse -Force }; npm run build -w games/$game; if ($LASTEXITCODE -ne 0) { exit 1 } }
    $site = (terraform -chdir=infra/envs/{{env}} output -json site | ConvertFrom-Json); $bucket = "s3://$($site.site_bucket)"; aws s3 sync html/ $bucket --delete --exclude "games/*"; if ($LASTEXITCODE -ne 0) { exit 1 }; foreach ($game in "{{site_games}}".Split(" ")) { aws s3 sync games/$game/dist "$bucket/games/$game" --delete --exclude "*.map"; if ($LASTEXITCODE -ne 0) { exit 1 } }; aws cloudfront create-invalidation --distribution-id $site.site_distribution_id --paths "/*" --query "Invalidation.Id" --output text

# Show what Terraform would change in AWS (changes nothing). env: dev
infra-plan env="dev":
    cd infra/envs/{{env}}; terraform plan

# Apply Terraform changes to AWS, after showing the plan and asking. env: dev
infra-apply env="dev":
    cd infra/envs/{{env}}; terraform apply

# Build the game-server image (game-server/) and push it to ECR as :latest. env: dev
push-image env="dev":
    $repo = (terraform -chdir=infra/envs/{{env}} output -json game_host | ConvertFrom-Json).ecr_repository_url; $registry = $repo.Split('/')[0]; cmd /c "aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin $registry"; if ($LASTEXITCODE -eq 0) { docker buildx build --platform linux/arm64 --provenance=false -f game-server/Dockerfile -t "${repo}:latest" --push . }
