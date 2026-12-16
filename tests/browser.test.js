import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { parseHTML } from "linkedom";

const html = readFileSync(
  new URL("../web/index.html", import.meta.url),
  "utf8",
);
const script = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
const evaluate = (context, script) => vm.runInContext(script, context);
const clone = (data) => JSON.parse(JSON.stringify(data));

function browser(fetch = async () => Response.json({}), saved = null) {
  const { document, HTMLElement } = parseHTML(html);
  let activeElement = document.body;
  // Linkedom implements parsing and DOM trees, but not browser focus/dialogs or
  // the select value setter. Only these platform primitives need a small shim.
  Object.defineProperty(document, "activeElement", {
    get: () => activeElement,
  });
  HTMLElement.prototype.focus = function () {
    activeElement = this;
  };
  HTMLElement.prototype.scrollIntoView = () => {};
  for (const node of document.querySelectorAll("dialog")) {
    node.showModal = () => {
      node.open = true;
    };
    node.close = () => {
      node.open = false;
    };
  }
  for (const node of document.querySelectorAll("select")) {
    Object.defineProperty(node, "value", {
      get() {
        return (
          this.querySelector("option[selected]")?.value ||
          this.querySelector("option")?.value ||
          ""
        );
      },
      set(value) {
        for (const option of this.querySelectorAll("option")) {
          if (option.value === value) option.setAttribute("selected", "");
          else option.removeAttribute("selected");
        }
      },
    });
  }
  const location = { protocol: "file:", origin: "null", hash: "" };
  const storage = new Map(
    saved ? [["matrix-admin-v1:null", JSON.stringify(saved)]] : [],
  );
  const context = vm.createContext({
    document,
    location,
    crypto,
    AbortSignal,
    fetch,
    console,
    history: {
      replaceState(_state, _title, url) {
        location.hash = url;
      },
    },
    window: { addEventListener() {} },
    confirm: () => true,
    localStorage: {
      getItem: (key) => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
    },
    setInterval() {
      throw Error("file pages must not poll authenticated API");
    },
  });
  vm.runInContext(
    readFileSync(new URL("../web/handover.js", import.meta.url), "utf8"),
    context,
  );
  vm.runInContext(script, context);
  return context;
}
function fixture() {
  const now = new Date().toISOString();
  const make = (id, name, serving) => ({
    id,
    info: { name, public_ip: id === "node-a" ? "192.0.2.10" : "192.0.2.20" },
    info_etag: id + "-etag",
    report_fresh: true,
    agent_fresh: true,
    report: { reported_at: now, serving, bound_epoch: serving ? 1 : 0 },
    agent: {
      reported_at: now,
      handover_receipt_schema: 2,
      software: { version: "0.2.1" },
      preflight: {ready:true,handover_receipt_schema:2,epoch:1,checked_at:now},
      host: { hostname: name },
    },
    pending: null,
    result: null,
  });
  const a = make("node-a", "主实例", true),
    b = make("node-b", "备用实例", false);
  a.agent.backup_observation = {
    data_time: now,
    verified_at: now,
    snapshot_id: "a".repeat(64),
    verification: "database-tree",
    database_startup_verified: false,
    telegram_included: true,
    media_included: false,
    consistency: "independent-online-snapshots",
  };
  return {
    at: now,
    control: {
      schema: 1,
      cluster_id: "test-cluster",
      revision: 4,
      epoch: 1,
      owner: a.id,
      phase: "ONLINE",
    },
    instances: [a, b],
    capabilities: { planned_handover: true, dns: false },
  };
}
function setSnapshot(c, state = fixture()) {
  c.testState = clone(state);
  evaluate(
    c,
    'snapshot=testState;statusFetchedAt=Date.now();statusError="";render()',
  );
}
function review(c) {
  evaluate(
    c,
    'switchTarget="node-b";startReview();$("route").checked=true;$("switch-confirm").value="确认";updateSwitchSubmit()',
  );
}

test("browser API uses the same-origin Access session without a bearer token", async () => {
  let captured;
  const c = browser(async (path, options) => {
    captured = { path, options };
    return Response.json({ ok: true });
  });
  await evaluate(c, "api('/api/status')");
  assert.equal(captured.options.credentials, "same-origin");
  assert.equal(captured.options.redirect, "manual");
  assert.equal(captured.options.cache, "no-store");
  assert.equal(captured.options.headers.Authorization, undefined);
});

test("expired Access login stops polling and never automatically replays a write", async () => {
  for (const response of [
    { type: "opaqueredirect", status: 0 },
    new Response("", { status: 401 }),
    new Response("", { status: 403 }),
  ]) {
    let calls = 0;
    const c = browser(async () => {
      calls++;
      return response;
    });
    await assert.rejects(
      evaluate(c, "api('/api/command','POST',{id:'original-command'})"),
      /重新登录/,
    );
    await evaluate(c, "refresh()");
    assert.equal(calls, 1);
    assert.equal(c.document.getElementById("login-link").hidden, false);
  }
});

test("overview separates backup file verification from a restore and startup test", () => {
  const c = browser();
  setSnapshot(c);
  assert.equal(
    c.document.getElementById("health-title").textContent,
    "当前服务正常",
  );
  assert.equal(
    c.document.getElementById("backup-verification").textContent,
    "快照文件清单已核对",
  );
  evaluate(c, "openBackup()");
  assert.match(
    c.document.getElementById("backup-detail").textContent,
    /未包含数据库启动校验/,
  );
  assert.match(
    c.document.getElementById("backup-detail").textContent,
    /未打包，继续使用原 S3/,
  );
  assert.equal(c.document.getElementById("page-tools").hidden, true);
});

test("backup details show logical size and a real zero increment without fetching data", () => {
  const c = browser(() => { throw Error("backup details must use the existing report"); });
  const state = fixture(), backup = state.instances[0].agent.backup_observation;
  backup.resumed = true;
  backup.configuration_packed_at = backup.data_time;
  backup.statistics = {
    schema: 1, snapshot_id: backup.snapshot_id,
    logical_bytes: 2 ** 40, added_packed_bytes: 0, duration_seconds: 72.5,
    started_at: "2026-01-01T00:00:00Z", finished_at: "2026-01-01T00:01:12.5Z",
    files_total: 1250, files_new: 0, files_changed: 0, files_unmodified: 1250,
  };
  setSnapshot(c, state);
  evaluate(c, "openBackup()");
  const detail = c.document.getElementById("backup-detail");
  assert.match(c.document.getElementById("backup-time").textContent, /续传上次采集的备份 · 数据截至/);
  const metrics = [...detail.querySelectorAll(".backup-statistics dd")].map((x) => x.textContent);
  assert.deepEqual(metrics, ["1 TiB", "0 B", "1 分钟 12 秒"]);
  assert.match(detail.textContent, /1,250 个（新增 0 · 修改 0 · 未变化 1,250）/);
  assert.match(detail.textContent, /配置打包.*沿用上次打包的配置/);
  assert.match(detail.textContent, /不代表仓库总占用/);
  assert.match(detail.textContent, /耗时仅含 restic 备份阶段/);
});

test("old or mismatched backup statistics stay unknown, never zero or from another snapshot", () => {
  for (const stats of [undefined, {schema: 2}, {schema: 1, snapshot_id: "b".repeat(64), logical_bytes: 123}]) {
    const c = browser(), state = fixture();
    state.instances[0].agent.backup_observation.statistics = stats;
    setSnapshot(c, state);
    evaluate(c, "openBackup()");
    const detail = c.document.getElementById("backup-detail");
    assert.deepEqual([...detail.querySelectorAll(".backup-statistics dd")].map((x) => x.textContent), ["未记录", "未记录", "未记录"]);
    assert.match(detail.textContent, /节点升级后/);
  }
});

test("backup metrics handle fractional duration, large units and invalid numeric reports", () => {
  const c = browser();
  for (const value of [null, undefined, "123", -1, Infinity, NaN, 2 ** 53]) {
    c.value = value;
    assert.equal(evaluate(c, "backupBytes(value)"), "未记录");
  }
  assert.equal(evaluate(c, "backupBytes(3.25 * 2 ** 30)"), "3.25 GiB");
  assert.equal(evaluate(c, "backupDuration(0.2)"), "不足 1 秒");
  assert.equal(evaluate(c, "backupDuration(3661)"), "1 小时 1 分钟 1 秒");
  assert.equal(evaluate(c, "backupDuration(null)"), "未记录");
});

