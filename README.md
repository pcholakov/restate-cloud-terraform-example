# Restate Cloud services on ECS Fargate with Terraform

End-to-end test of the `aws/fargate-service` Terraform module from
[restatedev/terraform-provider-restate](https://github.com/restatedev/terraform-provider-restate/tree/claude/aws-fargate-service-module/modules/aws/fargate-service)
against a real Restate Cloud environment and ECS Fargate. It doubles as a worked example of using the module.

| Path | What it is |
| --- | --- |
| `service/` | A probe service. Every answer says which image build and which tunnel (version) served it. It connects with the in-process tunnel client. |
| `infra/base/` | ECS cluster, ECR repository, IAM roles, a security group, log group and the tunnel API key secret. Uses the default VPC. |
| `infra/service/` | The module, consumed from its git source. |
| `e2e/run.ts` | The scenario: builds images, applies the module, and checks Restate, ECS and the probe after each step. |

## Scenario

| Step | Apply | Checks |
| --- | --- | --- |
| 1 | `v1`, image b1 | Only v1 exists; Restate has its deployment; the probe answers from `probe--v1` |
| 2 | (none) | Starts `Probe/sleepy`, which journals where it started, sleeps 20 minutes, and reports where it finished |
| 3 | `v1`, image b2 | In-place roll: same Restate deployment id; the probe answers from b2 |
| 4 | `v2`, image b3 | v1 is still serving and v2 is current; new calls go to `probe--v2` |
| 5 | `v2` again | v1 is draining (the sleeping invocation is pinned to it) and scaled to 1 task; v2 has 2 |
| 6 | plan `v1` | Going back to the superseded `v1` plans a rollback (`promoted = true`) |
| 7 | (none) | The sleeping invocation started and finished on `probe--v1` |
| 8 | `v2` again | v1 is deregistered from Restate and its ECS service is deleted |
| 9 | no `service_version`, image b4 | The module derives a 12-character key; it becomes current, v2 keeps serving |
| 10 | `v2` again | A rollback: v2's deployment is promoted, keeping its deployment id, and new calls go to `probe--v2` |
| 11 | `v2` again | The derived version is deregistered and its ECS service deleted |
| teardown | destroy, then `force_destroy = true` | A plain destroy refuses to deregister v2 and keeps its ECS service; with `force_destroy` applied first, the destroy removes every version |

## Running it

You need `terraform`, `docker`, the AWS CLI, `curl`, `jq` and Node.js 22.6 or later, AWS credentials in the usual
environment variables (`AWS_PROFILE` or access keys, and `AWS_REGION`), and a Restate Cloud environment.

1. From the Restate Cloud console, collect the environment's details and create two API keys with full access, one for
   the tunnel and one for administration. Export them:

   | Variable | Value |
   | --- | --- |
   | `RESTATE_ENVIRONMENT_ID` | The environment ID, `env_...` |
   | `RESTATE_REGION` | The region label in the environment's URLs, for example `us` in `<id>.env.us.restate.cloud` |
   | `RESTATE_SIGNING_PUBLIC_KEY` | The environment's request signing public key, `publickeyv1_...` |
   | `RESTATE_TUNNEL_API_KEY` | The tunnel's API key |
   | `RESTATE_ADMIN_API_KEY` | The admin API key. The test also calls the probe through the ingress with it. |
   | `RESTATE_PROXY_BASE_URL` | Only for a BYOC environment: where its region reaches tunnels |

2. `TF_VAR_tunnel_api_key="$RESTATE_TUNNEL_API_KEY" terraform -chdir=infra/base apply`
3. Log Docker in to the ECR registry, then run `node e2e/run.ts`. `SLEEP_SECONDS` shortens the pinned invocation, but it
   must outlast steps 3 to 5. The run takes about 45 minutes.
4. `e2e/teardown.sh` removes the module's versions and the base infrastructure. The Restate environment stays.
