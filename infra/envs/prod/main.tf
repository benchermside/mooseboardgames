# The prod environment: mooseboardgames.com and api.mooseboardgames.com.

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
  }

  # Created by infra/bootstrap.
  backend "s3" {
    bucket       = "mooseboardgames-tfstate-471112651283"
    key          = "prod/terraform.tfstate"
    region       = "us-east-1"
    use_lockfile = true
  }
}

provider "aws" {
  region = "us-east-1"
  # Tags every resource, so the project's costs can be filtered in Cost Explorer.
  default_tags {
    tags = {
      mooseboardgames = ""
    }
  }
}

module "site" {
  source = "../../modules/site"

  env              = "prod"
  site_domain      = "mooseboardgames.com"
  api_domain       = "api.mooseboardgames.com"
  site_bucket_name = "mooseboardgames.com-prod"

  # Web ACL the console created when the site's distribution was made. The API's
  # distribution has none, unlike dev's: outside CloudFront's free plans (three
  # per account), a web ACL costs several dollars a month.
  site_web_acl_id = "arn:aws:wafv2:us-east-1:471112651283:global/webacl/CreatedByCloudFront-3a2aee92/97ad3d0c-9f53-4216-bfce-3bd2d7efb05f"

  # Names the console generated, kept so nothing gets replaced.
  site_origin_id = "mooseboardgames.com-prod.s3.us-east-1.amazonaws.com-mqwu08x8lk8"
  oac_name       = "oac-mooseboardgames.com-prod.s3.us-east-1.amazonaws.-mqwu0r9gbea"

  # /m/* on mooseboardgames.com goes to the game servers.
  game_route = module.game_host.route
  # Creating an open game starts its game server.
  game_launch = module.game_host.launch
}

module "game_host" {
  source = "../../modules/game_host"
  env    = "prod"
}

# deploy/deploy.py reads these outputs.
output "site" {
  value = module.site
}

output "game_host" {
  value = module.game_host
}
