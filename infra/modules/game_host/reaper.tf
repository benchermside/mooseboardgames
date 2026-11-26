# T14. The reaper: a Lambda that runs every 15 minutes, stopping game-server
# tasks that should be gone and marking matches whose server crashed ABORTED.
# The code is lambdas/reaper/lambda_function.py; it needs only boto3, which
# the Lambda runtime provides.

locals {
  reaper_name = "mooseboardgames-reaper-${var.env}"
}

data "archive_file" "reaper" {
  type        = "zip"
  output_path = "${path.module}/.build/reaper.zip"
  source {
    filename = "lambda_function.py"
    content  = file("${path.module}/../../../lambdas/reaper/lambda_function.py")
  }
}

resource "aws_iam_role" "reaper" {
  name = local.reaper_name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "reaper" {
  name = "reaper-access"
  role = aws_iam_role.reaper.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ListGameServerTasks"
        Effect   = "Allow"
        Action   = "ecs:ListTasks"
        Resource = "*"
        Condition = {
          ArnEquals = { "ecs:cluster" = aws_ecs_cluster.games.arn }
        }
      },
      {
        Sid      = "CheckAndStopGameServerTasks"
        Effect   = "Allow"
        Action   = ["ecs:DescribeTasks", "ecs:StopTask"]
        Resource = "arn:aws:ecs:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:task/${aws_ecs_cluster.games.name}/*"
      },
      {
        Sid      = "ReadAndAbortMatches"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:Scan", "dynamodb:UpdateItem"]
        Resource = aws_dynamodb_table.matches.arn
      },
    ]
  })
}

resource "aws_iam_role_policy_attachment" "reaper_logs" {
  role       = aws_iam_role.reaper.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_cloudwatch_log_group" "reaper" {
  name              = "/aws/lambda/${local.reaper_name}"
  retention_in_days = var.log_retention_days
}

resource "aws_lambda_function" "reaper" {
  function_name    = local.reaper_name
  role             = aws_iam_role.reaper.arn
  runtime          = "python3.14"
  handler          = "lambda_function.lambda_handler"
  architectures    = ["arm64"]
  memory_size      = 128
  timeout          = 60
  filename         = data.archive_file.reaper.output_path
  source_code_hash = data.archive_file.reaper.output_base64sha256

  environment {
    variables = {
      CLUSTER       = aws_ecs_cluster.games.name
      MATCHES_TABLE = aws_dynamodb_table.matches.name
    }
  }

  depends_on = [aws_cloudwatch_log_group.reaper]
}

resource "aws_cloudwatch_event_rule" "reaper" {
  name                = local.reaper_name
  description         = "Run the game-server reaper"
  schedule_expression = "rate(15 minutes)"
}

resource "aws_cloudwatch_event_target" "reaper" {
  rule = aws_cloudwatch_event_rule.reaper.name
  arn  = aws_lambda_function.reaper.arn
}

resource "aws_lambda_permission" "reaper_schedule" {
  statement_id  = "AllowScheduleToRunReaper"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.reaper.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.reaper.arn
}
