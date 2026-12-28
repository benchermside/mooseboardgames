# Resources created in the console before Terraform, adopted as-is.
# After the first successful `terraform apply`, these blocks do nothing and can
# be deleted.

locals {
  zone_id = "Z04544033DG4W57Y74P3N" # mooseboardgames.com
}

import {
  to = module.site.aws_s3_bucket.site
  id = "mooseboardgames.com-prod"
}
import {
  to = module.site.aws_s3_bucket_public_access_block.site
  id = "mooseboardgames.com-prod"
}
import {
  to = module.site.aws_s3_bucket_ownership_controls.site
  id = "mooseboardgames.com-prod"
}
import {
  to = module.site.aws_s3_bucket_server_side_encryption_configuration.site
  id = "mooseboardgames.com-prod"
}
import {
  to = module.site.aws_s3_bucket_policy.site
  id = "mooseboardgames.com-prod"
}
import {
  to = module.site.aws_cloudfront_origin_access_control.site
  id = "E13P4V9Y5E9HF8"
}
import {
  to = module.site.aws_cloudfront_distribution.site
  id = "E4GGBXT8KSJ0Z"
}
import {
  for_each = toset(["A", "AAAA"])
  to       = module.site.aws_route53_record.site[each.key]
  id       = "${local.zone_id}_mooseboardgames.com_${each.key}"
}

# Not from the console: the first apply created this permission twice at once,
# and the copy that won wasn't the one Terraform keeps track of. The depends_on
# in modules/site/api.tf prevents that for new environments.
import {
  to = module.site.aws_lambda_permission.api_url_invoke
  id = "mooseboardgames-siteAPI-prod/FunctionURLAllowInvokeAction"
}
