import legacyCatalog from "./legacy-releases.json" with {type: "json"};
import {maxCatalogBytes, readCatalog, releaseRoot, stableTag} from "./runtime-catalog.js";

// Bounded declarative commands shared with internal/management/contract.go.
export class ManagementError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (message, status = 400) => {
  throw new ManagementError(status, message);
};
const id = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(v);
const hash = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const version = (v) =>
  typeof v === "string" &&
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[a-zA-Z0-9.-]+)?$/.test(v);
export const taskActions = new Set([
  "preflight",
  "backup-now",
  "restore-drill",
  "upgrade-runtime",
  "upgrade-bridge",
  "upgrade-tuwunel",
  "refresh-config",
  "storage-plan",
  "storage-apply",
  "cleanup-plan",
  "cleanup-apply",
  "health-check",
  "confirm-delivery",
  "maintenance-recover",
  "force-takeover",
  "rollback-handover",
  "resume-owner",
]);
export const managementActions = new Set([
  ...taskActions,
  "task-cancel",
  "task-retry",
  "handover-pause",
  "handover-continue",
]);
export function validateParameters(c) {
  if (!id(c.id)) fail("任务编号无效");
  const p = c.parameters ?? {};
  if (!p || Array.isArray(p) || typeof p !== "object")
    fail("任务参数必须是对象");
  let allowed = [];
  switch (c.action) {
    case "rollback-handover":
      allowed = ["operation_id"];
      if (!id(p.operation_id) || c.expected?.owner !== c.target)
        fail("撤销交接需要匹配操作编号和源实例");
      break;
    case "resume-owner":
      if (c.expected?.owner !== c.target || c.expected?.phase !== "ONLINE")
        fail("只能恢复当前 ONLINE 归属实例");
      break;
    case "preflight":
    case "restore-drill":
    case "refresh-config":
      allowed = ["snapshot_id", "point_sha256"];
      break;
    case "backup-now":
      allowed = ["full"];
      if (p.full !== undefined && typeof p.full !== "boolean")
        fail("full 参数无效");
      break;
    case "upgrade-tuwunel":
    case "upgrade-bridge":
      allowed = ["version", "image_digest", "current_image_id"];
      if (!stableTag(p.version) || !imageDigest(p.image_digest) || !imageDigest(p.current_image_id))
        fail("请选择固定的正式版，并核对当前镜像");
      break;
    case "upgrade-runtime":
      allowed = ["version", "manifest_sha256"];
      if (!version(p.version) || !hash(p.manifest_sha256))
        fail("请选择有完整校验信息的固定版本");
      break;
    case "storage-plan":
      allowed = ["keep_last", "keep_days"];
      if (
        !Number.isInteger(p.keep_last) ||
        p.keep_last < 2 ||
        p.keep_last > 10000 ||
        !Number.isInteger(p.keep_days) ||
        p.keep_days < 1 ||
        p.keep_days > 3650
      )
        fail("至少保留 2 个恢复点和 1 天");
      break;
    case "storage-apply":
    case "cleanup-apply":
      allowed = ["plan_id", "plan_sha256"];
      if (!id(p.plan_id) || !hash(p.plan_sha256))
        fail("需要已审阅计划的编号和校验和");
      break;
    case "task-cancel":
    case "task-retry":
      allowed = ["task_id"];
      if (!id(p.task_id)) fail("请选择具体任务");
      break;
    case "confirm-delivery":
      allowed = ["note"];
      if (p.note !== "both-directions-received")
        fail("需要确认已验证两个方向的新消息");
      break;
    case "force-takeover":
      allowed = [
        "snapshot_id",
        "point_sha256",
        "isolated_instances",
        "isolation_method",
        "note",
        "accept_data_loss",
      ];
      if (
        !hash(p.snapshot_id) ||
        !hash(p.point_sha256) ||
        p.accept_data_loss !== true ||
        !Array.isArray(p.isolated_instances) ||
        p.isolated_instances.length < 1 ||
        p.isolated_instances.length > 16 ||
        p.isolated_instances.some((v) => !id(v) || v === c.target) ||
        new Set(p.isolated_instances).size !== p.isolated_instances.length ||
        !["powered-off", "fully-isolated"].includes(p.isolation_method) ||
        typeof p.note !== "string" ||
        p.note.trim().length < 3 ||
        p.note.length > 500
      )
        fail("强制接管需要明确的恢复点、旧节点隔离记录和数据损失确认");
      break;
  }
  if (Object.keys(p).some((k) => !allowed.includes(k)))
    fail("此操作不接受这些参数");
  if (
    (p.snapshot_id !== undefined || p.point_sha256 !== undefined) &&
    (!hash(p.snapshot_id) || !hash(p.point_sha256))
  )
    fail("恢复点编号与校验和必须成对提供");
  if (c.operation_id || c.source_epoch) fail("任务不能包含旧式切换参数");
  return p;
}
export function validateManagementTarget(c, state, instance) {
  if (!managementActions.has(c.action)) return;
  if (
    instance.agent?.management_protocol !== 1 ||
    !instance.agent?.actions?.includes(c.action)
  )
    fail("此实例尚未支持该操作，请先升级实例运行程序", 409);
  if (c.action === "upgrade-runtime") {
    const current = instance.agent.software?.version, target = c.parameters.version;
    if (instance.agent.update) {
      if (target !== instance.agent.update.runtime?.version)
        fail("上次升级未完成，请继续安装原版本", 409);
    } else {
      if (!version(current)) fail("请等待实例上报当前运行版本", 409);
      const order = target.localeCompare(current.split("-")[0], "en", {numeric:true});
      if (target.includes("-") || order < 0 || (order === 0 && !current.includes("-")))
        fail("请选择比当前运行版本更新的正式版", 409);
    }
  }
  if (c.action === "upgrade-bridge" || c.action === "upgrade-tuwunel") {
    const tuwunel = c.action === "upgrade-tuwunel";
    const health = instance.agent.health, image = health?.checks?.[tuwunel ? "tuwunel" : "telegram-bridge"];
    const age = Date.now() - Date.parse(health?.checked_at);
    if (state.phase !== "ONLINE" || state.operation || state.owner !== c.target ||
        instance.report.bound_epoch !== state.epoch || instance.report.serving !== true ||
        instance.report.blocked !== false || instance.agent.update || instance.agent.active_tasks?.length)
      fail("只能升级正在服务且没有其他任务的当前归属实例", 409);
    if (!Number.isFinite(age) || age < -30000 || age > 90000 || health.instance_id !== c.target ||
        health.epoch !== state.epoch || !image?.container_running ||
        image.image_id !== c.parameters.current_image_id || !imageDigest(image.image_digest) ||
        image.image_digest === c.parameters.image_digest)
      fail("镜像已变化、已是目标版本或检查结果过期，请刷新", 409);
    if (tuwunel && (!stableTag(image.version) || !stableTag(c.parameters.version) ||
        compareTags(c.parameters.version, image.version) <= 0))
      fail("请选择高于当前 Tuwunel 版本的正式版", 409);
  }
  if (c.action === "maintenance-recover" && (state.phase !== "MAINTENANCE" ||
      state.operation?.mode !== "maintenance" || state.owner !== c.target ||
      !instance.report.blocked || instance.report.serving))
    fail("仅能结束当前归属实例的存储维护", 409);
  if (c.action === "force-takeover") {
    if (state.owner === c.target)
      fail("不能用旧备份覆盖当前归属实例，请选择另一台备用实例", 409);
    for (const possible of [
      state.owner,
      state.operation?.source,
      state.operation?.target,
    ])
      if (
        possible &&
        possible !== c.target &&
        !c.parameters.isolated_instances.includes(possible)
      )
        fail("必须确认全部可能写入的旧实例已关闭或完全隔离", 409);
  }
}
// Old agents embedded up to 100,000 IDs in a task. Keep this exception
// local to retention reports, and never put those arrays in a catalog page.
const planLimit = 8 * 1024 * 1024;
async function readTask(bucket, key) {
  const obj = await bucket.get(key);
  if (!obj) return null;
  if (obj.size > planLimit) fail("任务对象过大", 502);
  let task;
  try {
    task = JSON.parse(await obj.text());
  } catch {
    fail("任务对象 JSON 无效", 502);
  }
  if (obj.size > 1024 * 1024 &&
      !["storage-plan", "storage-apply"].includes(task?.request?.action))
    fail("任务对象过大", 502);
  return task;
}
function taskSummary(task) {
  const r = task.result, p = r?.plan;
  if (task.request.action === "storage-plan" && Array.isArray(p?.delete_snapshots) &&
      Array.isArray(p.keep_snapshots) && p.delete_snapshots.length + p.keep_snapshots.length > 1000) {
    r.plan = { id: p.id, at: p.at, delete_count: p.delete_snapshots.length, keep_count: p.keep_snapshots.length };
  }
  if (task.request.action === "storage-apply" && r?.removed_snapshots?.length > 1000) {
    r.removed_count = r.removed_snapshots.length;
    delete r.removed_snapshots;
  }
  return task;
}
export async function storagePlan(env, base, params) {
  const target = params.get("target"), taskID = params.get("id"), sha = params.get("sha256");
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}$/.test(target || "") ||
      target.includes("..") || !id(taskID) || !hash(sha))
    fail("回收计划参数无效");
  const task = await readTask(env.CONTROL, base + "tasks/" + target + "/" + taskID + ".json");
  if (task?.schema !== 1 || task.state !== "SUCCEEDED" ||
      task.request?.action !== "storage-plan" || task.request.cluster_id !== env.CLUSTER_ID ||
      task.request.target !== target || task.request.id !== taskID ||
      task.result?.plan_sha256 !== sha || task.result.plan?.id !== taskID)
    fail("回收计划已变化或不存在，请刷新", 409);

  const summary = task.result.plan;
  let plan;
  if (Array.isArray(summary.delete_snapshots)) {
    // Legacy task JSON may have been re-encoded with sorted keys by mailbox.
    // Rebuild the original Go StoragePlan field order for the reviewed digest.
    const { schema, id, instance_id, cluster_id, epoch, at, repository_id, delete_snapshots, keep_snapshots } = summary;
    plan = { schema, id, instance_id, cluster_id, epoch, at, repository_id, delete_snapshots, keep_snapshots };
    if (await digest(JSON.stringify(plan, null, 2) + "\n") !== sha)
      fail("旧版回收计划哈希不匹配", 502);
  } else {
    const obj = await env.CONTROL.get(base + "storage-plans/" + sha + ".json");
    if (!obj || obj.size > planLimit) fail("回收计划缺失或过大", 502);
    const raw = await obj.text();
    if (await digest(raw) !== sha) fail("回收计划哈希不匹配", 502);
    try {
      plan = JSON.parse(raw);
    } catch {
      fail("回收计划 JSON 无效", 502);
    }
    if (plan?.delete_snapshots?.length !== summary.delete_count ||
        plan?.keep_snapshots?.length !== summary.keep_count)
      fail("回收计划数量不匹配", 502);
  }
  if (plan?.schema !== 1 || plan.id !== taskID || plan.cluster_id !== env.CLUSTER_ID ||
      plan.instance_id !== target || !Array.isArray(plan.delete_snapshots) ||
      !Array.isArray(plan.keep_snapshots) || !plan.delete_snapshots.every(hash) ||
      !plan.keep_snapshots.every(hash))
    fail("回收计划身份或内容不匹配", 502);
  return { id: taskID, plan_sha256: sha, delete_snapshots: plan.delete_snapshots, keep_snapshots: plan.keep_snapshots };
}
async function readPoint(env, base, entry) {
  const obj = await env.CONTROL.get(entry.key);
  if (!obj) return null;
  if (obj.size > 1024 * 1024) fail("恢复点对象过大", 502);
  const text = await obj.text();
  let p;
  try {
    p = JSON.parse(text);
  } catch {
    fail("恢复目录损坏", 502);
  }
  if (
    p?.protocol !== 2 ||
    p.point_schema !== 2 ||
    p.instance_control?.cluster_id !== env.CLUSTER_ID ||
    !hash(p.snapshot_id) ||
    entry.key !== base + "recovery/v2/points/" + p.snapshot_id + ".json"
  )
    fail("恢复点身份不匹配", 502);
  return {
    snapshot_id: p.snapshot_id,
    point_sha256: await digest(text),
    data_time: p.data_time,
    consistency: p.consistency,
    verification: p.verification,
    database_startup_verified: p.database_startup_verified,
    source_instance_id: p.instance_control.source_instance_id,
    source_epoch: p.instance_control.source_epoch,
    software: p.software,
    media_included: false,
  };
}