test("stale report, wrong ownership and failed refresh cannot display a healthy service or enable a switch", async () => {
  const c = browser(async () => {
    throw new Error("network unavailable");
  });
  const state = fixture();
  state.instances[0].report.reported_at = "2020-01-01T00:00:00Z";
  setSnapshot(c, state);
  assert.notEqual(
    c.document.getElementById("health-title").textContent,
    "当前服务正常",
  );
  assert.match(evaluate(c, 'switchBlocker(findInstance("node-b"))'), /源实例/);
  setSnapshot(c);
  evaluate(c, "snapshot.instances[1].report.serving=true;render()");
  assert.match(
    c.document.getElementById("health-title").textContent,
    /归属不一致/,
  );
  setSnapshot(c);
  review(c);
  await evaluate(c, "refresh()");
  assert.match(
    c.document.getElementById("health-title").textContent,
    /无法确认/,
  );
  assert.equal(c.document.getElementById("switch-submit").disabled, true);
  assert.equal(evaluate(c, "snapshot.instances.length"), 2); // Preserve last observation, clearly marked stale.
});

test("switch wizard requires a target, route acknowledgement, typed confirmation and unchanged state", async () => {
  let writes = 0;
  const c = browser(async () => {
    writes++;
    return Response.json({});
  });
  setSnapshot(c);
  assert.equal(c.document.getElementById("switch-next").disabled, true);
  evaluate(c, 'switchTarget="node-b";startReview()');
  assert.equal(c.document.getElementById("switch-submit").disabled, true);
  evaluate(c, '$("switch-confirm").value="确认";updateSwitchSubmit()');
  assert.equal(c.document.getElementById("switch-submit").disabled, true);
  evaluate(c, '$("route").checked=true;updateSwitchSubmit()');
  assert.equal(c.document.getElementById("switch-submit").disabled, false);
  evaluate(c, "snapshot.control.revision++;renderSwitch()");
  assert.equal(c.document.getElementById("switch-submit").disabled, true);
  await evaluate(c, "submitSwitch()");
  assert.equal(writes, 0);
});

test("ended handovers default to target selection on every page load and remain inspectable", async (t) => {
  for (const outcome of ["completed", "aborted", "aborted-after-completion"]) {
    await t.test(outcome, async () => {
      const state = fixture(), writes = [];
      const completed = {
        id: "move-completed", mode: "planned", phase: "ONLINE",
        source: "node-b", target: "node-a", source_epoch: 0, next_epoch: 1,
      };
      const aborted = {
        id: "move-aborted", mode: "planned", phase: "ABORTED",
        source: "node-a", target: "node-b", source_epoch: 1, next_epoch: 2,
      };
      if (outcome !== "aborted") state.control.last_completed = completed;
      if (outcome !== "completed") state.control.last_aborted = aborted;
      const c = browser(async (path, options) => {
        if (options.method !== "GET") writes.push({ path, body: options.body });
        return Response.json(state);
      });
      setSnapshot(c, state);
      evaluate(c, 'navigate("switch")');
      const node = (id) => c.document.getElementById(id);
      assert.equal(node("switch-active").hidden, true);
      assert.equal(node("switch-wizard").hidden, false);
      assert.equal(node("handover-history").hidden, false);
      assert.match(node("handover-history-summary").textContent, outcome === "completed" ? /已完成/ : /已撤销/);
      // A second browser has no dismiss flag, yet still opens target selection.
      const reopened = browser();
      setSnapshot(reopened, state);
      evaluate(reopened, 'navigate("switch")');
      assert.equal(reopened.document.getElementById("switch-wizard").hidden, false);
      node("handover-history-open").click();
      assert.equal(node("switch-active").hidden, false);
      assert.equal(node("handover-new").hidden, false);
      // An earlier attempt must not supply the new target or acknowledgements.
      review(c);
      node("handover-new").click();
      assert.equal(node("switch-active").hidden, true);
      assert.equal(node("switch-wizard").hidden, false);
      assert.equal(node("switch-choose").hidden, false);
      assert.equal(node("switch-review").hidden, true);
      assert.equal(node("switch-next").disabled, true);
      assert.equal(node("route").checked, false);
      assert.equal(node("switch-confirm").value, "");
      assert.equal(c.document.activeElement.id, "switch-title");
      assert.deepEqual(clone(evaluate(c, "snapshot.control")), state.control);
      await evaluate(c, "refresh()");
      assert.equal(node("switch-wizard").hidden, false);
      const radio = c.document.querySelector('input[name="switch-target"][value="node-b"]');
      radio.checked = true;
      radio.onchange();
      node("switch-next").click();
      const newOperation = evaluate(c, "reviewContext.operation");
      assert.notEqual(newOperation, aborted.id);
      assert.notEqual(newOperation, completed.id);
      await evaluate(c, "refresh()");
      assert.equal(node("switch-review").hidden, false);
      assert.equal(node("switch-submit").disabled, true);
      assert.equal(writes.length, 0);
      // A new live operation always replaces the historical view and old review.
      state.control.phase = "REQUESTED";
      state.control.operation = { ...aborted, id: newOperation, phase: "REQUESTED" };
      await evaluate(c, "refresh()");
      assert.equal(node("switch-active").hidden, false);
      assert.equal(node("switch-wizard").hidden, true);
      assert.equal(node("handover-new").hidden, true);
      assert.equal(node("handover-history").hidden, true);
      assert.equal(evaluate(c, "reviewContext"), null);
    });
  }
});

test("stale history is inspectable without trapping selection, but active work cannot be dismissed", () => {
  const c = browser(), state = fixture();
  state.control.last_completed = {
    id: "move-completed", mode: "planned", phase: "ONLINE",
    source: "node-b", target: "node-a", source_epoch: 0, next_epoch: 1,
  };
  state.control.last_aborted = {
    id: "move-aborted", mode: "planned", phase: "ABORTED",
    source: "node-a", target: "node-b", source_epoch: 1, next_epoch: 2,
  };
  setSnapshot(c, state);
  evaluate(c, 'navigate("switch");statusFetchedAt=0;renderSwitch()');
  assert.equal(c.document.getElementById("switch-wizard").hidden, false);
  assert.equal(c.document.querySelector('input[name="switch-target"]').disabled, true);
  c.document.getElementById("handover-history-open").click();
  assert.equal(c.document.getElementById("switch-active").hidden, false);
  c.document.getElementById("handover-new").click();
  assert.equal(c.document.getElementById("switch-wizard").hidden, false);
  state.control.phase = "REQUESTED";
  state.control.operation = { ...state.control.last_aborted, id: "move-new", phase: "REQUESTED" };
  setSnapshot(c, state);
  c.document.getElementById("handover-new").click();
  assert.equal(c.document.getElementById("switch-active").hidden, false);
  assert.equal(c.document.getElementById("handover-new").hidden, true);
});

test("rollback work remains prominent until recovery finishes, then becomes history", () => {
  const c = browser(), state = fixture();
  state.control.last_aborted = {
    id: "move-aborted", mode: "planned", phase: "ABORTED",
    source: "node-a", target: "node-b", source_epoch: 1, next_epoch: 2,
  };
  const task = {
    request: { id: "task-rollback", parameters: { operation_id: "move-aborted" } },
    state: "RUNNING", stage: "wait-source-health",
  };
  state.instances[0].agent.handover_recovery = task;
  for (const stage of ["RUNNING", "FAILED", "INTERRUPTED", "CANCELLED"]) {
    task.state = stage;
    setSnapshot(c, state);
    assert.equal(c.document.getElementById("switch-active").hidden, false);
    assert.equal(c.document.getElementById("handover-history").hidden, true);
  }
  task.state = "SUCCEEDED";
  setSnapshot(c, state);
  assert.equal(c.document.getElementById("switch-wizard").hidden, false);
  assert.equal(c.document.getElementById("handover-history").hidden, false);
});

test("switch command carries exact state and uncertain delivery retries the identical command", async () => {
  const state = fixture(),
    writes = [];
  const c = browser(async (path, options) => {
    if (path === "/api/status") return Response.json(state);
    writes.push(JSON.parse(options.body));
    throw new Error("response lost");
  });
  setSnapshot(c, state);
  review(c);
  await evaluate(c, "submitSwitch()");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].target, "node-b");
  assert.equal(writes[0].source_epoch, 1);
  assert.equal(writes[0].bound_epoch, 0);
  assert.deepEqual(writes[0].expected, {
    revision: 4,
    epoch: 1,
    owner: "node-a",
    phase: "ONLINE",
  });
  assert.match(writes[0].operation_id, /^move-/);
  assert.equal(evaluate(c, "reviewContext"), null);
  assert.equal(c.document.getElementById("receipt").hidden, false);
  const retry = evaluate(c, "retryCommand()");
  assert.equal(writes.length, 1);
  evaluate(c, '$("confirm-accept").onclick()');
  await retry;
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0], writes[1]);
});

