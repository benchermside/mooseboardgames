# Everything needed to run one game-server task per match (design Phase 1,
# T1–T5), except the /m/* route on the site's distribution, which the site
# module adds using this module's outputs.

terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
    archive = {
      source = "hashicorp/archive"
    }
  }
}

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  name           = "mooseboardgames-game-server-${var.env}"
  container_name = "game-server"
  container_port = 8000
  # A plain value, not the table resource's attribute, so the router bundle
  # (router.tf) doesn't wait on, and get rebuilt after, every table change.
  matches_table_name = "mooseboardgames-matches-${var.env}"
  # The lobby's open games table is in modules/site. The game server deletes
  # its match's open game once the match is over.
  open_games_table_name = "mooseboardgames-open_games-${var.env}"
  open_games_table_arn  = "arn:aws:dynamodb:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:table/${local.open_games_table_name}"
}