async function catalogKeys(env, allObjects, base, scope) {
  if (scope === "tasks") return allObjects(env.CONTROL, base + "tasks/");
  const [points, markers] = await Promise.all([
    allObjects(env.CONTROL, base + "recovery/v2/points/"),
    allObjects(env.CONTROL, base + "recovery/v2/retired/"),
  ]);
  const filename = (entry) => entry.key.split("/").pop();
  const retired = new Set(markers.map(filename));
  return points.filter(entry => !retired.has(filename(entry)));
}

async function catalogPage(env, helpers, scope, offset, limit, known) {
  const base = helpers.prefix(env);
  const keys = await catalogKeys(env, helpers.allObjects, base, scope);
  keys.sort((a, b) => new Date(b.uploaded) - new Date(a.uploaded) || a.key.localeCompare(b.key));
  const entries = keys.slice(offset, offset + limit);
  // Re-list on every refresh, including retirement markers. Only skip the
  // object bodies when the entire visible page is identical to the last poll.
  let revision;
  if (!offset && known !== undefined && entries.every(e => e.etag)) {
    revision = await digest(JSON.stringify([scope, keys.length,
      entries.map(e => [e.key, e.etag, e.uploaded])]));
    if (revision === known) return { unchanged: true, revision };
  }
  const read = async (entry) => {
    if (scope === "points") return readPoint(env, base, entry);
    const task = await readTask(env.CONTROL, entry.key);
    if (task?.schema === 1 && task.request?.cluster_id === env.CLUSTER_ID)
      return taskSummary(task);
    return null;
  };
  // Bound simultaneous R2 reads. Large legacy retention plans can reach
  // 8 MiB apiece and need more space when decoded into JS arrays.
  const rows = [];
  for (let start = 0; start < entries.length; start += 4) {
    const batch = entries.slice(start, start + 4);
    if (batch.some(entry => entry.size > 1024 * 1024)) {
      for (const entry of batch) rows.push(await read(entry));
    } else {
      rows.push(...await Promise.all(batch.map(read)));
    }
  }
  const time = scope === "points" ? "data_time" : "updated_at";
  return {
    [scope]: rows.filter(Boolean).sort((a,b) => new Date(b[time]) - new Date(a[time])),
    [scope + "_truncated"]: keys.length > offset + limit,
    ["total_" + scope]: keys.length,
    ...(revision && { revision }),
  };
}