test("APPLIED does not mean a completed handover; completion requires matching operation, owner, epoch and fresh serving report", () => {
  const c = browser();
  setSnapshot(c);
  evaluate(
    c,
    'lastCommand=makeCommand(findInstance("node-b"),"handover-request",expectedState(),"move-test");snapshot.instances[1].pending=lastCommand;snapshot.instances[1].result={state:"APPLIED"};renderReceipt()',
  );
  assert.equal(
    c.document.getElementById("receipt-badge").textContent,
    "指令已处理",
  );
  evaluate(
    c,
    'snapshot.control={...snapshot.control,owner:"node-b",epoch:2,last_completed:{id:"move-test"}};snapshot.instances[1].report={...snapshot.instances[1].report,serving:true,bound_epoch:2};renderReceipt()',
  );
  assert.equal(
    c.document.getElementById("receipt-badge").textContent,
    "切换完成",
  );
  evaluate(c, "snapshot.instances[1].report_fresh=false;renderReceipt()");
  assert.notEqual(
    c.document.getElementById("receipt-badge").textContent,
    "切换完成",
  );
});

test("background refresh preserves edited machine identity and its original concurrency token", () => {
  const c = browser();
  setSnapshot(c);
  evaluate(
    c,
    'openInstance("node-a",true);$("instance-name").value="my edit";$("instance-name").oninput();snapshot.instances[0].info.name="remote edit";snapshot.instances[0].info_etag="new-etag";render()',
  );
  assert.equal(c.document.getElementById("instance-name").value, "my edit");
  assert.equal(evaluate(c, "infoETag"), "node-a-etag");
  evaluate(c, 'openInstance("node-b",true)');
  assert.equal(c.document.getElementById("instance-name").value, "备用实例");
  assert.equal(evaluate(c, "infoETag"), "node-b-etag");
});

test("instance names are rendered as text, never executable HTML", () => {
  const c = browser(),
    state = fixture();
  state.instances[0].info.name = "<img src=x onerror=alert(1)>";
  setSnapshot(c, state);
  assert.equal(c.document.querySelectorAll("#instances img").length, 0);
  assert.match(
    c.document.getElementById("instances").textContent,
    /<img src=x/,
  );
});

test("disabled DNS capability and claimed command cannot offer unsupported intervention", () => {
  const c = browser(),
    state = fixture();
  state.instances[0].pending = {
    id: "cmd-old",
    expires_at: "2020-01-01T00:00:00Z",
  };
  state.instances[0].result = { state: "CLAIMED" };
  setSnapshot(c, state);
  assert.equal(c.document.getElementById("dns-open").disabled, true);
  assert.equal(c.document.getElementById("abandon").disabled, true);
  assert.match(
    c.document.getElementById("abandon-description").textContent,
    /已被认领/,
  );
});

test("operation confirmation is bound to the reviewed machine and authority", async () => {
  let writes = 0;
  const c = browser(async () => {
    writes++;
    return Response.json({});
  });
  setSnapshot(c);
  evaluate(
    c,
    'openAction("fence-local");$("action-confirm").value="确认";snapshot.control.revision++',
  );
  await evaluate(c, "submitAction()");
  assert.equal(writes, 0);
  assert.match(
    c.document.getElementById("action-error").textContent,
    /状态已变化/,
  );
});

test("loading a saved command offers inspection, but never submits it automatically", () => {
  let calls = 0;
  const c = browser(
    async () => {
      calls++;
      return Response.json({});
    },
    {
      schema: 1,
      id: "cmd-saved",
      action: "probe",
      target: "node-a",
      expires_at: "2020-01-01T00:00:00Z",
    },
  );
  setSnapshot(c);
  assert.equal(calls, 0);
  assert.equal(c.document.getElementById("receipt").hidden, false);
  assert.equal(c.document.getElementById("retry").disabled, true);
});

test("a target IP change invalidates the route acknowledgement", () => {
  const c = browser();
  setSnapshot(c);
  review(c);
  evaluate(
    c,
    'snapshot.instances[1].info.public_ip="192.0.2.21";renderSwitch()',
  );
  assert.equal(c.document.getElementById("switch-submit").disabled, true);
  assert.match(
    c.document.getElementById("review-error").textContent,
    /重新核对/,
  );
});

test("single-instance cluster explains how to prepare a standby without offering a self-switch", () => {
  const c = browser(),
    state = fixture();
  state.instances.pop();
  setSnapshot(c, state);
  evaluate(c, 'navigate("switch")');
  assert.match(
    c.document.getElementById("switch-targets").textContent,
    /还没有备用实例/,
  );
  assert.equal(c.document.getElementById("switch-next").disabled, true);
});

test("losing Access during a write immediately marks the previous observation stale", async () => {
  const c = browser(async () => new Response("", { status: 401 }));
  setSnapshot(c);
  await assert.rejects(
    evaluate(c, 'api("/api/command","POST",{id:"original"})'),
    /重新登录/,
  );
  assert.match(
    c.document.getElementById("health-title").textContent,
    /无法确认/,
  );
  assert.equal(c.document.getElementById("dns-open").disabled, true);
});

test("demo playback is isolated from the live wizard and does not call any API", () => {
  let calls = 0;
  const c = browser(async () => {
    calls++;
    return Response.json({});
  });
  setSnapshot(c);
  evaluate(
    c,
    'navigate("switch");$("handover-demo-open").onclick();$("handover-demo-phase").value="SNAPSHOTTING";$("handover-demo-phase").onchange()',
  );
  assert.equal(c.document.getElementById("switch-wizard").hidden, true);
  assert.equal(
    c.document.querySelector("#handover-demo-view .handover-scene").dataset
      .flow,
    "upload",
  );
  assert.equal(calls, 0);
  evaluate(c, '$("handover-demo-close").onclick()');
  assert.equal(c.document.getElementById("switch-wizard").hidden, false);
});

test("identical status polls preserve topology nodes and animations", () => {
  const c = browser(),
    s = fixture();
  s.control.phase = "SNAPSHOTTING";
  s.control.operation = {
    id: "move-test",
    mode: "planned",
    source: "node-a",
    target: "node-b",
    source_epoch: 1,
    next_epoch: 2,
    phase: "SNAPSHOTTING",
  };
  s.instances[0].report.serving = false;
  setSnapshot(c, s);
  const before = c.document.querySelector(
    "#handover-live-view .ownership-marker",
  );
  evaluate(c, "render()");
  assert.equal(
    c.document.querySelector("#handover-live-view .ownership-marker"),
    before,
  );
  assert.equal(
    c.document.querySelectorAll("#handover-live-view .handover-stages li")
      .length,
    7,
  );
});

test("confirmation can be cancelled without submitting and retains protected focus", async () => {
  let writes = 0;
  const c = browser(async () => {
    writes++;
    return Response.json({});
  });
  setSnapshot(c);
  evaluate(c, 'lastCommand=makeCommand(findInstance("node-a"),"probe")');
  const pending = evaluate(c, "retryCommand()");
  assert.equal(c.document.getElementById("confirm-dialog").open, true);
  assert.equal(c.document.activeElement.id, "confirm-cancel");
  evaluate(c, '$("confirm-cancel").onclick()');
  await pending;
  assert.equal(writes, 0);
  assert.equal(c.document.getElementById("confirm-dialog").open, false);
});

test("connection check sends only a probe while service interventions still require confirmation", async () => {
  const writes = [],
    state = fixture();
  const c = browser(async (path, options) => {
    if (path === "/api/status") return Response.json(state);
    writes.push(JSON.parse(options.body));
    return Response.json({ submitted: true });
  });
  setSnapshot(c);
  await evaluate(c, 'document.querySelector("[data-action=probe]").onclick()');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].action, "probe");
  assert.equal(writes[0].target, "node-a");
  evaluate(c, 'document.querySelector("[data-action=fence-local]").onclick()');
  assert.equal(c.document.getElementById("action-dialog").open, true);
  assert.equal(c.document.getElementById("action-submit").disabled, true);
  assert.equal(writes.length, 1);
});

test("empty clusters explain setup instead of inventing an expired report or completed release", () => {
  const c = browser(),
    state = fixture();
  state.instances = [];
  state.control.owner = "";
  setSnapshot(c, state);
  assert.equal(
    c.document.getElementById("health-title").textContent,
    "等待实例接入",
  );
  assert.equal(
    c.document.getElementById("owner-name").textContent,
    "暂无服务归属",
  );
  assert.equal(c.document.getElementById("switch-next").disabled, true);
});

test("skip navigation keeps the selected page and focuses main content", () => {
  const c = browser();
  evaluate(
    c,
    'navigate("tools");$("skip-content").onclick({preventDefault(){}})',
  );
  assert.equal(c.document.getElementById("page-tools").hidden, false);
  assert.equal(c.document.activeElement.id, "main-content");
  assert.equal(c.location.hash, "#tools");
});

