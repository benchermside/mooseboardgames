# Infrastructure (Terraform)

All of the site's AWS resources are defined here. Make changes in these files and apply them with Terraform, not in the AWS console. A change made in the console shows up as a difference in the next `plan`, and Terraform undoes it on the next `apply`.

| Path | What it is |
|------|------------|
| `bootstrap/` | The S3 bucket that stores Terraform's state. Run once. |
| `modules/site/` | One environment: the HTML bucket and distribution, the siteAPI Lambda and its distribution, the DynamoDB tables, and DNS. |
| `modules/game_host/` | Running one game-server task per match: the security group, ECR, ECS cluster and task definition, the matches table, and the Lambda@Edge router (code in `lambdas/router/`). The site module adds the `/m/*` route that uses them. |
| `envs/dev/` | The dev environment (`dev.mooseboardgames.com`). |
| `envs/prod/` | The prod environment (`mooseboardgames.com`). |

## Prerequisites

- Terraform 1.10 or later. macOS: `brew install hashicorp/tap/terraform`. Windows: `winget install Hashicorp.Terraform`.
- The AWS CLI, signed in to the account. `aws sts get-caller-identity` should work.

## First-time setup

1. Create the state bucket (from the repo root):
   ```powershell
   cd infra/bootstrap
   terraform init
   terraform apply
   ```
   It shows one bucket and three settings on it. Type `yes`.
2. Back in the repo root, initialize dev. Everyone who deploys or runs Terraform does this once on their own machine, for each environment:
   ```powershell
   just infra-init
   ```

## Everyday use

From the repo root:

```powershell
just infra-plan    # show what would change. Changes nothing.
just infra-apply   # show the plan, then apply it if you type yes
just deploy        # deploy the code that has changed. Leaves the infrastructure alone.
```

These all work on dev unless you name another environment, e.g. `just infra-plan prod`. Each environment is a folder in `envs/`.

`just deploy` runs `just deploy-games` (the game-server image and the games' pages) and `just deploy-lobby` (the siteAPI and `html/`), which you can also run separately. They compare your code with what's in AWS and skip what's the same. To deploy everything anyway, for example to pick up a newer Node base image, add `--force` after the environment: `just deploy dev --force`.

**The router and reaper Lambdas are not covered by `just deploy`.** Terraform deploys their code, so after changing `lambdas/router/` or `lambdas/reaper/`, run `just infra-apply`.

In a new environment, run `infra-init`, then `infra-apply`, then `deploy`.

**Don't run Terraform for two environments at the same time** from one checkout. They share the modules' `.build/` folders, so one could pick up the other's router settings.

For `infra-apply`, always read the plan before typing `yes`. Look for:
- `destroy` or `must be replaced`. These delete something. For a table, they delete its data.
- Changes you didn't make. Someone (or something) changed that resource outside Terraform.

## What Terraform does not manage

- **The siteAPI code.** Terraform owns the function's settings; `just deploy-lobby` uploads the code.
- **The game-server image.** Terraform creates the ECR repository; `just deploy-games` builds and pushes the image.
- **Lambda@Edge log groups.** The router logs to `/aws/lambda/us-east-1.mooseboardgames-router-<env>` in whichever region served each request, so those groups are created on demand and have no retention limit.
- **The HTML files** in the site bucket. `just deploy` uploads them.
- **The Route 53 hosted zone and the `*.mooseboardgames.com` certificate.** They're looked up, not managed, because every environment shares them.
- **The WAF web ACLs** attached to the distributions. They were created by the console, and Terraform only references them.

## Importing resources made in the console

`envs/dev/imports.tf` and `envs/prod/imports.tf` adopt the resources that were created in the console before Terraform. After an environment's first successful `apply`, the blocks in its file do nothing, and the file can be deleted.