export async function catalog(env, helpers, params = new URLSearchParams()) {
  const offset = Number(params.get("offset") ?? 0), limit = Number(params.get("limit") ?? 100);
  const scope = params.get("scope");
  if (!Number.isInteger(offset) || offset < 0 || offset > 100000 ||
      !Number.isInteger(limit) || limit < 1 || limit > 100 ||
      (scope !== null && scope !== "points" && scope !== "tasks"))
    fail("分页参数无效");
  if (scope) return catalogPage(env, helpers, scope, offset, limit, params.get("known"));
  // Older admin pages expect both collections and advance by 100 per request.
  const points = await catalogPage(env, helpers, "points", offset, limit);
  const tasks = await catalogPage(env, helpers, "tasks", offset, limit);
  return {...points, ...tasks};
}
async function digest(text) {
  return [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", typeof text === "string" ? new TextEncoder().encode(text) : text),
    ),
  ]
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("");
}
async function fetchBounded(url, max, registry) {
  const r = await fetch(url, {
    headers: {
      Accept: registry?.index ? indexTypes.join(", ") : "application/json",
      "User-Agent": "matrix-admin",
      ...(registry?.token ? {Authorization: "Bearer " + registry.token} : {}),
    },
    cache: "no-store",
    // workerd supports manual and follow only. Reject registry redirects
    // below, before any token could be forwarded to a different endpoint.
    redirect: registry ? "manual" : "follow",
    signal: AbortSignal.timeout(10000),
  });
  const stage = registry?.stage ?? "读取静态版本目录";
  if (!r.ok) fail(stage + "失败（HTTP " + r.status + "）", 502);
  const reader = r.body.getReader();
  let bytes = 0;
  const parts = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > max) {
      await reader.cancel();
      fail(stage + "失败（响应过大）", 502);
    }
    parts.push(value);
  }
  const buf = new Uint8Array(bytes);
  let at = 0;
  for (const v of parts) {
    buf.set(v, at);
    at += v.length;
  }
  return {bytes:buf, headers:r.headers};
}
// GitHub's latest release permalink redirects to a public, stable tag.
// Inspect the redirect only. Never follow a location supplied by the response.
async function latestReleaseTag() {
  const response = await fetch(releaseRoot + "/latest", {
    method: "HEAD", redirect: "manual", cache: "no-store",
    headers: {"User-Agent":"matrix-admin"}, signal: AbortSignal.timeout(10000),
  });
  const location = response.headers.get("Location") || "";
  const prefix = releaseRoot + "/tag/";
  const tag = location.slice(prefix.length);
  if (![301,302,303,307,308].includes(response.status) ||
      !location.startsWith(prefix) || !stableTag(tag))
    fail("无法确定最新正式版（GitHub Releases 跳转 HTTP " + response.status + "）", 502);
  return tag;
}