test('automatic public address is displayed while an explicit override wins',()=>{
 const ctx=browser(),data=fixture();delete data.instances[0].info.public_ip;data.instances[0].agent.public_address={ip:'198.51.100.10'};
 ctx.data=data;assert.equal(evaluate(ctx,'publicIP(data.instances[0])'),'198.51.100.10');data.instances[0].info.public_ip='203.0.113.10';assert.equal(evaluate(ctx,'publicIP(data.instances[0])'),'203.0.113.10');
});
test('maintenance shows unsupported nodes instead of pretending remote upgrade exists',()=>{
 const ctx=browser();ctx.data=fixture();evaluate(ctx,'snapshot=data;');
 vm.runInContext(readFileSync(new URL('../web/management.js',import.meta.url),'utf8'),ctx);
 assert.match(ctx.document.getElementById('management-capability').textContent,/先由 Agent 升级/);
 assert.equal(ctx.document.getElementById('runtime-upgrade').disabled,true);
});
test('backup scratch cleanup shows retention, blocked deletion, stale and missing reports', () => {
  const ctx = browser(), data = fixture();
  setSnapshot(ctx, data);
  vm.runInContext(readFileSync(new URL('../web/management.js', import.meta.url), 'utf8'), ctx);
  evaluate(ctx, 'window.Management.selectTab("storage")');
  const view = ctx.document.getElementById('backup-cleanup');
  assert.match(view.textContent, /尚无自动回收报告/);
  data.instances[0].agent.backup_cleanup = {
    checked_at: new Date().toISOString(), state: 'BLOCKED', items: [
      {state:'RETRY_PENDING', retry_until:new Date(Date.now()+86400000).toISOString(), reason:'保留供重试，到期自动回收'},
      {state:'CLEANUP_PENDING', operation_id:'move-fixture', error:'进程仍使用临时数据'},
    ],
  };
  setSnapshot(ctx, data);
  evaluate(ctx, 'window.Management.render()');
  assert.match(view.textContent, /重试不会延长保留期/);
  assert.match(view.textContent, /move-fixture/);
  assert.match(view.textContent, /进程仍使用临时数据/);
  assert.match(view.textContent, /自动重试回收/);
  data.instances[0].agent.backup_cleanup.checked_at = '2020-01-01T00:00:00Z';
  setSnapshot(ctx, data);
  evaluate(ctx, 'window.Management.render()');
  assert.match(view.textContent, /报告已过期/);
});
test('merely viewing runtime versions never submits an upgrade command',async()=>{
 const calls=[];const data=fixture();for(const i of data.instances){i.agent.management_protocol=1;i.agent.actions=['upgrade-runtime'];i.report.blocked=!i.report.serving;}
 const ctx=browser(async(path)=>{calls.push(path);return Response.json(path==='/api/status'?data:path==='/api/releases'?{releases:[{version:'0.3.0',manifest_sha256:'a'.repeat(64)}]}:{points:[],tasks:[]});});
 vm.runInContext(readFileSync(new URL('../web/management.js',import.meta.url),'utf8'),ctx);
 await evaluate(ctx,'refresh()');evaluate(ctx,'window.Management.selectTab("updates")');await new Promise(r=>setImmediate(r));
 assert(calls.includes('/api/releases'));assert(!calls.some(x=>x==='/api/command'));
 assert.equal(ctx.document.getElementById('runtime-upgrade').disabled,true,'online owner must first be fenced');
});

async function switchBrowser(state, tasks = [], catalogError = false) {
  const calls = [];
  const c = browser(async (path) => {
    calls.push(path);
    if (catalogError) return Response.json({ error: "Storage unavailable" }, { status: 503 });
    return Response.json({ points: [], tasks });
  });
  for (const i of state.instances) {
    i.agent.management_protocol = 1;
    i.agent.actions = ["preflight"];
  }
  setSnapshot(c, state);
  vm.runInContext(readFileSync(new URL("../web/management.js", import.meta.url), "utf8"), c);
  evaluate(c, 'navigate("switch")');
  await new Promise((r) => setImmediate(r));
  return { c, calls, card: c.document.querySelector(".target-option") };
}
const preflightTask = (state, error = "") => ({
  request: { id: "task-preflight", target: "node-b", action: "preflight" },
  state,
  stage: "check-backup-storage",
  updated_at: new Date().toISOString(),
  error,
});

test("switch cards distinguish missing, expired, changed-epoch and invalid preflight reports", async () => {
  for (const [pre, label, reason] of [
    [undefined, "预检未就绪", /尚无预检通过记录/],
    [{ ready: false }, "预检未就绪", /尚未上报预检通过结果/],
    [{ ready: true, epoch: 1, checked_at: new Date(Date.now() - 660000).toISOString() }, "预检已过期", /10 分钟/],
    [{ ready: true, epoch: 0, checked_at: new Date().toISOString() }, "预检已失效", /归属代数已变化/],
    [{ ready: true, epoch: 1, checked_at: "invalid" }, "预检时间异常", /检查实例时钟/],
    [{ ready: true, epoch: 1, checked_at: new Date(Date.now() + 600000).toISOString() }, "预检时间异常", /检查实例时钟/],
  ]) {
    const state = fixture();
    state.instances[1].agent.preflight = pre;
    const { c, card, calls } = await switchBrowser(state);
    assert.equal(card.querySelector(".badge").textContent, label);
    assert.match(card.querySelector(".target-reason").textContent, reason);
    assert.equal(card.querySelector("input").disabled, true);
    assert.match(card.textContent, /执行切换预检/);
    assert.match(c.document.getElementById("switch-blocker").textContent, /暂无可切换的目标/);
    assert.deepEqual(calls, ["/api/catalog?offset=0&scope=tasks&limit=20"], "switching only reads task history");
  }
});

test("failed preflight exposes its stage and literal error, and opens the target's task history", async () => {
  const state = fixture();
  state.instances[1].agent.preflight = { ready: false };
  const error = 'insufficient disk space: need 4 GiB, available 1 GiB <script>alert(1)</script>';
  const { c, card } = await switchBrowser(state, [preflightTask("FAILED", error)]);
  assert.equal(card.querySelector(".badge").textContent, "预检失败");
  assert.match(card.querySelector(".target-reason").textContent, /检查备份可读性与容量/);
  assert.equal(card.querySelector(".target-error").textContent, error);
  assert.equal(card.querySelector("script"), null);
  assert.equal(card.querySelector("label button"), null, "actions are outside the radio label");
  card.querySelector('[data-focus-key="node-b-tasks"]').onclick();
  assert.equal(c.document.getElementById("page-tools").hidden, false);
  assert.equal(c.document.getElementById("target").value, "node-b");
  assert.equal(c.document.getElementById("panel-tasks").hidden, false);
  assert.match(c.document.getElementById("task-history").textContent, /insufficient disk space/);
});

test("a lock conflict in switch history does not suggest a preflight for upgrades", async () => {
  const state = fixture(), error = "operation already running: /opt/matrix/agent/operation.lock: resource temporarily unavailable";
  state.instances[1].agent.preflight = {ready: false};
  const {c,card} = await switchBrowser(state, [preflightTask("FAILED",error)]);
  card.querySelector('[data-focus-key="node-b-tasks"]').onclick();
  const history = c.document.getElementById("task-history");
  assert.match(history.textContent,/升级运行程序无需切换预检/);
  assert.equal(history.querySelector(".task-error").textContent,error);
});

test("running preflight shows progress without offering a duplicate preflight", async () => {
  const state = fixture();
  state.instances[1].agent.preflight = { ready: false };
  state.instances[1].agent.active_tasks = [{ id: "task-preflight", action: "preflight", state: "RUNNING", stage: "pull-pinned-images", updated_at: new Date().toISOString() }];
  const { card } = await switchBrowser(state);
  assert.equal(card.querySelector(".badge").textContent, "预检进行中");
  assert.match(card.textContent, /准备固定版本镜像/);
  assert.equal(card.querySelector('[data-focus-key="node-b-preflight"]'), null);
  assert.equal(card.querySelector("input").disabled, true);
});

test("task success alone never unlocks switching, but a new valid report supersedes old errors", async () => {
  const state = fixture();
  state.instances[1].agent.preflight = { ready: false };
  const { c, card } = await switchBrowser(state, [preflightTask("SUCCEEDED")]);
  assert.equal(card.querySelector(".badge").textContent, "等待预检报告");
  assert.equal(card.querySelector("input").disabled, true);
  setSnapshot(c, fixture());
  assert.equal(c.document.querySelector(".target-option input").disabled, false);

  for (const oldState of ["FAILED", "RUNNING"]) {
    const old = preflightTask(oldState, "Old failure");
    old.updated_at = new Date(Date.now() - 60000).toISOString();
    const current = await switchBrowser(fixture(), [old]);
    assert.equal(current.card.querySelector(".badge").textContent, "可作为目标");
    assert.equal(current.card.querySelector("input").disabled, false);
    assert.equal(current.card.querySelector(".target-error"), null);
  }
});

