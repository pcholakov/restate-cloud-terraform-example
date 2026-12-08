# The system under test: the aws/fargate-service module, consumed the way a customer would, from its git source.

terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}

variable "image" {
  description = "Probe image, pinned by digest."
  type        = string
}

variable "service_version" {
  description = "Version key. Null lets the module derive it from the task settings."
  type        = string
  default     = null
}

variable "restate_environment_id" { type = string }
variable "restate_region" { type = string }
variable "restate_signing_public_key" { type = string }

variable "proxy_base_url" {
  description = "Where Restate reaches tunnels. Leave unset for Restate Cloud; BYOC regions set their own proxy URL."
  type        = string
  default     = null
}

variable "force_destroy" {
  type    = bool
  default = false
}

variable "restate_admin_api_key" {
  type      = string
  sensitive = true
}

# Credentials and region come from the standard AWS environment (AWS_PROFILE or access keys, and AWS_REGION).
provider "aws" {
  default_tags {
    tags = { purpose = "fargate-tf-e2e" }
  }
}

data "aws_region" "current" {}

data "terraform_remote_state" "base" {
  backend = "local"
  config  = { path = "${path.module}/../base/terraform.tfstate" }
}

locals {
  base = data.terraform_remote_state.base.outputs
}

module "probe" {
  source = "git::https://github.com/restatedev/terraform-provider-restate.git//modules/aws/fargate-service?ref=claude/aws-fargate-service-module"

  name            = "probe"
  service_version = var.service_version

  cluster_arn        = local.base.cluster_arn
  subnet_ids         = local.base.subnet_ids
  security_group_ids = [local.base.security_group_id]
  assign_public_ip   = true

  container_name = "probe"
  container_definitions = jsonencode([{
    name        = "probe"
    image       = var.image
    essential   = true
    stopTimeout = 120
    secrets     = [{ name = "RESTATE_TUNNEL_API_KEY", valueFrom = local.base.tunnel_api_key_secret_arn }]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = local.base.log_group
        awslogs-region        = data.aws_region.current.region
        awslogs-stream-prefix = "probe"
      }
    }
  }])
  cpu                = 256
  memory             = 512
  cpu_architecture   = "ARM64"
  execution_role_arn = local.base.execution_role_arn
  task_role_arn      = local.base.task_role_arn

  desired_count            = 2
  superseded_desired_count = 1

  restate_cloud = {
    environment_id     = var.restate_environment_id
    region             = var.restate_region
    signing_public_key = var.restate_signing_public_key
  }
  proxy_base_url      = var.proxy_base_url
  restate_admin_token = var.restate_admin_api_key
  force_destroy       = var.force_destroy
}

output "versions" { value = module.probe.versions }
output "current_deployment_uri" { value = module.probe.current_deployment_uri }
output "current_version" { value = module.probe.current_version }
output "promoted" { value = module.probe.promoted }