async function staticReleases() {
  const tag = await latestReleaseTag();
  // Releases predating the standalone catalog are immutable. Use the
  // verified snapshot only for a matching live tag, never on network errors.
  const index = legacyCatalog.releases.findIndex(r => r.tag === tag);
  const raw = index < 0
    ? new TextDecoder().decode((await fetchBounded(releaseRoot + "/download/" + tag + "/runtime-catalog.json", maxCatalogBytes)).bytes)
    : null;
  try {
    const catalog = raw === null
      ? {schema: legacyCatalog.schema, releases: legacyCatalog.releases.slice(index)}
      : JSON.parse(raw);
    return await readCatalog(catalog, tag);
  } catch {
    fail("静态版本目录校验失败，未更新缓存。", 502);
  }
}

export async function releases(env, helpers, refresh = false) {
  const key = helpers.prefix(env) + "observations/releases.json";
  if (!refresh) {
    const cached = await helpers.jsonObject(env.CONTROL, key);
    const age = Date.now() - Date.parse(cached?.value?.checked_at);
    if (age >= 0 && age < 3600000 && cached.value.source === "static-v1" &&
        Array.isArray(cached.value.releases) && cached.value.releases.length)
      return cached.value;
  }
  let available;
  try {
    available = await staticReleases();
  } catch (error) {
    if (error instanceof ManagementError) throw error;
    fail("读取正式版或静态目录失败，请稍后重试。", 502);
  }
  const value = {
    source: "static-v1", checked_at: new Date().toISOString(),
    releases: available, automatic_install: false,
  };
  await env.CONTROL.put(key, JSON.stringify(value), {
    httpMetadata: { contentType: "application/json", cacheControl: "no-store" },
  });
  return value;
}