test("unreadable task history is acknowledged without claiming the instance never ran preflight", async () => {
  const state = fixture();
  state.instances[1].agent.preflight = { ready: false };
  const { card } = await switchBrowser(state, [], true);
  assert.match(card.textContent, /任务记录暂时无法读取/);
  assert.match(card.textContent, /无法确认具体失败原因/);
  assert.equal(card.querySelector("input").disabled, true);
});

test("source or target report failures do not suggest preflight as the remedy", async () => {
  for (const index of [0, 1]) {
    const state = fixture();
    state.instances[index].report_fresh = false;
    const { card } = await switchBrowser(state);
    assert.equal(card.querySelector(".badge").textContent, index === 0 ? "源实例未就绪" : "实例报告过期");
    assert.equal(card.querySelector('[data-focus-key="node-b-preflight"]'), null);
    assert.equal(card.querySelector("input").disabled, true);
  }
});

test("switch explains incompatible source and target before offering handover",async()=>{
 for(const i of [0,1]){
  const state=fixture();delete state.instances[i].agent.handover_receipt_schema;
  const {card}=await switchBrowser(state);
  assert.equal(card.querySelector(".badge").textContent,"需要升级");
  assert.match(card.querySelector(".target-reason").textContent,/源实例和目标实例/);
  assert.equal(card.querySelector("input").disabled,true);
 }
 const state=fixture();delete state.instances[1].agent.preflight.handover_receipt_schema;
 const {card}=await switchBrowser(state);
 assert.equal(card.querySelector(".badge").textContent,"预检已失效");
 assert.match(card.querySelector(".target-reason").textContent,/旧版交接流程/);
});

test("handover recovery actions are visible and use the source identity", () => {
  const c = browser(),
    s = fixture();
  const op = {
    id: "move-test",
    mode: "planned",
    source: "node-a",
    target: "node-b",
    source_epoch: 1,
    next_epoch: 2,
    phase: "SNAPSHOTTING",
  };
  s.control.phase = "SNAPSHOTTING";
  s.control.operation = op;
  s.instances[0].report.serving = false;
  s.instances[0].report.final_backup = op;
  s.instances[0].agent.handover_abort = true;
  s.instances[0].agent.worker_errors = {
    final: {
      operation_id: op.id,
      step: "backup",
      kind: "interrupted",
      error: "context canceled",
      first_failure: {
        step: "stage-backup",
        error: "unsupported configuration path: database/archive/001.log",
        log: "command-fixture.log",
      },
    },
  };
  setSnapshot(c, s);
  const root = c.document.getElementById("switch-active");
  assert.match(root.textContent, /归属尚未释放/);
  assert.match(root.textContent, /database\/archive\/001.log/);
  assert.match(root.textContent, /原始错误已保留/);
  const rollback = root.querySelector('[data-intervention="source-resume"]');
  assert(rollback);
  assert.equal(rollback.disabled, false);
  rollback.onclick();
  assert.equal(evaluate(c, "actionContext.target"), "node-a");
  assert.equal(c.document.getElementById("action-dialog").open, true);
  s.control.phase = "RELEASED";
  s.control.owner = "";
  setSnapshot(c, s);
  assert.equal(root.querySelector('[data-intervention="source-resume"]'), null);
  assert.match(root.textContent, /不能直接恢复旧机/);
});

test("new handover explains a paused source or target and unpauses the correct instance", () => {
  for (const index of [0, 1]) {
    const c = browser(), s = fixture(), calls = [];
    c.window.Management = {load() {}, render() {}, queue: (...args) => calls.push(args)};
    const i = s.instances[index];
    Object.assign(i.agent, {handover_paused: {at: s.at}, management_protocol: 1, actions: ["handover-continue"]});
    setSnapshot(c, s);
    const row = c.document.querySelector(".target-option");
    assert.match(row.textContent, index === 0 ? /源实例已暂停切换/ : /目标实例已暂停切换/);
    assert.equal(row.querySelector("input").disabled, true);
    const resume = row.querySelector("button");
    assert.equal(resume.textContent, "解除暂停");
    assert.equal(resume.disabled, false);
    resume.onclick();
    assert.deepEqual(calls, [[i.id, "handover-continue"]]);
  }
});

test("takeover retains loaded recovery points and commits each successful page once", async () => {
  const offsets = [], data = fixture();
  const points = Array.from({ length: 301 }, (_, i) => ({
    snapshot_id: String(i + 1).padStart(64, "0"),
    point_sha256: "a".repeat(64),
    data_time: new Date(Date.now() - i * 900000).toISOString(),
  }));
  let fail = true;
  const c = browser(async (path) => {
    const params = new URL(path, "https://admin.example").searchParams;
    assert.equal(params.get("scope"), "points");
    const offset = Number(params.get("offset")), limit = Number(params.get("limit"));
    assert.equal(limit, 20);
    offsets.push(offset);
    if (offset === 200 && fail) {
      fail = false;
      return Response.json({ error: "稍后重试" }, { status: 503 });
    }
    return Response.json({
      points: points.slice(offset, offset + limit),
      points_truncated: offset + limit < points.length,
    });
  });
  for (const i of data.instances) {
    i.agent.management_protocol = 1;
    i.agent.actions = ["force-takeover"];
    i.report.blocked = !i.report.serving;
  }
  setSnapshot(c, data);
  vm.runInContext(readFileSync(new URL("../web/management.js", import.meta.url), "utf8"), c);
  const get = (id) => c.document.getElementById(id);
  await c.window.Management.load(true);
  await Promise.all([get("catalog-more").onclick(), get("catalog-more").onclick()]);
  for (let i = 2; i < 10; i++) await get("catalog-more").onclick();
  await c.window.Management.openTakeover();
  const select = get("takeover-point"), more = get("takeover-more");
  assert.equal(select.children.length, 200);
  select.value = points[175].snapshot_id;
  await more.onclick();
  assert.match(get("takeover-page-error").textContent, /稍后重试/);
  assert.equal(select.value, points[175].snapshot_id);
  await more.onclick();
  await c.window.Management.load(true);
  for (let i = 11; i <= 15; i++) await more.onclick();
  assert.equal(select.children.length, 301);
  assert.equal(select.value, points[175].snapshot_id);
  assert.equal(more.hidden, true);
  assert.deepEqual(offsets, [0,20,40,60,80,100,120,140,160,180,200,200,220,240,260,280,300]);
  get("takeover-note").value = "已切断旧机网络";
  get("takeover-confirm").value = "强制接管";
  get("takeover-loss").checked = get("takeover-route").checked = true;
  for (const check of get("takeover-isolated").querySelectorAll("input"))
    check.checked = true;
  evaluate(c, "send = async (command) => { window.submitted = command; }");
  await get("takeover-form").onsubmit({ preventDefault() {} });
  assert.equal(c.window.submitted.parameters.snapshot_id, points[175].snapshot_id);
  assert.equal(c.window.submitted.parameters.point_sha256, points[175].point_sha256);
});

test("large plan review survives refresh and offers apply only for a matching list", async () => {
  const state = fixture(), sha = "a".repeat(64),
    plan = { id: "large-plan", at: new Date().toISOString(), delete_count: 1001, keep_count: 1 },
    task = { request: { target: "node-a", action: "storage-plan", id: plan.id },
      state: "SUCCEEDED", result: { plan, plan_sha256: sha } };
  const owner = state.instances[0];
  owner.agent.management_protocol = 1;
  owner.agent.actions = ["storage-apply"];
  owner.report.blocked = true;
  owner.report.serving = false;
  let mismatch = false;
  const c = browser(async (path) => {
    if (path.startsWith("/api/catalog")) return Response.json({ points: [], tasks: [task] });
    assert.equal(path, "/api/storage-plan?target=node-a&id=large-plan&sha256=" + sha);
    return Response.json({ id: plan.id, plan_sha256: mismatch ? "bad" : sha,
      delete_snapshots: Array.from({length: 1001}, (_, i) => "snapshot-" + i),
      keep_snapshots: ["retained"] });
  });
  setSnapshot(c, state);
  vm.runInContext(readFileSync(new URL("../web/management.js", import.meta.url), "utf8"), c);
  c.window.Management.selectTab("storage");
  await c.window.Management.load(true);
  const get = (id) => c.document.getElementById(id);
  const open = () => get("cleanup-plans").querySelector("button").onclick();
  await open();
  c.window.Management.render();
  const list = get("storage-review-list");
  assert.match(list.textContent, /snapshot-499/);
  assert.doesNotMatch(list.textContent, /snapshot-500/);
  list.querySelectorAll("button")[1].onclick();
  assert.match(list.textContent, /snapshot-500/);
  assert.match(list.textContent, /retained/);
  assert.equal(get("storage-review-actions").querySelector("button").disabled, false);
  get("storage-review").close();
  mismatch = true;
  await open();
  assert.match(get("storage-review-status").textContent, /不匹配/);
  assert.equal(get("storage-review-actions").querySelector("button"), null);
});

