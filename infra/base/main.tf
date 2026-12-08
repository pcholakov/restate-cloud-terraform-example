# Everything the service root needs that outlives a single version: cluster, image repository, roles, a security group
# and the tunnel API key. Public subnets with public IPs keep the test free of NAT gateways; the tasks only dial out.

terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}

variable "prefix" {
  type    = string
  default = "fargate-tf-e2e"
}

variable "tunnel_api_key" {
  type      = string
  sensitive = true
}

# Credentials and region come from the standard AWS environment (AWS_PROFILE or access keys, and AWS_REGION).
provider "aws" {
  default_tags {
    tags = { purpose = var.prefix }
  }
}

# To keep the example small, the tasks run in the default VPC's public subnets. Production setups would use private
# subnets with a NAT gateway or VPC endpoints: the tasks only need outbound access.
data "aws_vpc" "default" {
  default = true
}

data "aws_subnets" "default" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }
  filter {
    name   = "default-for-az"
    values = ["true"]
  }
}

resource "aws_security_group" "egress_only" {
  name   = "${var.prefix}-tasks"
  vpc_id = data.aws_vpc.default.id
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_ecs_cluster" "this" {
  name = var.prefix
}

resource "aws_ecr_repository" "probe" {
  name         = "${var.prefix}/probe"
  force_delete = true
}

resource "aws_cloudwatch_log_group" "probe" {
  name              = "/${var.prefix}/probe"
  retention_in_days = 3
}

resource "aws_secretsmanager_secret" "tunnel_api_key" {
  name                    = "${var.prefix}/tunnel-api-key"
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "tunnel_api_key" {
  secret_id     = aws_secretsmanager_secret.tunnel_api_key.id
  secret_string = var.tunnel_api_key
}

data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "execution" {
  name               = "${var.prefix}-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "execution_secret" {
  role = aws_iam_role.execution.name
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = aws_secretsmanager_secret.tunnel_api_key.arn }]
  })
}

resource "aws_iam_role" "task" {
  name               = "${var.prefix}-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

output "cluster_arn" { value = aws_ecs_cluster.this.arn }
output "subnet_ids" { value = data.aws_subnets.default.ids }
output "security_group_id" { value = aws_security_group.egress_only.id }
output "repository_url" { value = aws_ecr_repository.probe.repository_url }
output "log_group" { value = aws_cloudwatch_log_group.probe.name }
output "execution_role_arn" { value = aws_iam_role.execution.arn }
output "task_role_arn" { value = aws_iam_role.task.arn }
output "tunnel_api_key_secret_arn" { value = aws_secretsmanager_secret.tunnel_api_key.arn }