const compareTags = (a,b) => a.localeCompare(b, "en", {numeric:true});
const tuwunelRepo = "matrix-construct/tuwunel";
const indexTypes = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"];
const imageDigest = (v) => typeof v === "string" && /^sha256:[a-f0-9]{64}$/.test(v);
const mirror = "xiao0yy/matrix-telegram";

// Do not surface response bodies, credentials or raw fetch exceptions.
async function registryJSON(path, stage, max, token, index = false) {
  try {
    const {bytes,headers} = await fetchBounded("https://ghcr.io/" + path, max, {stage, token,index});
    const doc = JSON.parse(new TextDecoder().decode(bytes));
    if (!index) return doc;
    const sha = "sha256:" + await digest(bytes);
    if (headers.get("Docker-Content-Digest") !== sha || doc?.schemaVersion !== 2 ||
        !indexTypes.includes(doc.mediaType) || !Array.isArray(doc.manifests))
      fail(stage + "失败（镜像索引或摘要不符）", 502);
    return doc.manifests;
  } catch (error) {
    if (error instanceof ManagementError) throw error;
    const reason = error instanceof SyntaxError ? "响应格式无效" :
      error?.name === "TimeoutError" ? "请求超时" : "请求异常";
    fail(stage + "失败（" + reason + "）", 502);
  }
}