async function versionsBrowser(bridgeCatalog = [], releasesAPI, tuwunelCatalog = []) {
  const data = fixture(), sent = [];
  for (const i of data.instances) {
    i.agent.management_protocol = 1;
    i.agent.software.version = "0.4.4";
    i.agent.actions = ["upgrade-runtime", "resume-local", "fence-local", "preflight"];
    i.report.blocked = !i.report.serving;
    delete i.agent.preflight;
  }
  const c = browser(async (path, options) => {
    if (path === "/api/bridge-releases")
      return typeof bridgeCatalog === "function" ? bridgeCatalog() : Response.json({releases:bridgeCatalog});
    if (path === "/api/tuwunel-releases")
      return typeof tuwunelCatalog === "function" ? tuwunelCatalog() : Response.json({releases:tuwunelCatalog});
    if (releasesAPI && path.startsWith("/api/releases")) return releasesAPI(path);
    if (path === "/api/releases") return Response.json({releases:[
      {version:"0.4.5", manifest_sha256:"b".repeat(64)},
      {version:"0.4.4", manifest_sha256:"a".repeat(64)},
    ]});
    if (path === "/api/command") {
      sent.push(JSON.parse(options.body));
      return Response.json({submitted:true});
    }
    return Response.json(path === "/api/status" ? data : {points:[],tasks:[]});
  });
  vm.runInContext(readFileSync(new URL("../web/management.js", import.meta.url),"utf8"), c);
  setSnapshot(c,data);
  evaluate(c,'window.Management.selectTab("updates")');
  await new Promise(r=>setImmediate(r));
  return {c, data, sent, get:id=>c.document.getElementById(id)};
}

function releaseCatalog(versions, checked = Date.now()) {
  return Response.json({
    checked_at: new Date(checked).toISOString(),
    releases: versions.map(version => ({version, manifest_sha256:"b".repeat(64)})),
  });
}

test("an older cached catalog never offers downtime or installation, manual check selects the newest version", async () => {
  const requests = [];
  const {c, data, sent, get} = await versionsBrowser([], path => {
    requests.push(path);
    return path === "/api/releases"
      ? releaseCatalog(["0.4.4", "0.4.2"])
      : releaseCatalog(["0.4.4", "0.4.6", "0.4.10", "0.4.5"]);
  });
  const owner = data.instances[0];
  owner.agent.software.version = "0.4.5";
  setSnapshot(c, data);
  const picker = get("runtime-release");
  assert.equal(picker.disabled, true);
  assert.doesNotMatch(picker.textContent, /0\.4\.4/);
  assert.match(get("runtime-state").textContent, /暂无可升级版本/);
  assert.equal(get("runtime-stop").hidden, true);
  get("runtime-stop").onclick();
  assert.ok(!get("action-dialog").open);
  Object.assign(owner.report, {serving:false, blocked:true});
  setSnapshot(c, data);
  assert.equal(get("runtime-upgrade").disabled, true);
  assert.equal(get("runtime-resume").hidden, false);
  Object.assign(owner.report, {serving:true, blocked:false});
  setSnapshot(c, data);
  const checking = get("release-refresh").onclick();
  assert.equal(get("release-refresh").disabled, true);
  await get("release-refresh").onclick();
  await checking;
  assert.deepEqual(requests, ["/api/releases", "/api/releases?refresh=1"]);
  assert.match(get("release-message").textContent, /GitHub/);
  assert.equal(picker.value, "0.4.10");
  assert.deepEqual([...picker.options].map(o => o.value), ["0.4.10","0.4.6","0.4.5"]);
  assert.equal(get("runtime-stop").hidden, false);
  picker.value = "0.4.6";
  picker.onchange();
  setSnapshot(c, data);
  assert.equal(picker.value, "0.4.6", "preserve choice during status polling");
  data.instances[1].agent.software.version = "0.4.9";
  get("target").value = "node-b";
  get("target").onchange();
  assert.equal(picker.value, "0.4.10");
  assert.deepEqual(sent, []);
});

test("manual refresh replaces a previous default and blocks stale commands during a failed refresh", async () => {
  let check = 0;
  const {c,data,get,sent} = await versionsBrowser([], () => {
    if (++check === 1) return releaseCatalog(["0.4.5","0.4.4"]);
    if (check === 2) return releaseCatalog(["0.4.5","0.4.6","0.4.4"]);
    return Response.json({error:"GitHub 暂不可用"}, {status:502});
  });
  assert.equal(get("runtime-release").value, "0.4.5");
  await get("release-refresh").onclick();
  assert.equal(get("runtime-release").value, "0.4.6");
  get("runtime-stop").onclick();
  get("action-confirm").value = "确认";
  const pending = get("release-refresh").onclick();
  assert.equal(get("runtime-stop").disabled, true);
  await get("action-submit").onclick();
  await pending;
  assert.match(get("release-message").textContent, /检查失败.*GitHub/);
  assert.equal(get("runtime-stop").hidden, true);
  assert.equal(get("release-refresh").disabled, false);
  Object.assign(data.instances[0].report, {serving:false, blocked:true});
  setSnapshot(c, data);
  assert.equal(get("runtime-upgrade").disabled, true);
  assert.equal(get("runtime-resume").hidden, false);
  assert.deepEqual(sent, []);
});

