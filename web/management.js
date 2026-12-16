"use strict";
window.Management = (() => {
  const pageSize = 20;
  function directory(scope, buttons) {
    return {
      scope, buttons, rows: [], more: false, offset: 0, revision: "",
      checkedAt: 0, request: null, error: "", retryAt: 0, failures: 0,
    };
  }
  const points = directory("points", ["catalog-refresh", "catalog-more", "takeover-more"]);
  const tasks = directory("tasks", ["tasks-refresh", "tasks-more", "storage-refresh", "storage-more"]);
  let releases = [],
    releasesCheckedAt = "",
    releaseError = "",
    releaseLoading = false,
    tab = "backups",
    takeoverContext = null;
  const imagePanels = [
    {key:"bridge", name:"Telegram Bridge", service:"telegram-bridge", upstream:"mautrix/telegram"},
    {key:"tuwunel", name:"Tuwunel", service:"tuwunel", upstream:"matrix-construct/tuwunel"},
  ].map(p => ({...p, action:"upgrade-" + p.key, versions:[], loaded:0, loading:false, error:""}));
  const imagePanel = action => imagePanels.find(p => p.action === action);
  const terminal = new Set(["SUCCEEDED", "FAILED", "CANCELLED", "INTERRUPTED"]);
  const states = {
    QUEUED: "等待执行",
    RUNNING: "正在执行",
    SUCCEEDED: "已完成",
    FAILED: "失败",
    CANCELLED: "已取消",
    INTERRUPTED: "执行中断",
  };
  const stages = {
    queued: "等待实例开始",
    "checking-authority": "核对操作权限",
    "check-dependencies": "检查基础依赖",
    "verify-recovery-catalog": "校验恢复配置",
    "check-backup-storage": "检查备份可读性与容量",
    "pull-pinned-images": "准备固定版本镜像",
    "checkpoint-and-upload": "制作并上传数据库备份",
    "read-recovery-point": "读取恢复点",
    "download-and-verify-databases": "下载并校验数据库",
    "download-databases": "恢复数据库文件",
    "deep-data-check": "执行完整数据检查（恢复演练）",
    "isolated-database-startup": "隔离启动验证",
    "bridge-wait": "等待当前操作或备份结束",
    "bridge-pull": "下载并核对桥镜像",
    "bridge-probe": "使用数据库副本断网试运行",
    "bridge-backup-before": "创建升级前恢复点",
    "bridge-stop": "关闭入口并等待服务停止",
    "bridge-recreate": "重建桥容器",
    "bridge-bind": "核验挂载并更新镜像绑定",
    "bridge-health": "恢复服务并等待健康检查",
    "bridge-backup-after": "备份升级后的配置和数据库",
    "tuwunel-wait": "等待当前操作或备份结束",
    "tuwunel-pull": "下载并核对 Tuwunel 镜像",
    "tuwunel-probe": "使用 RocksDB 副本断网试运行并验证重启",
    "tuwunel-backup-before": "创建升级前恢复点",
    "tuwunel-stop": "关闭入口并等待服务停止",
    "tuwunel-recreate": "重建 Tuwunel 容器",
    "tuwunel-bind": "核验挂载并更新镜像绑定",
    "tuwunel-health": "恢复服务并等待健康检查",
    "tuwunel-backup-after": "备份升级后的配置和数据库",
    "download-runtime": "下载并校验版本",
    "install-runtime": "安装运行程序",
    "claim-new-epoch": "取得新一代归属",
    "takeover-restoring": "恢复数据库",
    "takeover-validating": "验证恢复结果",
    "takeover-starting": "等待服务上线",
    "prune-and-check": "回收存储并校验仓库",
    "retire-reviewed-snapshots": "删除计划内的旧恢复点",
    "remove-retired-local-data": "清理旧实例数据",
    "stop-handover-worker": "停止交接任务",
    "close-handover-authority": "记录撤销交接",
    "wait-source-health": "等待旧机服务恢复",
    "resume-backup-schedule": "恢复备份计划并结束撤销",
    "resume-owner-and-wait-health": "恢复当前实例并等待健康检查",
  };
  const node = (tag, cls, value) => element(tag, cls, value);
  const compareVersions = (a, b) => a.localeCompare(b, "en", {numeric:true});
  function runtimeOptions(i) {
    const current = i?.agent?.software?.version, retry = i?.agent?.update?.runtime?.version;
    const installed = /^(\d+\.\d+\.\d+)(?:-[\w.-]+)?$/.exec(current)?.[1];
    return releases.filter(({version}) =>
      version === retry || (installed && /^\d+\.\d+\.\d+$/.test(version) &&
        compareVersions(version, installed) >= 0));
  }
  function runtimeStep(i, version) {
    const pause = (guide) => ({title: "暂不能安装", guide});
    const reason = commandBlocker(i);
    if (reason) return pause(reason);
    const c = snapshot.control, owner = c.owner === i.id;
    if (c.phase !== "ONLINE") return pause("请等待当前切换或维护结束。");
    if (owner && i.report.bound_epoch !== c.epoch)
      return pause("实例数据代数与当前归属不一致，请先核对。");
    const active = i.agent.active_tasks?.[0];
    if (active)
      return {
        title: actions[active.action]?.[0] || "维护任务执行中",
        guide: (stages[active.stage] || "正在执行") + "，请等待任务结束。",
      };
    if (i.result?.state === "APPLIED" &&
        ["fence-local", "upgrade-runtime", "resume-local"].includes(i.pending?.action) &&
        Math.min(Date.parse(i.agent.reported_at), Date.parse(i.report.reported_at)) <= Date.parse(i.result.at))
      return pause("指令已接收，请等待实例重新上报版本和服务状态。");
    const stopped = i.report.blocked === true && i.report.serving === false,
      update = i.agent.update, retry = update?.runtime?.version,
      resume = owner && stopped && !update && i.agent.actions?.includes("resume-local");
    if (i.agent.management_protocol !== 1 || !i.agent.actions?.includes("upgrade-runtime"))
      return {...pause("此实例不支持远程安装，请先在机器上升级运行程序。"), resume};
    if (releaseLoading)
      return {title: "正在检查版本", guide: "请等待版本清单校验完成。", resume};
    if (releaseError)
      return {...pause("请重新检查版本。"), resume};
    if (!version || !runtimeOptions(i).some(r => r.version === version)) {
      if (update) return pause("上次安装未完成，请检查原版本和任务记录。");
      if (!i.agent.software?.version)
        return {...pause("等待实例上报当前运行版本。"), resume};
      return {
        title: "暂无可升级版本",
        guide: resume ? "实例仍处于停用状态，确认任务完成后可恢复服务。" :
          "目录中没有更高版本。点「检查版本」可重新校验最新正式版。",
        resume,
      };
    }
    if (update && (!retry || retry !== version))
      return pause(retry ? "上次升级未完成，请选择 v" + retry + " 继续安装。" : "上次升级未完成，请先检查任务记录。");
    if (!update && i.agent.software?.version === version)
      return {
        title: "已安装所选版本",
        guide: resume ? "实例仍处于停用状态。确认任务完成后，恢复服务并检查业务状态。" :
          owner ? "当前实例无需重复安装。" : "备用机无需恢复服务。",
        resume,
      };
    if (!stopped) {
      if (!owner || !i.report.serving || !i.agent.actions?.includes("fence-local"))
        return pause("请先确认实例已停用，等待入口关闭并上报停用状态。");
      return {
        title: "正在服务，升级会中断业务",
        guide: "停用实例后安装 v" + version + "，完成后手动恢复服务。服务归属保持不变。",
        stop: true,
      };
    }
    return {
      title: update ? "继续上次安装" : owner ? "已停用，可以安装" : "备用机可以直接安装",
      guide: owner ? "安装完成后，在这里恢复当前归属实例。安装期间请保持停用。" :
        "升级后保持备用，无需切换或恢复服务。",
      install: true, resume,
    };
  }
  function blocker(i, action, parameters = {}) {
    if (action === "upgrade-runtime") {
      const step = runtimeStep(i, parameters.version);
      if (!step.install) return step.guide;
      if ($("runtime-release").value !== parameters.version ||
          !releases.some(r => r.version === parameters.version &&
            r.manifest_sha256 === parameters.manifest_sha256))
        return "版本清单已变化，请重新确认。";
      return "";
    }
    const common = commandBlocker(i);
    if (common) return common;
    if (
      i.agent?.management_protocol !== 1 ||
      !i.agent.actions?.includes(action)
    )
      return "此实例需先升级到支持远程维护的版本";
    const c = snapshot.control,
      owner = c.owner === i.id,
      stopped = i.report.blocked && !i.report.serving;
    if (
      ![
        "task-cancel",
        "task-retry",
        "handover-pause",
        "handover-continue",
      ].includes(action) &&
      i.agent.active_tasks?.length
    )
      return "已有维护任务，请等待完成或先取消。";
    if (
      ["backup-now", "confirm-delivery"].includes(action) &&
      (!owner || !i.report.serving || c.phase !== "ONLINE")
    )
      return "此操作需要正在服务的当前实例。";
    const panel = imagePanel(action);
    if (panel) {
      if (panel.loading || panel.error) return "请先完成版本检查。";
      if (!owner || !i.report.serving || i.report.blocked !== false ||
          i.report.bound_epoch !== c.epoch || c.phase !== "ONLINE" || c.operation)
        return "请在正在服务的当前归属实例上升级，备用机会在交接时使用恢复点的镜像。";
      if (i.agent.update) return "请先完成运行程序升级。";
      const h = i.agent.health, installed = h?.checks?.[panel.service];
      const age = Date.now() - Date.parse(h?.checked_at);
      if (h?.instance_id !== i.id || h.epoch !== c.epoch || !Number.isFinite(age) ||
          age < -30000 || age > 90000 || !installed?.container_running || !installed.image_digest ||
          !installed.image_id || installed.image_id !== parameters.current_image_id)
        return "等待实例重新上报镜像和健康状态，请检查业务状态。";
      if (panel.key === "tuwunel" && !installed.version)
        return "尚未识别 Tuwunel 版本，请检查业务状态后重试。";
      if ($(panel.key + "-release").value !== parameters.version ||
          !availableImages(panel,i).some(r => r.version === parameters.version &&
            r.image_digest === parameters.image_digest))
        return "暂无可升级的 " + panel.name + " 版本。";
    }
    if (action === "refresh-config" && owner && !stopped)
      return "当前服务实例需先停用，才能更新 nginx。";
    if (
      action === "storage-apply" &&
      (!owner || !stopped || c.phase !== "ONLINE")
    )
      return "先停用当前归属实例，再执行备份回收计划。";
    if (
      action === "maintenance-recover" &&
      (!owner || !stopped || c.phase !== "MAINTENANCE" || c.operation?.mode !== "maintenance")
    )
      return "仅用于退出当前实例未完成的存储维护。";
    if (
      ["cleanup-plan", "cleanup-apply"].includes(action) &&
      (owner || !stopped || c.phase !== "ONLINE")
    )
      return "仅可在新实例上线后，清理已停用的旧实例。";
    if (
      ["preflight", "restore-drill"].includes(action) &&
      c.phase === "MAINTENANCE"
    )
      return "维护结束后再检查或恢复。";
    return "";
  }
  async function queue(id, action, parameters = {}, confirm = true) {
    const i = findInstance(id),
      why = blocker(i, action, parameters);
    if (why) {
      notice(why, true);
      return;
    }
    const panel = imagePanel(action);
    const expected = expectedState(),
      bound = i.report.bound_epoch;
    if (
      confirm &&
      !(await confirmRequest(
        panel ? "将 " + panel.name + " 升级至 " + parameters.version :
          action === "upgrade-runtime" ? "安装 v" + parameters.version : actions[action]?.[0] || action,
        `实例：${instanceName(i)}。${description(action)}` +
          (panel && !currentVersion(panel,i)
            ? "当前镜像未识别，请确认目标版本更高。" : ""),
        panel ? "确认停机并升级" : "确认提交",
      ))
    )
      return;
    if (
      !sameState(expected) || (panel && selected()?.id !== id) ||
      blocker(findInstance(id), action, parameters) ||
      findInstance(id).report.bound_epoch !== bound
    ) {
      notice("状态已经变化，请刷新后重新确认。", true);
      return;
    }
    const command = makeCommand(findInstance(id), action, expected);
    delete command.operation_id;
    delete command.source_epoch;
    command.parameters = parameters;
    await send(command);
    // Navigate to the receipt immediately. A history read must never delay it.
    tasks.checkedAt = tasks.retryAt = tasks.offset = 0;
    tasks.revision = "";
    if (!["force-takeover", "upgrade-runtime"].includes(action)) selectTab("tasks");
  }
  function description(action) {
    return (
      {
        "backup-now": "保存当前数据库，媒体继续使用原 S3。",
        "refresh-config": "从恢复点刷新 nginx 配置，实例入口需保持关闭。",
        "restore-drill": "下载到独立目录，校验数据库；不会启用业务。",
        "upgrade-tuwunel":
          "先拉取官方镜像并在线备份，用独立的 RocksDB 副本断网试运行。通过后将暂时停用 Matrix 和桥，只更新 Tuwunel，自动恢复服务并再次备份。维护失败可能保持停用，数据库迁移后不会自动降级。",
        "upgrade-bridge":
          "先拉取镜像、断网试运行并备份。随后 Matrix 和桥会暂时停机，自动更新并恢复服务，再备份新版配置。失败可能保持停用，请查看任务记录。数据库迁移后不会自动降级。如有历史导入任务，请先确认已完成并核对兼容性。",
        "upgrade-runtime":
          "安装所选固定版本。实例需保持停用或备用，不会自动接管服务。",
        "force-takeover": "使用指定旧备份恢复，随后启用目标实例。",
        "storage-apply": "按已审阅计划删除备份并回收空间；完成后实例仍停用。",
        "cleanup-apply": "永久删除计划中的本地数据，保留实例身份和配置。",
        "handover-pause":
          "暂停后续切换步骤并终止长任务；已完成的停写或归属变更会保留。",
        "handover-continue":
          "继续原有任务。STARTING 阶段被停用时，仍需显式恢复目标实例。",
        "task-cancel": "停止任务后续步骤，保留已经完成的操作和数据。",
        "task-retry": "沿用原任务编号重试；权限或状态已改变时会拒绝。",
        "confirm-delivery": "只记录你观察到的双向新消息结果，有效期 15 分钟。",
      }[action] || "操作由实例执行，关闭页面不会中止。"
    );
  }
  function selectTab(next) {
    tab = next;
    for (const b of document.querySelectorAll("[data-maint-tab]")) {
      const on = b.dataset.maintTab === tab;
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
      $("panel-" + b.dataset.maintTab).hidden = !on;
    }
    render();
    if (tab === "updates") {
      loadReleases();
      for (const panel of imagePanels) loadImages(panel);
    } else {
      load();
    }
  }
  function openTasks(id) {
    $("target").value = id;
    selectTab("tasks");
    navigate("tools");
    renderTools();
    $("tab-tasks").focus();
  }
  function preflightObservation(i) {
    const available = !tasks.error && Date.now() - tasks.checkedAt < 45000;
    const byId = new Map(
      (available ? tasks.rows : [])
        .filter(
          (t) => t.request?.target === i.id && t.request.action === "preflight",
        )
        .map((t) => [t.request.id, t]),
    );
    for (const t of i.agent?.active_tasks || []) {
      if (t.action !== "preflight") continue;
      const previous = byId.get(t.id);
      if (
        !previous ||
        Date.parse(t.updated_at) > Date.parse(previous.updated_at)
      )
        byId.set(t.id, t);
    }
    const task = [...byId.values()].sort(
      (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at),
    )[0];
    return {
      task,
      stage: stages[task?.stage] || task?.stage || "等待实例报告",
      unavailable: !!tasks.error,
    };
  }
  function mergePage(previous, next, key) {
    const entries = new Map(previous.map((item) => [key(item), item]));
    for (const item of next) {
      const prior = entries.get(key(item));
      if (prior?.point_sha256 && prior.point_sha256 !== item.point_sha256)
        throw new Error("恢复点校验值发生变化，请关闭窗口并刷新目录。");
      entries.set(key(item), item);
    }
    return [...entries.values()];
  }
  function tabDirectory() {
    if (tab === "updates") return null;
    return tab === "backups" ? points : tasks;
  }
  function load(force = false, append = false, list = !$("page-switch").hidden ? tasks : tabDirectory()) {
    if (!list || !snapshot || loginExpired) return;
    if (list.request) return list.request;
    if (list === points && $("takeover-dialog").open && !append) return;
    if (!force && (
      ($("page-tools").hidden && $("page-switch").hidden) ||
      (list.offset && $("page-switch").hidden) ||
      Date.now() < list.retryAt || Date.now() - list.checkedAt < 30000
    )) return;

    const {scope} = list;
    const offset = append ? list.offset + pageSize : 0;
    const known = !force && !list.offset && list.revision;
    const path = "/api/catalog?offset=" + offset + "&scope=" + scope + "&limit=" + pageSize +
      (known ? "&known=" + known : "");
    for (const id of list.buttons) $(id).disabled = true;
    list.request = api(path)
      .then((result) => {
        if (result?.unchanged) {
          if (!known || known !== result.revision) throw new Error("目录校验失败，请刷新。");
        } else {
          if (!Array.isArray(result?.[scope])) throw new Error("目录响应不完整，请刷新。");
          const key = list === points ? p => p.snapshot_id : t => t.request?.target + "/" + t.request?.id;
          list.rows = append ? mergePage(list.rows, result[scope], key) : result[scope];
          list.offset = offset;
          list.more = !!result[scope + "_truncated"];
          list.revision = !append && /^[a-f0-9]{64}$/.test(result.revision) ? result.revision : "";
        }
        if (!append) list.checkedAt = Date.now();
        list.error = "";
        list.failures = list.retryAt = 0;
      })
      .catch((e) => {
        const reason = e.name === "TimeoutError" || e.name === "AbortError" ? "请求超时" : e.message;
        list.error = (list === points ? "读取恢复点失败，" : "读取任务记录失败，") + reason +
          (list.rows.length ? "。已保留上次结果。" : "");
        list.failures++;
        list.retryAt = Date.now() + Math.min(300000, 60000 * 2 ** (list.failures - 1));
      })
      .finally(() => {
        list.request = null;
        for (const id of list.buttons) $(id).disabled = false;
        if (tabDirectory() === list) render();
        if (list === tasks) renderSwitch();
      });
    if (tabDirectory() === list) render();
    return list.request;
  }
  async function loadReleases(force = false) {
    // Keep the server's original check time. Reading an old R2 result must
    // not extend its lifetime by another hour in this tab.
    const age = Date.now() - Date.parse(releasesCheckedAt);
    if (!snapshot || releaseLoading || (!force && !releaseError && age >= 0 && age < 3600000))
      return;
    releaseLoading = true;
    releaseError = "";
    renderVersions();
    text("release-message", force ? "正在检查 GitHub 正式版并校验静态目录…" : "正在读取版本目录…");
    try {
      const result = await api(force ? "/api/releases?refresh=1" : "/api/releases");
      if (!Array.isArray(result.releases)) throw new Error("版本目录格式无效");
      releases = result.releases.sort((a, b) => compareVersions(b.version, a.version));
      releasesCheckedAt = result.checked_at;
      const checked = releasesCheckedAt ? " · " + time(releasesCheckedAt) : "";
      text("release-message", (force ? "已校验 GitHub 正式版目录" : "版本目录上次校验") + checked);
    } catch (e) {
      releaseError = e.message;
      text("release-message", "版本检查失败，" + releaseError);
    } finally {
      releaseLoading = false;
      renderVersions(true);
    }
  }
  function taskButton(label, id, action, p) {
    const b = button(label, () => queue(id, action, p), "text-button");
    b.disabled = !!blocker(findInstance(id), action);
    b.title = blocker(findInstance(id), action);
    return b;
  }
  function render() {
    const i = selected();
    text(
      "management-capability",
      i?.agent?.management_protocol === 1
        ? "任务在实例上独立执行，结果保存在控制存储。"
        : "此实例尚未支持远程维护，先由 Agent 升级运行程序；新版本不会自动安装。",
    );
    text("management-error", tabDirectory()?.error || "");
    $("tasks-more").hidden = $("storage-more").hidden = !tasks.more;
    for (const b of document.querySelectorAll("[data-maint-action]")) {
      const why = blocker(i, b.dataset.maintAction);
      b.disabled = !!why;
      b.title = why;
    }
    for (const [id, action] of [
      ["backup-now", "backup-now"],
      ["storage-plan", "storage-plan"],
      ["delivery-confirm", "confirm-delivery"],
    ]) {
      $(id).disabled = !!blocker(i, action);
      $(id).title = blocker(i, action);
    }
    $("force-open").disabled = !snapshot || !currentStatus();
    if (tab === "backups") renderPoints(i);
    if (tab === "tasks") renderTasks(i);
    if (tab === "storage") renderPlans(i);
    if (tab === "updates") renderVersions();
  }
  function renderPoints(i) {
    const rows = points.rows.map((p) => {
      const row = node("div", "maintenance-row"),
        copy = node("div", "maintenance-copy");
      copy.append(
        node("strong", "", time(p.data_time)),
        node(
          "span",
          "small muted",
          `${p.consistency === "globally-quiesced" ? "停写一致性备份" : "在线检查点"} · ${p.database_startup_verified ? "已验证数据库启动" : "数据库启动未验证"}`,
        ),
        node("code", "snapshot-id", p.snapshot_id),
      );
      row.append(
        copy,
        taskButton("恢复演练", i?.id, "restore-drill", {
          snapshot_id: p.snapshot_id,
          point_sha256: p.point_sha256,
        }),
      );
      return row;
    });
    replaceContent(
      $("recovery-history"),
      rows.length
        ? rows
        : [
            node(
              "p",
              "empty-state",
              points.request ? "正在读取恢复点…" :
                points.error ? "请点击「刷新恢复点」重试。" :
                "尚无可用恢复点。先在在线实例完成一次备份。",
            ),
          ],
    );
    text(
      "catalog-coverage",
      `已显示 ${points.rows.length} 个恢复点；归档淘汰的恢复点不可用于接管。`,
    );
    $("catalog-more").hidden = !points.more;
  }
  function renderTasks(i) {
    const scheduled = i?.agent?.scheduled_backup;
    text(
      "scheduled-backup",
      scheduled
        ? `定时备份：${states[scheduled.state] || scheduled.state} · ${time(scheduled.updated_at)}${scheduled.error ? " · " + scheduled.error : ""}`
        : "定时备份尚未报告任务状态。",
    );
    const history = tasks.rows.filter((t) => t.request?.target === i?.id),
      byId = new Map(history.map((t) => [t.request.id, t]));
    for (const active of i?.agent?.active_tasks || []) {
      const prior = byId.get(active.id);
      byId.set(active.id, {
        ...prior,
        ...active,
        request: prior?.request || {
          id: active.id,
          action: active.action,
          target: i.id,
        },
      });
    }
    const rows = [...byId.values()]
      .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))
      .map((t) => {
        const panel = imagePanel(t.request.action);
        const row = node("div", "maintenance-row task-row"),
          copy = node("div", "maintenance-copy"),
          heading = node("div", "task-heading");
        heading.append(
          node(
            "strong",
            "",
            panel && t.request.parameters?.version
              ? "升级 " + panel.name + " 至 " + t.request.parameters.version
              : actions[t.request.action]?.[0] || t.request.action,
          ),
          badge(
            states[t.state] || t.state,
            t.state === "SUCCEEDED"
              ? "good"
              : ["FAILED", "INTERRUPTED"].includes(t.state)
                ? "bad"
                : "neutral",
          ),
        );
        copy.append(
          heading,
          node(
            "span",
            "small muted",
            `${stages[t.stage] || t.stage} · ${time(t.updated_at)}`,
          ),
        );
        if (t.error) {
          if (String(t.error).includes("operation already running") && String(t.error).includes("operation.lock"))
            copy.append(node("p", "small muted",
              "当时有其他操作占用实例，请等它结束后再重试。" +
              (t.request.action === "preflight" ? "升级运行程序无需切换预检。" : "")));
          copy.append(node("p", "task-error", t.error));
        }
        if (t.result) {
          const detail = node("details", "task-detail"),
            summary = node("summary", "", "执行结果");
          detail.append(
            summary,
            node("pre", "", JSON.stringify(t.result, null, 2)),
          );
          copy.append(detail);
        }
        row.append(copy);
        if (!terminal.has(t.state)) {
          const critical = t.stage === "install-runtime" ||
            (panel && ["stop","recreate","bind","health"].some(stage => t.stage === panel.key+"-"+stage));
          const cancel = taskButton(
            critical ? "安装中，等待收尾" : "取消任务",
            i.id,
            "task-cancel",
            { task_id: t.request.id },
          );
          if (critical) cancel.disabled = true;
          row.append(cancel);
        } else if (t.state !== "SUCCEEDED")
          row.append(
            taskButton("重试", i.id, "task-retry", { task_id: t.request.id }),
          );
        return row;
      });
    replaceContent(
      $("task-history"),
      rows.length
        ? rows
        : [node("p", "empty-state", tasks.request ? "正在读取任务记录…" :
          tasks.error ? "请点击「刷新任务」重试。" :
          tasks.more ? "当前记录中没有这台实例的任务，可查看更早的任务。" :
          "这台实例还没有维护任务。")],
    );
  }
  function serviceImage(panel,i) {
    return i?.agent?.health?.checks?.[panel.service];
  }
  function currentVersion(panel,i) {
    const image = serviceImage(panel,i);
    if (panel.key === "tuwunel") return image?.version;
    return panel.versions.find(r => r.image_digest === image?.image_digest)?.version;
  }
  function availableImages(panel,i) {
    const current = currentVersion(panel,i);
    if (!current) return panel.key === "bridge" ? panel.versions : [];
    return panel.versions.filter(r => compareVersions(r.version, current) > 0 &&
      r.image_digest !== serviceImage(panel,i)?.image_digest);
  }
  async function loadImages(panel,force = false) {
    if (!snapshot || panel.loading || (!force && Date.now() - panel.loaded < 300000)) return;
    panel.loading = true;
    panel.error = "";
    renderImage(panel,selected());
    try {
      const result = await api("/api/" + panel.key + "-releases");
      if (!Array.isArray(result.releases)) throw new Error("未能读取镜像目录。");
      panel.versions = result.releases;
      panel.loaded = Date.now();
    } catch (error) {
      panel.error = error.message;
      panel.versions = [];
      panel.loaded = 0;
    } finally {
      panel.loading = false;
      renderImage(panel,selected());
    }
  }
  function imageParameters(panel,i) {
    const v = panel.versions.find(r => r.version === $(panel.key + "-release").value);
    return {version:v?.version, image_digest:v?.image_digest, current_image_id:serviceImage(panel,i)?.image_id};
  }
  function renderImage(panel,i) {
    const {key,action,loading,error} = panel;
    const image = serviceImage(panel,i), current = currentVersion(panel,i);
    text(key+"-version", current || image?.image_digest?.slice(7,19) || "尚未上报");
    $(key+"-version").title = image?.image_digest || "";
    const versions = availableImages(panel,i), picker = $(key+"-release"), old = picker.value;
    const sameInstance = picker.dataset.instance === i?.id;
    picker.dataset.instance = i?.id || "";
    picker.replaceChildren(...versions.map(r => {
      const option = node("option", "", r.version);
      option.value = r.version;
      return option;
    }));
    if (sameInstance && versions.some(r => r.version === old)) picker.value = old;
    if (!versions.length) {
      const empty = node("option", "", loading ? "读取中…" : error ? "检查失败" :
        key === "tuwunel" && !current ? "等待版本上报" : "暂无新版本");
      empty.value = "";
      picker.append(empty);
    }
    picker.disabled = loading || !versions.length;
    $(key+"-refresh").disabled = loading;
    const p = imageParameters(panel,i);
    const why = blocker(i,action,p);
    const maintenance = snapshot?.control.operation?.mode === key+"-upgrade" && snapshot.control.owner === i?.id;
    const task = i?.agent?.active_tasks?.find(t => t.action === action);
    const busy = maintenance || !!task;
    const supported = i?.agent?.actions?.includes(action);
    $(key+"-upgrade").disabled = busy || !!why || picker.disabled;
    $(key+"-tasks").hidden = !busy;
    $(key+"-notes").hidden = !p.version;
    if (p.version) $(key+"-notes").href = "https://github.com/" + panel.upstream + "/releases/tag/" + encodeURIComponent(p.version);
    text(key+"-guide",
      busy ? (stages[task?.stage] || panel.name + " 升级维护中，请检查任务记录并按需重试原任务。") :
      !supported ? "请先升级本机的 Matrix Admin 运行程序，以支持 " + panel.name + " 升级。" :
      loading ? "正在检查镜像…" : error || why ||
      (key === "tuwunel" ? "在线备份后用 RocksDB 副本试运行。通过后短暂停用 Matrix 和桥，自动恢复并重新备份。" :
        (current ? "" : "当前镜像未匹配到版本号，请核对目标版本，避免降级。") +
        "自动试运行和备份，短暂停用 Matrix 和桥，升级完成后恢复服务并再次备份。"));
  }
  function renderVersions(resetSelection = false) {
    const i = selected(), current = i?.agent?.software?.version;
    for (const panel of imagePanels) renderImage(panel,i);
    text("runtime-version", current || "尚未上报");
    const picker = $("runtime-release"), old = picker.value, options = runtimeOptions(i);
    const sameInstance = picker.dataset.instance === i?.id;
    picker.dataset.instance = i?.id || "";
    picker.replaceChildren(...options.map(({version}) => {
      const suffix = version === i?.agent?.update?.runtime?.version ? " · 继续安装" :
        version === current ? " · 已安装" : "";
      const option = node("option", "", "v" + version + suffix);
      option.value = version;
      return option;
    }));
    if (!options.length) {
      const empty = node("option", "", releaseLoading ? "检查中…" :
        releaseError ? "检查失败" : "暂无可升级版本");
      empty.value = "";
      picker.append(empty);
    } else if (!resetSelection && sameInstance && options.some(r => r.version === old)) {
      picker.value = old;
    }
    picker.disabled = releaseLoading || !!releaseError || !options.length;
    $("release-refresh").disabled = releaseLoading;
    const release = options.find(r => r.version === picker.value);
    const step = runtimeStep(i, release?.version);
    text("runtime-state", step.title);
    text("runtime-guide", step.guide);
    for (const [id, allowed] of [["runtime-stop", step.stop], ["runtime-upgrade", step.install], ["runtime-resume", step.resume]]) {
      $(id).hidden = $(id).disabled = !allowed;
    }
    if (step.install) text("runtime-upgrade", "安装 v" + release.version);
    const notes = $("release-notes");
    notes.hidden = !release;
    if (release)
      notes.href =
        "https://github.com/xiao0yy/cf-worker-matrix-admin/releases/tag/v" +
        encodeURIComponent(release.version);
    const h = i?.agent?.health;
    text(
      "business-health",
      `入口：${!fresh(i) ? "状态待确认" : i.report.serving ? "已开放" : "已关闭"}。Telegram 双向投递：${fresh(i, "agent") && h?.telegram_delivery === "operator_verified_both_directions" ? "人工验证通过（" + time(h.delivery_verified_at) + "）" : "尚未验证"}。容器运行或 HTTP 检查通过不代表群消息双向正常。`,
    );
  }
  function snapshotList(label, ids, open) {
    const section = node("details", "task-detail"), content = node("pre");
    section.open = open;
    section.append(node("summary", "", label + "（" + ids.length + "）"), content);
    let offset = 0;
    const prev = button("上一页", () => show(offset - 500)),
      next = button("下一页", () => show(offset + 500)),
      range = node("span", "small muted");
    function show(start) {
      offset = start;
      const end = Math.min(ids.length, start + 500);
      content.textContent = ids.slice(start, end).join("\n") || "无";
      content.scrollTop = 0;
      prev.disabled = start === 0;
      next.disabled = end === ids.length;
      range.textContent = " " + (start + 1) + "–" + end + " ";
    }
    if (ids.length > 500) section.append(prev, range, next);
    show(0);
    return section;
  }
  async function reviewStoragePlan(i, task) {
    const dialog = $("storage-review"), list = $("storage-review-list"),
      controls = $("storage-review-actions"), p = task.result.plan,
      sha = task.result.plan_sha256;
    list.replaceChildren();
    controls.replaceChildren();
    dialog.dataset.plan = sha;
    text("storage-review-status", "正在读取并核验清单…");
    dialog.showModal();
    try {
      const result = await api(
        "/api/storage-plan?target=" + encodeURIComponent(i.id) +
        "&id=" + encodeURIComponent(p.id) + "&sha256=" + encodeURIComponent(sha),
      );
      if (!dialog.open || dialog.dataset.plan !== sha) return;
      if (result.id !== p.id || result.plan_sha256 !== sha ||
          result.delete_snapshots?.length !== p.delete_count ||
          result.keep_snapshots?.length !== p.keep_count)
        throw new Error("清单与所选计划不匹配，请刷新。");
      text("storage-review-status",
        instanceLabel(i) + " · 删除 " + p.delete_count + " 个，保留 " + p.keep_count + " 个");
      list.append(
        snapshotList("待删除", result.delete_snapshots, true),
        snapshotList("保留", result.keep_snapshots, false),
      );
      const apply = button("确认执行计划", () => {
        dialog.close();
        return queue(i.id, "storage-apply", { plan_id: p.id, plan_sha256: sha });
      });
      const reason = blocker(findInstance(i.id), "storage-apply");
      apply.disabled = !!reason;
      if (reason) controls.append(node("span", "small muted", reason));
      controls.append(apply);
    } catch (error) {
      if (dialog.dataset.plan === sha) text("storage-review-status", error.message);
    }
  }
  function renderPlans(i) {
    renderBackupCleanup(i);
    const rows = tasks.rows
      .filter(
        (t) =>
          t.request?.target === i?.id &&
          ["storage-plan", "cleanup-plan"].includes(t.request.action) &&
          t.state === "SUCCEEDED" &&
          t.result?.plan,
      )
      .map((t) => {
        const p = t.result.plan,
          row = node("div", "maintenance-row"),
          copy = node("div", "maintenance-copy");
        copy.append(
          node(
            "strong",
            "",
            t.request.action === "storage-plan"
              ? `删除 ${p.delete_count ?? p.delete_snapshots.length} 个旧恢复点，保留 ${p.keep_count ?? p.keep_snapshots.length} 个`
              : `删除 ${p.paths.length} 处本地数据，约 ${(p.bytes / 1048576).toFixed(1)} MiB`,
          ),
          node("span", "small muted", time(p.at)),
        );
        if (t.request.action === "storage-plan" && !Array.isArray(p.delete_snapshots)) {
          row.append(copy, button("核对回收清单", () => reviewStoragePlan(i, t)));
          return row;
        }
        const details = node("details", "task-detail"),
          list = node(
            "pre",
            "",
            (p.delete_snapshots || p.paths).join("\n") || "没有需要删除的数据",
          );
        details.append(node("summary", "", "核对待删除内容"), list);
        copy.append(details);
        row.append(
          copy,
          taskButton(
            "确认执行计划",
            i.id,
            t.request.action === "storage-plan"
              ? "storage-apply"
              : "cleanup-apply",
            { plan_id: p.id, plan_sha256: t.result.plan_sha256 },
          ),
        );
        return row;
      });
    replaceContent(
      $("cleanup-plans"),
      rows.length ? rows : [node("p", "empty-state", "生成计划不会删除数据。")],
    );
  }
  function renderBackupCleanup(i) {
    const report = i?.agent?.backup_cleanup;
    const rows = [];
    if (!report) {
      rows.push(node("p", "empty-state", "尚无自动回收报告；旧版实例需升级后才能上报。"));
    } else {
      const stale = !i.agent_fresh || !Number.isFinite(Date.parse(report.checked_at)) || Date.now() - Date.parse(report.checked_at) > 120000;
      rows.push(node("p", "small muted", `上次检查：${time(report.checked_at)}${stale ? " · 报告已过期，当前回收状态未知" : ""}`));
      if (report.state === "BUSY") rows.push(node("p", "small muted", "实例正在执行任务，结束后自动检查临时文件。"));
      if (report.error) rows.push(node("p", "target-error", report.error));
      const labels = {RUNNING: "执行中", RETRY_PENDING: "暂时保留", CLEANUP_PENDING: "等待回收", CLEANED: "已回收", UNTRACKED: "需要核实"};
      for (const item of report.items || []) {
        const row = node("div", "maintenance-row"), copy = node("div", "maintenance-copy");
        copy.append(node("strong", "", `${item.operation_id ? "交接备份" : "定时或手动备份"} · ${labels[item.state] || "未知状态"}`));
        if (item.operation_id) copy.append(node("span", "small muted", item.operation_id));
        if (item.reason) copy.append(node("span", "small muted", item.reason));
        if (item.state === "RETRY_PENDING" && !item.operation_id && item.retry_until) copy.append(node("span", "small muted", `保留至 ${time(item.retry_until)}；重试不会延长保留期。`));
        if (item.error) copy.append(node("p", "target-error", item.error + (item.state === "CLEANUP_PENDING" ? "。排除占用或权限问题后，实例会自动重试回收。" : "")));
        row.append(copy); rows.push(row);
      }
      if (!report.items?.length && report.state === "OK") rows.push(node("p", "small muted", "没有已登记的备份临时文件需要回收。"));
      if (report.omitted > 0) rows.push(node("p", "small muted", `另有 ${report.omitted} 条记录保存在实例本地；此处优先显示待处理记录。`));
    }
    replaceContent($("backup-cleanup"), rows);
  }
  function renderTakeoverPoints() {
    const select = $("takeover-point");
    select.replaceChildren(
      ...points.rows.map((p) => {
        const o = node("option", "", time(p.data_time) + " · " + p.snapshot_id.slice(0, 12));
        o.value = p.snapshot_id;
        return o;
      }),
    );
    $("takeover-more").hidden = !points.more;
  }
  async function openTakeover() {
    if (points.request) await points.request;
    else if (!points.checkedAt || points.error || (!points.offset && Date.now() - points.checkedAt >= 30000))
      await load(true, false, points);
    if ($("takeover-dialog").open || loginExpired) return;
    if (points.error) {
      notice(points.error, true);
      return;
    }
    takeoverContext = expectedState();
    const candidates = snapshot.instances.filter(
      (i) =>
        i.id !== snapshot.control.owner &&
        i.agent?.management_protocol === 1 &&
        !blocker(i, "force-takeover"),
    );
    $("takeover-target").replaceChildren(
      ...candidates.map((i) => {
        const o = node("option", "", instanceLabel(i));
        o.value = i.id;
        return o;
      }),
    );
    renderTakeoverPoints();
    text("takeover-page-error", "");
    $("takeover-note").value = "";
    $("takeover-confirm").value = "";
    $("takeover-loss").checked = false;
    $("takeover-route").checked = false;
    text(
      "takeover-error",
      candidates.length
        ? points.rows.length
          ? ""
          : "没有可用恢复点，无法接管。"
        : "没有支持强制接管且报告有效的备用实例。请先升级并启动新实例轮询。",
    );
    $("takeover-submit").disabled =
      !candidates.length || !points.rows.length;
    renderIsolation();
    pointNote();
    $("takeover-dialog").showModal();
  }
  function renderIsolation() {
    const c = snapshot.control,
      target = $("takeover-target").value;
    const ids = [
      ...new Set(
        [c.owner, c.operation?.source, c.operation?.target].filter(
          (id) => id && id !== target,
        ),
      ),
    ];
    $("takeover-isolated").replaceChildren(
      ...ids.map((id) => {
        const label = node("label", "inline-check"),
          check = node("input");
        check.type = "checkbox";
        check.value = id;
        check.required = true;
        label.append(
          check,
          node("span", "", instanceLabel(findInstance(id) || { id })),
        );
        return label;
      }),
    );
  }
  function pointNote() {
    const p = points.rows.find(
      (p) => p.snapshot_id === $("takeover-point").value,
    );
    text(
      "takeover-point-note",
      p
        ? `恢复至 ${time(p.data_time)}。之后的数据可能丢失；${p.consistency === "globally-quiesced" ? "此点已冻结所有数据库。" : "此点是在线备份，Matrix 与桥的取样时刻可能不同。"}`
        : "请选择恢复点。",
    );
  }
  $("takeover-form").onsubmit = async (event) => {
    event.preventDefault();
    const target = $("takeover-target").value,
      p = points.rows.find(
        (p) => p.snapshot_id === $("takeover-point").value,
      ),
      checks = [...$("takeover-isolated").querySelectorAll("input")];
    if (
      !sameState(takeoverContext) ||
      !p ||
      $("takeover-confirm").value !== "强制接管" ||
      !$("takeover-loss").checked ||
      !$("takeover-route").checked ||
      checks.some((x) => !x.checked) ||
      !checks.length ||
      $("takeover-note").value.trim().length < 3
    ) {
      text(
        "takeover-error",
        "请完成隔离与数据损失确认；状态若已变化，请关闭后重新打开。 ",
      );
      return;
    }
    const parameters = {
      snapshot_id: p.snapshot_id,
      point_sha256: p.point_sha256,
      isolated_instances: checks.map((x) => x.value),
      isolation_method: $("takeover-method").value,
      note: $("takeover-note").value.trim(),
      accept_data_loss: true,
    };
    $("takeover-dialog").close();
    await queue(target, "force-takeover", parameters, false);
    navigate("switch");
  };
  for (const b of document.querySelectorAll("[data-maint-tab]")) {
    b.onclick = () => selectTab(b.dataset.maintTab);
    b.onkeydown = (e) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const tabs = [...document.querySelectorAll("[data-maint-tab]")],
        at = tabs.indexOf(b);
      const next =
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? tabs.length - 1
            : (at + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) %
              tabs.length;
      selectTab(tabs[next].dataset.maintTab);
      tabs[next].focus();
    };
  }
  for (const b of document.querySelectorAll("[data-maint-action]"))
    b.onclick = () => queue(selected()?.id, b.dataset.maintAction, {});
  $("backup-now").onclick = () =>
    queue(selected()?.id, "backup-now", { full: $("backup-full").checked });
  $("storage-plan").onclick = () =>
    queue(selected()?.id, "storage-plan", {
      keep_last: Number($("keep-last").value),
      keep_days: Number($("keep-days").value),
    });
  function runtimeAction(action, permission) {
    const version = $("runtime-release").value;
    const allowed = (i) => selected()?.id === i.id &&
      version === $("runtime-release").value && runtimeStep(i, version)[permission];
    if (selected() && allowed(selected())) openAction(action, allowed);
    else renderVersions();
  }
  $("runtime-stop").onclick = () => runtimeAction("fence-local", "stop");
  $("runtime-resume").onclick = () => runtimeAction("resume-local", "resume");
  $("runtime-tasks").onclick = () => {
    selectTab("tasks");
    $("tab-tasks").focus();
  };
  for (const panel of imagePanels) {
    const key = panel.key;
    $(key+"-refresh").onclick = () => loadImages(panel,true);
    $(key+"-release").onchange = () => renderImage(panel,selected());
    $(key+"-upgrade").onclick = () => {
      if (!$(key+"-upgrade").disabled)
        return queue(selected()?.id, panel.action, imageParameters(panel,selected()));
    };
    $(key+"-tasks").onclick = $("runtime-tasks").onclick;
  }
  $("runtime-release").onchange = () => renderVersions();
  $("runtime-upgrade").onclick = () => {
    const r = releases.find((r) => r.version === $("runtime-release").value);
    if (r)
      return queue(selected()?.id, "upgrade-runtime", {
        version: r.version,
        manifest_sha256: r.manifest_sha256,
      });
  };
  $("delivery-confirm").onclick = () =>
    queue(selected()?.id, "confirm-delivery", {
      note: "both-directions-received",
    });
  $("release-refresh").onclick = () => loadReleases(true);
  $("catalog-refresh").onclick = () => load(true, false, points);
  $("catalog-more").onclick = () => load(true, true, points);
  $("tasks-refresh").onclick = $("storage-refresh").onclick = () => load(true, false, tasks);
  $("tasks-more").onclick = $("storage-more").onclick = () => load(true, true, tasks);
  $("takeover-more").onclick = async () => {
    if (points.request) return;
    await load(true, true, points);
    if (!$("takeover-dialog").open) return;
    text("takeover-page-error", points.error);
    if (points.error) return;
    const selected = $("takeover-point").value;
    renderTakeoverPoints();
    if (selected) $("takeover-point").value = selected;
    pointNote();
  };
  $("force-open").onclick = openTakeover;
  $("takeover-target").onchange = renderIsolation;
  $("takeover-point").onchange = pointNote;
  render();
  if (location.protocol === "https:") load();
  return {
    render,
    load,
    queue,
    openTakeover,
    selectTab,
    openTasks,
    preflightObservation,
    preflightBlocker: (i) => blocker(i, "preflight"),
  };
})();