async function registryTags(repository) {
  const auth = await registryJSON("token?service=ghcr.io&scope=repository:" + repository + ":pull",
    "GHCR 匿名授权", 16384);
  if (typeof auth?.token !== "string" || !auth.token.trim())
    fail("GHCR 匿名授权失败（缺少令牌）", 502);
  const catalog = await registryJSON("v2/" + repository + "/tags/list?n=1000",
    "读取 GHCR 镜像标签", 256 * 1024, auth.token);
  if (catalog?.name !== repository || !Array.isArray(catalog.tags))
    fail("读取 GHCR 镜像标签失败（仓库或目录格式不符）", 502);
  return {tags:catalog.tags, token:auth.token};
}

export async function bridgeReleases() {
  const {tags} = await registryTags(mirror);
  const versions = new Map();
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    const [v, sha, extra] = tag.split("-sha256-");
    if (!stableTag(v) || !hash(sha) || extra !== undefined) continue;
    // Never guess which digest to use after the same version was republished.
    versions.set(v, versions.has(v) ? null : "sha256:" + sha);
  }
  const releases = [...versions].filter(([,sha]) => sha)
    .map(([version,image_digest]) => ({version,image_digest}))
    .sort((a,b) => compareTags(b.version, a.version));
  return {releases};
}
export async function verifyBridgeRelease(c, instance) {
  const {releases} = await bridgeReleases();
  const current = instance.agent.health.checks["telegram-bridge"].image_digest;
  const installed = releases.findIndex(r => r.image_digest === current);
  const selected = releases.findIndex(r => r.version === c.parameters.version &&
    r.image_digest === c.parameters.image_digest);
  if (selected < 0 || (installed >= 0 && selected >= installed))
    fail("请选择镜像目录中比当前版本更新的桥版本", 409);
}

// Pin one baseline child, not the multi-arch index. The same index selects
// different config IDs on v1/v2/v3 CPUs, breaking guarded restore on a new VPS.
async function tuwunelImage(version,token) {
  const manifests = await registryJSON("v2/" + tuwunelRepo + "/manifests/" + version,
    "读取 Tuwunel " + version + " 镜像索引", 256*1024, token, true);
  const baseline = manifests.filter(m => m?.platform?.os === "linux" &&
    m.platform.architecture === "amd64" && (!m.platform.variant || m.platform.variant === "v1"));
  if (!baseline.length) return null;
  if (baseline.length !== 1 || !imageDigest(baseline[0].digest))
    fail("Tuwunel " + version + " 缺少唯一的 linux/amd64 镜像摘要",502);
  return {version, image_digest:baseline[0].digest};
}

async function tuwunelCatalog() {
  const {tags,token} = await registryTags(tuwunelRepo);
  const versions = [...new Set(tags.filter(stableTag))].sort((a,b) => compareTags(b,a)).slice(0,5);
  return {versions,token};
}

export async function tuwunelReleases() {
  const {versions,token} = await tuwunelCatalog();
  const candidates = await Promise.all(versions.map(version => tuwunelImage(version,token)));
  const releases = candidates.filter(Boolean);
  if (!releases.length) fail("GHCR 目录中没有支持 linux/amd64 的 Tuwunel 正式版",502);
  return {releases};
}

export async function verifyTuwunelRelease(c) {
  const {versions,token} = await tuwunelCatalog();
  const {version,image_digest} = c.parameters;
  if (!versions.includes(version) || (await tuwunelImage(version,token))?.image_digest !== image_digest)
    fail("Tuwunel 版本或摘要已变化，请重新检查版本",409);
}