test("opening the tab never renews the server's original cache timestamp", async () => {
  let checks = 0;
  const {c,get} = await versionsBrowser([], () => ++checks === 1
    ? releaseCatalog(["0.4.4"], Date.now()-3600001)
    : releaseCatalog(["0.4.6"]));
  for (let n=0; n<2; n++) {
    evaluate(c, 'window.Management.selectTab("backups"); window.Management.selectTab("updates")');
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.equal(checks, 2);
  assert.equal(get("runtime-release").value, "0.4.6");
});

test("online upgrade provides explicit stop, install and resume in the same panel without preflight", async () => {
  const {c, data, sent, get} = await versionsBrowser();
  const owner = data.instances[0];
  assert.equal(get("panel-updates").querySelector('[data-maint-action="preflight"]'),null);
  assert.equal(get("runtime-stop").hidden,false);
  assert.equal(get("runtime-upgrade").hidden,true);
  assert.match(get("runtime-state").textContent,/中断业务/);
  get("runtime-stop").onclick();
  assert.equal(get("action-dialog").open,true);
  assert.match(get("action-target").textContent,/node-a/);
  assert.deepEqual(sent,[]);
  get("action-confirm").value="确认";
  await get("action-submit").onclick();
  assert.equal(sent[0].action,"fence-local");
  Object.assign(owner.report,{serving:false,blocked:true});
  setSnapshot(c,data);
  assert.equal(get("runtime-stop").hidden,true);
  assert.equal(get("runtime-upgrade").disabled,false);
  assert.match(get("runtime-upgrade").textContent,/0\.4\.5/);
  const submit = get("runtime-upgrade").onclick();
  assert.match(get("confirm-title").textContent,/0\.4\.5/);
  assert.equal(sent.length,1);
  get("confirm-accept").onclick();
  await submit;
  assert.equal(sent[1].action,"upgrade-runtime");
  assert.deepEqual(sent[1].parameters,{version:"0.4.5", manifest_sha256:"b".repeat(64)});
  assert.equal(get("panel-updates").hidden,false);
  owner.agent.software.version="0.4.5";
  setSnapshot(c,data);
  assert.equal(get("runtime-upgrade").hidden,true);
  assert.equal(get("runtime-resume").hidden,false);
  assert.equal(sent.length,2);
  get("runtime-resume").onclick();
  get("action-confirm").value="确认";
  await get("action-submit").onclick();
  assert.equal(sent[2].action,"resume-local");
  assert.ok(sent.every(x=>x.target==="node-a"));
});

test("standby never offers resume, and interrupted upgrades require the same version",async()=>{
  const {c, data, get, sent} = await versionsBrowser();
  get("target").value="node-b";
  get("target").onchange();
  assert.equal(get("runtime-stop").hidden,true);
  assert.equal(get("runtime-resume").hidden,true);
  assert.equal(get("runtime-upgrade").disabled,false);
  get("target").value="node-a";
  const owner = data.instances[0];
  Object.assign(owner.report,{serving:false,blocked:true});
  owner.agent.update={runtime:{version:"0.4.4"}};
  setSnapshot(c,data);
  assert.match(get("runtime-guide").textContent,/0\.4\.4/);
  assert.equal(get("runtime-resume").hidden,true);
  assert.equal(get("runtime-upgrade").disabled,true);
  get("runtime-release").value="0.4.4";
  get("runtime-release").onchange();
  assert.equal(get("runtime-upgrade").disabled,false);
  assert.equal(get("runtime-resume").hidden,true);
  owner.agent.active_tasks=[{action:"upgrade-runtime",stage:"install-runtime"}];
  setSnapshot(c,data);
  assert.match(get("runtime-guide").textContent,/安装运行程序/);
  assert.equal(get("runtime-upgrade").disabled,true);
  assert.deepEqual(sent,[]);
});

test("an operation starting during stop confirmation blocks the stale action",async()=>{
  const {c,data,get,sent}=await versionsBrowser();
  get("runtime-stop").onclick();
  get("action-confirm").value="确认";
  data.instances[0].agent.active_tasks=[{action:"backup-now"}];
  setSnapshot(c,data);
  await get("action-submit").onclick();
  assert.match(get("action-error").textContent,/状态已变化/);
  assert.equal(get("runtime-stop").hidden,true);
  assert.deepEqual(sent,[]);
});

test("permanent registration removal requires the exact reviewed ID, refreshes the fleet and sends no VPS command",async()=>{
  const data = fixture(), sent = [], version = "b".repeat(64);
  data.instances[0].registration = {blocked:"当前归属实例不能删除登记。"};
  const retired = data.instances[1];
  retired.registration={version};
  retired.agent_fresh=retired.report_fresh=false;
  const c=browser(async (path,options)=>{
    if (options.method==="POST") {
      sent.push([path,JSON.parse(options.body)]);
      data.instances.pop();
      return Response.json({deleted:true,id:"node-b"});
    }
    return Response.json(data);
  });
  const get=id=>c.document.getElementById(id);
  setSnapshot(c,data);
  evaluate(c,'openInstance("node-a")');
  assert.equal(get("registration-fields").hidden,true);
  assert.match(get("registration-reason").textContent,/当前归属/);
  get("instance-dialog").close();
  get("target").value="node-b";
  get("storage-registration").onclick();
  assert.equal(get("registration-editor").open,true);
  assert.equal(get("registration-fields").hidden,false);
  const field = get("registration-confirm");
  const remove = get("registration-delete");
  field.value="node-a";
  field.oninput();
  assert.equal(remove.disabled,true);
  await remove.onclick();
  assert.deepEqual(sent,[]);
  field.value="node-b";
  field.oninput();
  assert.equal(remove.disabled,false);
  await remove.onclick();
  assert.deepEqual(sent,[["/api/delete-instance-registration",{id:"node-b",confirm_id:"node-b",version}]]);
  assert.equal(get("instance-dialog").open,false);
  assert.equal(get("instance-count").textContent,"1");
  assert.equal(get("target").value,"node-a");
  assert.doesNotMatch(get("instances").textContent,/备用实例/);
});

test("registration checks discard typed confirmation on concurrent edits or a revived machine",async()=>{
  const data=fixture(), c=browser(), i=data.instances[1];
  i.registration={version:"b".repeat(64)};
  setSnapshot(c,data);
  evaluate(c,'openInstance("node-b",false,true)');
  const field = c.document.getElementById("registration-confirm");
  field.value="node-b";
  field.oninput();
  setSnapshot(c,data);
  assert.equal(field.value,"node-b");
  i.registration.version="c".repeat(64);
  setSnapshot(c,data);
  assert.equal(field.value,"");
  assert.equal(c.document.getElementById("registration-delete").disabled,true);
  i.registration={blocked:"最近 90 秒内仍有上报。"};
  setSnapshot(c,data);
  assert.equal(c.document.getElementById("registration-fields").hidden,true);
  data.instances.pop();
  setSnapshot(c,data);
  assert.equal(c.document.getElementById("instance-dialog").open,false);
});

const bridgeCatalog = [
  {version:"v0.2611.0", image_digest:"sha256:"+"b".repeat(64)},
  {version:"v0.2610.0", image_digest:"sha256:"+"a".repeat(64)},
];
async function bridgeBrowser(catalog = bridgeCatalog) {
  const page = await versionsBrowser(catalog);
  const {c, data, get} = page;
  assert.match(get("bridge-guide").textContent,/先升级.*Matrix Admin/);
  assert.equal(get("bridge-upgrade").disabled,true);
  const owner = data.instances[0];
  owner.agent.actions.push("upgrade-bridge");
  owner.agent.health = {
    checked_at:new Date().toISOString(), instance_id:owner.id, epoch:1,
    checks:{"telegram-bridge":{container_running:true, image_id:"sha256:"+"1".repeat(64),
      image_digest:bridgeCatalog[1].image_digest}},
  };
  setSnapshot(c,data);
  return page;
}
test("failed bridge refresh reports the stage, blocks stale approval, and permits a fresh check",async()=>{
  let denied=false;
  const {get,sent}=await bridgeBrowser(()=>denied
    ? Response.json({error:"读取 GHCR 镜像标签失败（HTTP 403）"},{status:502})
    : Response.json({releases:bridgeCatalog}));
  const pending=get("bridge-upgrade").onclick();
  denied=true;
  const checking=get("bridge-refresh").onclick();
  get("confirm-accept").onclick();
  await Promise.all([pending,checking]);
  assert.deepEqual(sent,[]);
  assert.match(get("bridge-guide").textContent,/镜像标签.*403/);
  assert.match(get("bridge-release").textContent,/检查失败/);
  assert.equal(get("bridge-upgrade").disabled,true);
  assert.equal(get("bridge-refresh").disabled,false);
  assert.equal(get("runtime-release").value,"0.4.5");
  denied=false;
  await get("bridge-refresh").onclick();
  assert.equal(get("bridge-release").value,"v0.2611.0");
  assert.equal(get("bridge-upgrade").disabled,false);
  assert.deepEqual(sent,[]);
});

test("one confirmation upgrades the bridge without runtime upgrade, manual fence or handover", async () => {
  const {get,sent} = await bridgeBrowser();
  assert.equal(get("bridge-version").textContent,"v0.2610.0");
  assert.equal(get("bridge-release").options.length,1);
  assert.equal(get("bridge-release").value,"v0.2611.0");
  assert.equal(get("bridge-upgrade").disabled,false);
  const submit=get("bridge-upgrade").onclick();
  assert.match(get("confirm-title").textContent,/Telegram Bridge.*v0\.2611\.0/);
  assert.equal(get("confirm-accept").textContent,"确认停机并升级");
  assert.deepEqual(sent,[]);
  get("confirm-accept").onclick();
  await submit;
  assert.equal(sent.length,1);
  assert.equal(sent[0].action,"upgrade-bridge");
  assert.equal(sent[0].target,"node-a");
  assert.deepEqual(sent[0].parameters,{...bridgeCatalog[0],current_image_id:"sha256:"+"1".repeat(64)});
  assert.equal(get("panel-tasks").hidden,false);
});
test("bridge upgrade rejects stale review and stays disabled during maintenance or at latest",async()=>{
  const {c,data,get,sent}=await bridgeBrowser();
  const owner=data.instances[0], health=owner.agent.health;
  const pending=get("bridge-upgrade").onclick();
  health.checks["telegram-bridge"].image_id="sha256:"+"3".repeat(64);
  setSnapshot(c,data);
  get("confirm-accept").onclick();
  await pending;
  assert.deepEqual(sent,[]);
  health.checked_at=new Date(Date.now()-120000).toISOString();
  setSnapshot(c,data);
  assert.equal(get("bridge-upgrade").disabled,true);
  health.checked_at=new Date().toISOString();
  health.checks["telegram-bridge"].image_digest=bridgeCatalog[0].image_digest;
  setSnapshot(c,data);
  assert.equal(get("bridge-upgrade").disabled,true);
  assert.match(get("bridge-guide").textContent,/暂无可升级/);
  health.checks["telegram-bridge"].image_digest=bridgeCatalog[1].image_digest;
  Object.assign(data.control,{phase:"MAINTENANCE",operation:{mode:"bridge-upgrade",id:"bridge-test"}});
  owner.agent.active_tasks=[{action:"upgrade-bridge",stage:"bridge-recreate"}];
  setSnapshot(c,data);
  assert.equal(get("bridge-upgrade").disabled,true);
  assert.equal(get("bridge-tasks").hidden,false);
  assert.match(get("bridge-guide").textContent,/重建桥容器/);
});

const tuwunelCatalog = [
  {version:"v2.10.0",image_digest:"sha256:"+"b".repeat(64)},
  {version:"v2.9.0",image_digest:"sha256:"+"a".repeat(64)},
  {version:"v2.8.0",image_digest:"sha256:"+"c".repeat(64)},
];
async function tuwunelBrowser(catalog=tuwunelCatalog) {
  const page=await versionsBrowser(bridgeCatalog,undefined,catalog);
  const {get,c,data}=page, owner=data.instances[0];
  assert.match(get("tuwunel-guide").textContent,/先升级.*Matrix Admin/);
  assert.equal(get("tuwunel-upgrade").disabled,true);
  owner.agent.actions.push("upgrade-tuwunel");
  owner.agent.health={checked_at:new Date().toISOString(),instance_id:owner.id,epoch:1,
    checks:{tuwunel:{container_running:true,image_id:"sha256:"+"1".repeat(64),image_digest:tuwunelCatalog[1].image_digest}}};
  setSnapshot(c,data);
  assert.equal(get("tuwunel-upgrade").disabled,true);
  assert.match(get("tuwunel-guide").textContent,/尚未识别/);
  owner.agent.health.checks.tuwunel.version="v2.9.0";
  setSnapshot(c,data);
  return page;
}
test("Tuwunel upgrades with one confirmation, independent of bridge and runtime",async()=>{
  const {get,sent}=await tuwunelBrowser();
  assert.equal(get("tuwunel-version").textContent,"v2.9.0");
  assert.equal(get("tuwunel-release").options.length,1);
  assert.equal(get("tuwunel-release").value,"v2.10.0");
  assert.equal(get("tuwunel-upgrade").disabled,false);
  assert.match(get("tuwunel-notes").href,/matrix-construct\/tuwunel\/releases\/tag\/v2\.10\.0$/);
  assert.equal(get("bridge-upgrade").disabled,true);
  assert.equal(get("runtime-release").value,"0.4.5");
  const pending=get("tuwunel-upgrade").onclick();
  assert.match(get("confirm-title").textContent,/Tuwunel.*v2\.10\.0/);
  assert.equal(get("confirm-accept").textContent,"确认停机并升级");
  assert.deepEqual(sent,[]);
  get("confirm-accept").onclick();
  await pending;
  assert.equal(sent.length,1);
  assert.equal(sent[0].action,"upgrade-tuwunel");
  assert.equal(sent[0].target,"node-a");
  assert.deepEqual(sent[0].parameters,{...tuwunelCatalog[0],current_image_id:"sha256:"+"1".repeat(64)});
  assert.equal(get("panel-tasks").hidden,false);
});
test("Tuwunel drops stale approval, blocks a failed refresh and displays maintenance progress",async()=>{
  let denied=false;
  const {get,sent,c,data}=await tuwunelBrowser(()=>denied
    ? Response.json({error:"镜像索引失败（HTTP 403）"},{status:502}):Response.json({releases:tuwunelCatalog}));
  const owner=data.instances[0], image=owner.agent.health.checks.tuwunel;
  const pending=get("tuwunel-upgrade").onclick();
  image.version="v2.10.0";
  setSnapshot(c,data);
  get("confirm-accept").onclick();
  await pending;
  assert.deepEqual(sent,[]);
  assert.match(get("tuwunel-guide").textContent,/暂无可升级/);
  image.version="v2.9.0";
  setSnapshot(c,data);
  denied=true;
  await get("tuwunel-refresh").onclick();
  assert.equal(get("tuwunel-upgrade").disabled,true);
  assert.match(get("tuwunel-guide").textContent,/403/);
  assert.equal(get("bridge-release").value,bridgeCatalog[0].version);
  denied=false;
  await get("tuwunel-refresh").onclick();
  assert.equal(get("tuwunel-upgrade").disabled,false);
  Object.assign(data.control,{phase:"MAINTENANCE",operation:{mode:"tuwunel-upgrade",id:"tuwunel-test"}});
  owner.agent.active_tasks=[{action:"upgrade-tuwunel",stage:"tuwunel-recreate"}];
  setSnapshot(c,data);
  assert.equal(get("tuwunel-upgrade").disabled,true);
  assert.equal(get("tuwunel-tasks").hidden,false);
  assert.match(get("tuwunel-guide").textContent,/重建 Tuwunel 容器/);
});

test("version checks do not poll history, even if the initial recovery request times out", async () => {
  const data = fixture(), calls = [];
  let timeout;
  const c = browser(async path => {
    calls.push(path);
    if (path.startsWith("/api/catalog"))
      return new Promise((resolve, reject) => { timeout = () => reject(new DOMException("timed out", "TimeoutError")); });
    if (path === "/api/status") return Response.json(data);
    return Response.json({releases:[]});
  });
  setSnapshot(c, data);
  vm.runInContext(readFileSync(new URL("../web/management.js", import.meta.url), "utf8"), c);
  const get = id => c.document.getElementById(id);
  evaluate(c, 'navigate("tools")');
  const pending = c.window.Management.load();
  c.window.Management.selectTab("updates");
  timeout();
  await pending;
  assert.equal(get("management-error").textContent, "");
  evaluate(c, "const now = Date.now(); Date.now = () => now + 360000;");
  await evaluate(c, "refresh()");
  assert.equal(get("management-error").textContent, "");
  assert.deepEqual(calls.filter(p=>p.startsWith("/api/catalog")), ["/api/catalog?offset=0&scope=points&limit=20"]);
  assert.ok(calls.includes("/api/tuwunel-releases"));
  assert.ok(calls.includes("/api/status"));
  assert.equal(get("catalog-refresh").disabled,false);
});

test("catalog backoff preserves rows, manual refresh bypasses it and unchanged pages reuse the prior result", async () => {
  const revision="c".repeat(64), calls=[], data=fixture();
  const c = browser(async path => {
    calls.push(path);
    if(calls.length===2) return Response.json({unchanged:true,revision});
    if(calls.length===3) throw new DOMException("timeout","TimeoutError");
    return Response.json({points:[{snapshot_id:(calls.length===1?"a":"b").repeat(64),point_sha256:"d".repeat(64)}],revision});
  });
  setSnapshot(c,data);
  vm.runInContext(readFileSync(new URL("../web/management.js", import.meta.url), "utf8"), c);
  const get = id => c.document.getElementById(id);
  evaluate(c, 'navigate("tools"); const startTime=Date.now()');
  await c.window.Management.load();
  assert.match(get("recovery-history").textContent,/a{64}/);
  for(const delta of [31000,62000,77000,92000]){
    evaluate(c, "Date.now=()=>startTime+"+delta);
    await c.window.Management.load();
  }
  assert.equal(calls.length,3);
  assert.ok(calls[1].endsWith("&known="+revision));
  assert.match(get("recovery-history").textContent,/a{64}/);
  assert.match(get("management-error").textContent,/超时.*保留/);
  await get("catalog-refresh").onclick();
  assert.equal(calls.length,4);
  assert.doesNotMatch(calls.at(-1),/known/);
  assert.equal(get("management-error").textContent,"");
  assert.match(get("recovery-history").textContent,/b{64}/);
});

test("slow recovery points never block task history and the two tabs page independently",async()=>{
  const data=fixture(),calls=[];
  let finishPoints;
  const task = id=>({request:{id,target:"node-a",action:"backup-now"},state:"SUCCEEDED",
    stage:"queued",updated_at:data.at,result:{id}});
  const c=browser(async path=>{
    const params=new URL(path,"https://admin.example").searchParams;
    const scope=params.get("scope"), start=Number(params.get("offset"));
    calls.push([scope,start]);
    if(scope==="points" && !start)
      return new Promise(resolve=>{finishPoints=()=>resolve(Response.json({points:[],points_truncated:true}));});
    if(scope==="points")return Response.json({points:[],points_truncated:false});
    return Response.json({tasks:[task("job-"+start)],tasks_truncated:!start});
  });
  setSnapshot(c,data);
  vm.runInContext(readFileSync(new URL("../web/management.js", import.meta.url), "utf8"), c);
  const get=id=>c.document.getElementById(id);
  evaluate(c,'navigate("tools")');
  const pending=c.window.Management.load();
  c.window.Management.selectTab("tasks");
  await c.window.Management.load();
  assert.match(get("task-history").textContent,/job-0/);
  assert.equal(get("catalog-refresh").disabled,true);
  assert.equal(get("tasks-more").disabled,false);
  await Promise.all([get("tasks-more").onclick(),get("tasks-more").onclick()]);
  finishPoints();
  await pending;
  assert.match(get("task-history").textContent,/job-20/);
  c.window.Management.selectTab("backups");
  assert.equal(get("catalog-more").hidden,false);
  await get("catalog-more").onclick();
  assert.equal(get("catalog-more").hidden,true);
  c.window.Management.selectTab("tasks");
  assert.match(get("task-history").textContent,/job-20/);
  assert.deepEqual(calls,[["points",0],["tasks",0],["tasks",20],["points",20]]);
});
