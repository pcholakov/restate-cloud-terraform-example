// End-to-end check of modules/aws/fargate-service against a real Restate Cloud environment and ECS Fargate.
//
// Run with `node e2e/run.ts` from the repository root after `infra/base` is applied, with the RESTATE_* variables the
// README lists. Each step applies the module and then checks what Restate, ECS and the probe service itself report.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const root = new URL("..", import.meta.url).pathname;
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} (see README).`);
  return value;
}

const environmentId = required("RESTATE_ENVIRONMENT_ID");
const environmentSlug = environmentId.replace(/^env_/, "");
const restateRegion = required("RESTATE_REGION");
const signingPublicKey = required("RESTATE_SIGNING_PUBLIC_KEY");
const proxyBaseUrl = process.env.RESTATE_PROXY_BASE_URL;
const adminBaseUrl = process.env.RESTATE_ADMIN_URL ?? `https://${environmentSlug}.env.${restateRegion}.restate.cloud:9070`;
const ingressBaseUrl = process.env.RESTATE_INGRESS_URL ?? `https://${environmentSlug}.env.${restateRegion}.restate.cloud:8080`;
const adminKey = required("RESTATE_ADMIN_API_KEY");
const base = JSON.parse(run("terraform", ["-chdir=infra/base", "output", "-json"]));
const repository: string = base.repository_url.value;
const cluster: string = base.cluster_arn.value;
const sleepSeconds = Number(process.env.SLEEP_SECONDS ?? 1200);

const awsArgs = ["--output", "json"];

function run(cmd: string, args: string[], opts: { allowFailure?: boolean } = {}): string {
  try {
    return execFileSync(cmd, args, { cwd: root, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    if (opts.allowFailure) return `${err.stdout ?? ""}${err.stderr ?? ""}`;
    throw new Error(`${cmd} ${args.join(" ")} failed:\n${err.stdout ?? ""}${err.stderr ?? ""}`);
  }
}

function log(message: string) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`);
}

const failures: string[] = [];
function check(condition: boolean, what: string, detail: unknown = "") {
  log(`${condition ? "PASS" : "FAIL"} ${what}${detail === "" ? "" : `: ${JSON.stringify(detail)}`}`);
  if (!condition) failures.push(what);
}

function build(buildId: string): string {
  log(`building image ${buildId}`);
  run("docker", ["build", "--quiet", "--platform", "linux/arm64", "--build-arg", `BUILD_ID=${buildId}`, "-t", `${repository}:${buildId}`, "service"]);
  run("docker", ["push", "--quiet", `${repository}:${buildId}`]);
  const digest = run("docker", ["inspect", "--format", "{{index .RepoDigests 0}}", `${repository}:${buildId}`]).trim();
  return digest;
}

// A null version leaves service_version unset, so the module derives the key.
function tfVars(version: string | null, image: string): string[] {
  return [
    ...(version === null ? [] : [`-var=service_version=${version}`]),
    `-var=image=${image}`,
    `-var=restate_environment_id=${environmentId}`,
    `-var=restate_region=${restateRegion}`,
    `-var=restate_signing_public_key=${signingPublicKey}`,
    ...(proxyBaseUrl ? [`-var=proxy_base_url=${proxyBaseUrl}`] : []),
  ];
}

const tfEnv = { ...process.env, TF_VAR_restate_admin_api_key: adminKey };

// The module's provisioner output (registration and deregistration) from the last apply.
let applyLog = "";

function apply(version: string | null, image: string): Record<string, { role: string; ecs_service: string }> {
  log(`terraform apply service_version=${version ?? "(derived)"}`);
  const started = Date.now();
  try {
    applyLog = execFileSync("terraform", ["-chdir=infra/service", "apply", "-auto-approve", "-input=false", "-no-color", ...tfVars(version, image)], {
      cwd: root, env: tfEnv, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    throw new Error(`apply failed:\n${(err.stdout ?? "").slice(-6000)}${err.stderr ?? ""}`);
  }
  log(`apply took ${Math.round((Date.now() - started) / 1000)}s`);
  for (const line of applyLog.split("\n").filter((l) => /\(local-exec\): (Registered|Promoted|Already registered|Deregistered|No deployment|Refusing)/.test(l))) {
    log(`  ${line.trim()}`);
  }
  writeFileSync(`${root}.e2e/last-apply.json`, JSON.stringify({ version, image }));
  const outputs = JSON.parse(execFileSync("terraform", ["-chdir=infra/service", "output", "-json"], { cwd: root, encoding: "utf8" }));
  return outputs.versions.value;
}

function planOutput(version: string | null, image: string): string {
  try {
    return execFileSync("terraform", ["-chdir=infra/service", "plan", "-input=false", "-no-color", ...tfVars(version, image)], {
      cwd: root, env: tfEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return `PLAN FAILED\n${err.stdout ?? ""}${err.stderr ?? ""}`;
  }
}

async function admin(path: string, init: RequestInit = {}): Promise<any> {
  const response = await fetch(`${adminBaseUrl}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json", Accept: "application/json", ...init.headers },
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`admin ${path} ${response.status}: ${text}`);
  return JSON.parse(text);
}

async function query(sql: string): Promise<any[]> {
  return (await admin("/query", { method: "POST", body: JSON.stringify({ query: sql }) })).rows;
}

type Deployment = { id: string; uri: string; metadata: Record<string, string> };

// The module's deployments, found the way the module finds them: by the metadata it registers them with.
async function deploymentsByTunnel(): Promise<Record<string, Deployment>> {
  const { deployments } = await admin("/deployments");
  const byTunnel: Record<string, Deployment> = {};
  for (const deployment of deployments) {
    const metadata: Record<string, string> = deployment.metadata ?? {};
    if (metadata["restate.dev/fargate-service"] === "probe" && metadata["restate.dev/fargate-cluster"] === cluster) {
      byTunnel[`probe-${metadata["restate.dev/fargate-version"]}`] = { id: deployment.id, uri: deployment.uri, metadata };
    }
  }
  return byTunnel;
}

async function ingress(path: string, body?: unknown, method = "POST"): Promise<any> {
  const response = await fetch(`${ingressBaseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${adminKey}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout((sleepSeconds + 600) * 1000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`ingress ${path} ${response.status}: ${text}`);
  return JSON.parse(text);
}

// Rolling updates finish with old tasks still draining, so a few calls may land on either build.
async function whoamiUntil(expected: { build?: string; tunnel: string }, attempts = 30): Promise<{ build: string; tunnel: string }> {
  let last = { build: "", tunnel: "" };
  for (let i = 0; i < attempts; i++) {
    last = await ingress("/Probe/whoami");
    if ((expected.build === undefined || last.build === expected.build) && last.tunnel === expected.tunnel) return last;
    await new Promise((r) => setTimeout(r, 5000));
  }
  return last;
}

function ecsService(name: string): { status: string; desiredCount: number; taskDefinition: string } | undefined {
  const result = JSON.parse(run("aws", ["ecs", "describe-services", "--cluster", cluster, "--services", name, ...awsArgs]));
  return result.services[0];
}

async function main() {
  if (process.env.RESUME_INVOCATION_ID && process.env.RESUME_IMAGE) {
    return finish(process.env.RESUME_INVOCATION_ID, process.env.RESUME_IMAGE);
  }
  run("terraform", ["-chdir=infra/service", "init", "-input=false", "-upgrade", "-no-color"]);

  // 1. First version.
  const b1Tag = `b1-${Date.now()}`;
  const b1 = build(b1Tag);
  let versions = apply("v1", b1);
  check(JSON.stringify(versions) !== "{}" && versions.v1?.role === "current" && Object.keys(versions).length === 1, "v1 is the only version", versions);
  const uri = JSON.parse(run("terraform", ["-chdir=infra/service", "output", "-json", "current_deployment_uri"]));
  log(`module deployment URI: ${uri}`);
  let deployments = await deploymentsByTunnel();
  check(deployments["probe-v1"] !== undefined, "Restate has a deployment for probe-v1", deployments["probe-v1"]);
  check(
    /\/probe-v1\/http\/in-process\/9080\/?$/.test(deployments["probe-v1"]?.uri ?? "") &&
      deployments["probe-v1"]?.metadata["restate.dev/fargate-version"] === "v1",
    "probe-v1 is registered at its tunnel URL with service, version and cluster metadata",
    deployments["probe-v1"],
  );
  check(/\(local-exec\): Registered https:\/\/\S+probe-v1\//.test(applyLog), "the apply shows the registration script's output");
  const v1DeploymentId = deployments["probe-v1"]?.id;
  const onV1 = await whoamiUntil({ build: b1Tag, tunnel: "probe-v1" });
  check(onV1.build === b1Tag && onV1.tunnel === "probe-v1", "whoami is served by b1 under probe-v1", onV1);

  // 2. A long invocation that will be pinned to v1's deployment.
  const { invocationId } = await ingress("/Probe/sleepy/send", sleepSeconds);
  log(`started sleepy invocation ${invocationId} (${sleepSeconds}s)`);
  await new Promise((r) => setTimeout(r, 10_000));

  // 3. New image, same version: an in-place roll of the same deployment.
  const b2Tag = `b2-${Date.now()}`;
  const b2 = build(b2Tag);
  versions = apply("v1", b2);
  deployments = await deploymentsByTunnel();
  check(deployments["probe-v1"]?.id === v1DeploymentId, "in-place roll keeps v1's deployment id", deployments["probe-v1"]);
  check(!/terraform_data\.registration: (Destroying|Creating)/.test(applyLog), "an in-place roll leaves the registration alone");
  const afterRoll = await whoamiUntil({ build: b2Tag, tunnel: "probe-v1" });
  check(afterRoll.build === b2Tag, "whoami is served by the new image under probe-v1", afterRoll);

  // 4. New version.
  const b3Tag = `b3-${Date.now()}`;
  const b3 = build(b3Tag);
  versions = apply("v2", b3);
  check(versions.v1?.role === "serving" && versions.v2?.role === "current", "v1 serving and v2 current after the bump", versions);
  deployments = await deploymentsByTunnel();
  check(deployments["probe-v2"] !== undefined, "Restate has a deployment for probe-v2", deployments["probe-v2"]);
  const onV2 = await whoamiUntil({ build: b3Tag, tunnel: "probe-v2" });
  check(onV2.tunnel === "probe-v2", "new invocations go to probe-v2", onV2);

  // 5. The next apply sees v1 superseded but pinned, and scales it down.
  versions = apply("v2", b3);
  check(versions.v1?.role === "draining", "v1 is draining while the sleepy invocation is pinned to it", versions);
  const v1Service = ecsService("probe-v1");
  check(v1Service?.desiredCount === 1, "draining v1 runs superseded_desired_count tasks", v1Service?.desiredCount);
  check(ecsService("probe-v2")?.desiredCount === 2, "current v2 runs desired_count tasks");

  // 6. Going back to v1 while v2 holds latest plans a rollback, which promotes v1. Plan only: v1 must stay superseded
  // for the pinned invocation's checks. Steps 9 and 10 apply a rollback.
  const rollbackPlan = planOutput("v1", b3);
  check(!rollbackPlan.startsWith("PLAN FAILED") && /promoted\s*=\s*(false\s*->\s*)?true/.test(rollbackPlan), "a plan back to v1 promotes it",
    rollbackPlan.split("\n").find((l) => l.includes("promoted")) ?? rollbackPlan.slice(-400));

  await finish(invocationId, b3);
}

// Steps 7 and 8. With RESUME_INVOCATION_ID and RESUME_IMAGE set, only these run, against an earlier run's state.
async function finish(invocationId: string, b3: string) {
  // 7. The pinned invocation finishes on v1, after v2 took over.
  log(`waiting for invocation ${invocationId}`);
  for (;;) {
    const [row] = await query(`SELECT status FROM sys_invocation_status WHERE id = '${invocationId}'`);
    if (row === undefined || row.status === "completed") break;
    await new Promise((r) => setTimeout(r, 15_000));
  }
  const result = await ingress(`/restate/invocation/${invocationId}/output`, undefined, "GET");
  check(result.started?.tunnel === "probe-v1" && result.finished?.tunnel === "probe-v1", "pinned invocation started and finished on probe-v1", result);

  // 8. Once drained, the next apply removes v1 from Restate and ECS.
  const versions = apply("v2", b3);
  check(Object.keys(versions).join(",") === "v2", "only v2 remains", versions);
  const deployments = await deploymentsByTunnel();
  check(deployments["probe-v1"] === undefined, "probe-v1 is deregistered", Object.keys(deployments));
  check(/\(local-exec\): Deregistered dp_\S+ \(probe version v1\)/.test(applyLog), "the apply shows the deregistration script's output");
  const removed = ecsService("probe-v1");
  check(removed === undefined || removed.status !== "ACTIVE", "probe-v1's ECS service is deleted", removed?.status);

  await rollback(b3);

  console.log(failures.length === 0 ? "\nALL CHECKS PASSED" : `\n${failures.length} CHECK(S) FAILED:\n- ${failures.join("\n- ")}`);
  process.exit(failures.length === 0 ? 0 : 1);
}

// Steps 9 to 11: a version with a derived key, a rollback to v2 by promotion, and the cleanup of the derived version.
async function rollback(b3: string) {
  const v2DeploymentId = (await deploymentsByTunnel())["probe-v2"]?.id;

  // 9. service_version unset: the module derives the key from the task settings.
  const b4Tag = `b4-${Date.now()}`;
  const b4 = build(b4Tag);
  let versions = apply(null, b4);
  const derived: string = JSON.parse(run("terraform", ["-chdir=infra/service", "output", "-json", "current_version"]));
  check(/^[0-9a-f]{12}$/.test(derived) && versions[derived]?.role === "current" && versions.v2?.role === "serving",
    "a derived 12-character key is current, v2 still serving", { derived, versions });
  const onDerived = await whoamiUntil({ build: b4Tag, tunnel: `probe-${derived}` });
  check(onDerived.tunnel === `probe-${derived}`, "new invocations go to the derived version", onDerived);

  // 10. Back to v2, which is still registered: a rollback promotes its deployment.
  versions = apply("v2", b3);
  const promoted: boolean = JSON.parse(run("terraform", ["-chdir=infra/service", "output", "-json", "promoted"]));
  check(promoted && /\(local-exec\): Promoted dp_\S+ \S+probe-v2\//.test(applyLog), "the apply promotes v2", promoted);
  const deployments = await deploymentsByTunnel();
  check(deployments["probe-v2"]?.id === v2DeploymentId, "the rollback keeps v2's deployment id", { before: v2DeploymentId, after: deployments["probe-v2"]?.id });
  const onV2 = await whoamiUntil({ tunnel: "probe-v2" });
  check(onV2.tunnel === "probe-v2", "new invocations go to probe-v2 again", onV2);

  // 11. The derived version, superseded with nothing pinned, is removed on the next apply.
  versions = apply("v2", b3);
  check(Object.keys(versions).join(",") === "v2", "only v2 remains after the rollback", versions);
  check((await deploymentsByTunnel())[`probe-${derived}`] === undefined, "the derived version is deregistered");
  const removed = ecsService(`probe-${derived}`);
  check(removed === undefined || removed.status !== "ACTIVE", "the derived version's ECS service is deleted", removed?.status);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
