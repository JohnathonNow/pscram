/**
 * Workbench Manager Modals & Global Search:
 * - Background Jobs, Services & Active Sessions Manager
 * - Scheduled Jobs & Webhooks Manager
 * - Encrypted Workspace Secrets Vault
 * - Command Palette (Ctrl+Shift+P) & Find in Files (Ctrl+Shift+F)
 */

import { escapeHtml } from "../core/highlight.js";
import { api, authState, getStoredAccessToken, hasCap, setPermissions, refreshPermissions } from "../core/auth.js";
import { toast, showModal, copyTextToClipboard } from "../core/ui_helpers.js";
import { state, langInfo, activeTab } from "../core/state.js";
import { loadDirectory, promptNewNotebook, promptNewUi, promptNewFile, promptNewFolder } from "./files.js";
import { openPathInTab, activateTab, saveActiveTab, toggleSplitPane } from "./viewers.js";
import {
  runAllCells,
  runCellsAbove,
  runCellsBelow,
  openCheckpointsModal,
  restartKernel,
  interruptKernel,
  refreshKernelList,
  selectCell,
} from "./notebook.js";
import { parseRunParamsJson, openFileParamsPanel } from "./script_tools.js";
import { toggleDebugDrawer, startDebuggingActive } from "./debugger.js";
import { openFindReplaceBar } from "./editor_tools.js";

// =========================================================================
// Background Jobs & Active Sessions Manager
// =========================================================================
let jobsActiveTab = "bg";
let jobsPollTimer = null;

async function refreshJobsBadge() {
  if (typeof window !== "undefined" && window.__MLNB_WASM_DEMO__) return;
  if (!hasCap("jobs:manage")) return;
  try {
    const data = await api("/api/jobs");
    const badge = document.getElementById("jobs-active-badge");
    if (!badge) return;
    const running = data.running || 0;
    badge.textContent = String(running);
    badge.classList.toggle("hidden", running === 0);
  } catch { /* ignore */ }
}

async function launchBackgroundJobQuick(scriptPath) {
  try {
    const res = await api("/api/jobs", {
      method: "POST",
      body: JSON.stringify({ script: scriptPath, source: "ui" }),
    });
    toast(`Started background job ${res.job.id} (${scriptPath})`, "success");
    refreshJobsBadge();
    openJobsModal("bg");
  } catch (err) {
    toast(`Failed to start job: ${err.message}`, "error");
  }
}

async function loadJobsAndSessions() {
  const [jobsRes, svcsRes, kernelsRes] = await Promise.all([
    api("/api/jobs").catch(() => ({ jobs: [], running: 0 })),
    api("/api/services").catch(() => ({ services: [], running: 0 })),
    api("/api/kernels").catch(() => ({ kernels: [] })),
  ]);

  const jobs = jobsRes.jobs || [];
  const services = svcsRes.services || [];
  const kernels = kernelsRes.kernels || [];
  const runningJobs = jobsRes.running || 0;
  const runningSvcs = svcsRes.running || 0;
  const totalRunning = runningJobs + runningSvcs;

  const bgCnt = document.getElementById("jobs-tab-bg-count");
  const svcCnt = document.getElementById("jobs-tab-svc-count");
  const sessCnt = document.getElementById("jobs-tab-sess-count");
  if (bgCnt) bgCnt.textContent = runningJobs > 0 ? `${runningJobs}/${jobs.length}` : String(jobs.length);
  if (svcCnt) svcCnt.textContent = runningSvcs > 0 ? `${runningSvcs}/${services.length}` : String(services.length);
  if (sessCnt) sessCnt.textContent = String(kernels.length);
  const badge = document.getElementById("jobs-active-badge");
  if (badge) {
    badge.textContent = String(totalRunning);
    badge.classList.toggle("hidden", totalRunning === 0);
  }

  // Render Background Jobs
  const jobsList = document.getElementById("jobs-list");
  if (jobsList) {
    if (!jobs.length) {
      jobsList.innerHTML = `<div class="log-empty">No background jobs yet. Launch a <code>.mini</code> script above, right-click a script, or call <code>jobs::start("scripts/worker.mini")</code> in Minilang.</div>`;
    } else {
      jobsList.innerHTML = jobs.map((j) => {
        const pillCls = j.status === "running" ? "running" : (j.status === "completed" ? "ok" : (j.status === "cancelled" ? "paused" : "err"));
        const dur = j.duration_ms >= 1000 ? `${(j.duration_ms / 1000).toFixed(2)}s` : `${j.duration_ms.toFixed(0)} ms`;
        const progHtml = j.progress ? `
          <div class="ml-progress-card" style="max-width:none;padding:6px 9px">
            <div class="ml-progress-head" style="margin-bottom:4px">
              <span>${escapeHtml(j.progress.label || "Progress")}</span>
              <span>${j.progress.done}/${j.progress.total} (${Math.round(j.progress.percent)}%)</span>
            </div>
            <div class="ml-progress-track"><div class="ml-progress-fill" style="width:${Math.max(0, Math.min(100, j.progress.percent))}%"></div></div>
          </div>` : "";
        const outParts = [];
        if (j.stdout) outParts.push(`<pre class="job-output-box">${escapeHtml(j.stdout)}</pre>`);
        if (j.error) outParts.push(`<pre class="job-output-box is-err">${escapeHtml(j.error)}</pre>`);
        else if (j.status === "completed" && j.repr && j.repr !== "nil") {
          outParts.push(`<pre class="job-output-box">Result: ${escapeHtml(j.repr)}</pre>`);
        }
        return `
          <div class="job-card">
            <div class="job-card-top">
              <div class="manager-item-main">
                <div class="manager-item-title">
                  <span>${escapeHtml(j.name)}</span>
                  <span class="status-pill ${pillCls}">${escapeHtml(j.status)}</span>
                  <span class="tb-meta">${escapeHtml(j.id)}</span>
                </div>
                <div class="manager-item-sub">${escapeHtml(j.script)} · ${escapeHtml(j.language)} · ${escapeHtml(dur)}${j.pid ? ` · pid ${j.pid}` : ""} · via ${escapeHtml(j.source)}</div>
              </div>
              <div class="manager-item-actions">
                ${j.status === "running"
                  ? `<button type="button" class="tb-btn danger-hover job-act-stop" data-id="${escapeHtml(j.id)}">Stop</button>`
                  : `<button type="button" class="tb-btn job-act-log" data-log="${escapeHtml(j.log_path)}">Log</button>
                     <button type="button" class="tb-btn danger-hover job-act-del" data-id="${escapeHtml(j.id)}">Remove</button>`}
              </div>
            </div>
            ${progHtml}
            ${outParts.join("")}
          </div>`;
      }).join("");

      jobsList.querySelectorAll(".job-act-stop").forEach((b) => {
        b.onclick = async () => {
          await api(`/api/jobs/${encodeURIComponent(b.dataset.id)}/stop`, { method: "POST" });
          toast(`Stopped job ${b.dataset.id}`, "info");
          loadJobsAndSessions();
        };
      });
      jobsList.querySelectorAll(".job-act-log").forEach((b) => {
        b.onclick = () => {
          closeJobsModal();
          openPathInTab(b.dataset.log);
        };
      });
      jobsList.querySelectorAll(".job-act-del").forEach((b) => {
        b.onclick = async () => {
          await api(`/api/jobs/${encodeURIComponent(b.dataset.id)}`, { method: "DELETE" });
          loadJobsAndSessions();
        };
      });
    }
  }

  // Render Background Services
  const svcList = document.getElementById("services-list");
  if (svcList) {
    if (!services.length) {
      svcList.innerHTML = `<div class="log-empty">No background services running. Start a <code>.mini</code> script above, click <strong>Service</strong> in a script editor, or call <code>service::start("name", "script.mini")</code>. UIs connect via <code>service::on</code>, <code>service::send</code>, and <code>service::call</code>.</div>`;
    } else {
      svcList.innerHTML = services.map((s) => {
        const pillCls = s.status === "running" ? "running" : (s.status === "stopped" ? "paused" : "err");
        const outParts = [];
        if (s.stdout) outParts.push(`<pre class="job-output-box">${escapeHtml(s.stdout)}</pre>`);
        if (s.error) outParts.push(`<pre class="job-output-box is-err">${escapeHtml(s.error)}</pre>`);
        const sendForm = s.status === "running" ? `
          <form class="svc-send-form" data-svc="${escapeHtml(s.name)}" style="display:flex;gap:6px;margin-top:2px">
            <input class="modal-input svc-send-topic" type="text" placeholder="topic (e.g. ping)" style="flex:0 0 140px;height:26px;font-size:11.5px" required />
            <input class="modal-input svc-send-data" type="text" placeholder='data JSON (e.g. {"by":1})' style="flex:1;height:26px;font-size:11.5px" />
            <button type="submit" class="tb-btn" style="height:26px;font-size:11.5px">Send</button>
          </form>` : "";
        return `
          <div class="job-card">
            <div class="job-card-top">
              <div class="manager-item-main">
                <div class="manager-item-title">
                  <span>${escapeHtml(s.name)}</span>
                  <span class="status-pill ${pillCls}">${escapeHtml(s.status)}</span>
                  <span class="tb-meta">${s.subscriber_count} UI${s.subscriber_count === 1 ? "" : "s"} · ${s.messages_in} in / ${s.messages_out} out</span>
                </div>
                <div class="manager-item-sub">${escapeHtml(s.script)}${s.pid ? ` · pid ${s.pid}` : ""} · id ${escapeHtml(s.id)}</div>
              </div>
              <div class="manager-item-actions">
                <button type="button" class="tb-btn svc-act-restart" data-name="${escapeHtml(s.name)}">Restart</button>
                ${s.status === "running"
                  ? `<button type="button" class="tb-btn danger-hover svc-act-stop" data-name="${escapeHtml(s.name)}">Stop</button>`
                  : `<button type="button" class="tb-btn danger-hover svc-act-del" data-name="${escapeHtml(s.name)}">Remove</button>`}
              </div>
            </div>
            ${sendForm}
            ${outParts.join("")}
          </div>`;
      }).join("");

      svcList.querySelectorAll(".svc-act-stop").forEach((b) => {
        b.onclick = async () => {
          await api(`/api/services/${encodeURIComponent(b.dataset.name)}/stop`, { method: "POST" });
          toast(`Stopped service '${b.dataset.name}'`, "info");
          loadJobsAndSessions();
        };
      });
      svcList.querySelectorAll(".svc-act-restart").forEach((b) => {
        b.onclick = async () => {
          await api(`/api/services/${encodeURIComponent(b.dataset.name)}/restart`, { method: "POST" });
          toast(`Restarted service '${b.dataset.name}'`, "success");
          loadJobsAndSessions();
        };
      });
      svcList.querySelectorAll(".svc-act-del").forEach((b) => {
        b.onclick = async () => {
          await api(`/api/services/${encodeURIComponent(b.dataset.name)}`, { method: "DELETE" });
          loadJobsAndSessions();
        };
      });
      svcList.querySelectorAll(".svc-send-form").forEach((form) => {
        form.onsubmit = async (ev) => {
          ev.preventDefault();
          const svcName = form.dataset.svc;
          const topic = form.querySelector(".svc-send-topic").value.trim();
          const rawData = form.querySelector(".svc-send-data").value.trim();
          let data = null;
          if (rawData) {
            try { data = JSON.parse(rawData); } catch (err) {
              toast(`Invalid JSON data: ${err.message}`, "error");
              return;
            }
          }
          try {
            await api(`/api/services/${encodeURIComponent(svcName)}/send`, {
              method: "POST",
              body: JSON.stringify({ topic, data, from: "workbench" }),
            });
            toast(`Sent '${topic}' to service '${svcName}'`, "success");
            form.querySelector(".svc-send-topic").value = "";
            form.querySelector(".svc-send-data").value = "";
            loadJobsAndSessions();
          } catch (err) {
            toast(`Send failed: ${err.message}`, "error");
          }
        };
      });
    }
  }

  // Render Active Kernel Sessions
  const sessList = document.getElementById("sessions-list");
  if (sessList) {
    if (!kernels.length) {
      sessList.innerHTML = `<div class="log-empty">No active notebook kernel sessions.</div>`;
    } else {
      sessList.innerHTML = kernels.map((k) => {
        const linkedTab = state.tabs.find((t) => t.kernelId === k.id);
        const title = linkedTab ? linkedTab.title : k.id;
        const stCls = !k.alive ? "err" : (k.busy ? "running" : "ok");
        const stText = !k.alive ? "stopped" : (k.busy ? "busy" : "idle");
        return `
          <div class="manager-item">
            <div class="manager-item-main">
              <div class="manager-item-title">
                <span>${escapeHtml(title)}</span>
                <span class="status-pill ${stCls}">${stText}</span>
                <span class="tb-meta">${escapeHtml(langInfo(k.language).name)}</span>
              </div>
              <div class="manager-item-sub">id: ${escapeHtml(k.id)} · pid ${k.pid} · In[${k.execution_count}] · ${escapeHtml(k.cwd || "")}</div>
            </div>
            <div class="manager-item-actions">
              ${linkedTab ? `<button type="button" class="tb-btn sess-act-focus" data-tab="${escapeHtml(linkedTab.id)}">Open Tab</button>` : ""}
              <button type="button" class="tb-btn sess-act-int" data-id="${escapeHtml(k.id)}">Interrupt</button>
              <button type="button" class="tb-btn sess-act-rst" data-id="${escapeHtml(k.id)}">Restart</button>
              <button type="button" class="tb-btn danger-hover sess-act-kill" data-id="${escapeHtml(k.id)}">Kill</button>
            </div>
          </div>`;
      }).join("");

      sessList.querySelectorAll(".sess-act-focus").forEach((b) => {
        b.onclick = () => {
          closeJobsModal();
          activateTab(b.dataset.tab);
        };
      });
      sessList.querySelectorAll(".sess-act-int").forEach((b) => {
        b.onclick = async () => {
          await api(`/api/kernels/${encodeURIComponent(b.dataset.id)}/interrupt`, { method: "POST" });
          toast(`Interrupted session ${b.dataset.id}`, "info");
          loadJobsAndSessions();
        };
      });
      sessList.querySelectorAll(".sess-act-rst").forEach((b) => {
        b.onclick = async () => {
          await api(`/api/kernels/${encodeURIComponent(b.dataset.id)}/restart`, { method: "POST" });
          toast(`Restarted session ${b.dataset.id}`, "success");
          refreshKernelList();
          loadJobsAndSessions();
        };
      });
      sessList.querySelectorAll(".sess-act-kill").forEach((b) => {
        b.onclick = async () => {
          await api(`/api/kernels/${encodeURIComponent(b.dataset.id)}`, { method: "DELETE" });
          toast(`Terminated session ${b.dataset.id}`, "info");
          refreshKernelList();
          loadJobsAndSessions();
        };
      });
    }
  }
}

// =========================================================================
// Live Service Message Bus Inspector (Feature #7)
// =========================================================================
const busState = {
  events: [],
  source: null,
  paused: false,
  filterService: "",
  filterTopic: "",
};

function renderBusEvents() {
  const listEl = document.getElementById("bus-events-list");
  if (!listEl) return;
  const sf = busState.filterService.trim().toLowerCase();
  const tf = busState.filterTopic.trim().toLowerCase();
  const filtered = busState.events.filter((ev) => {
    if (sf && !(ev.service || "").toLowerCase().includes(sf)) return false;
    if (tf && !(ev.topic || "").toLowerCase().includes(tf)) return false;
    return true;
  });

  if (!filtered.length) {
    listEl.innerHTML = `<div class="log-empty">No matching bus events${busState.events.length ? " for current filter" : " yet"}. Send a message or interact with a connected UI.</div>`;
    return;
  }

  // Show newest first
  const recent = filtered.slice(-120).reverse();
  listEl.innerHTML = recent.map((ev) => {
    const ts = ev.timestamp ? ev.timestamp.slice(11, 23) : "";
    const kind = ev.kind || ev.direction || "send";
    const dirCls = `bus-dir-${escapeHtml(kind)}`;
    const rawPayload = ev.data_plain !== undefined ? ev.data_plain : ev.data;
    let payloadStr = "";
    try {
      payloadStr = typeof rawPayload === "string" ? rawPayload : JSON.stringify(rawPayload);
    } catch {
      payloadStr = String(rawPayload ?? "");
    }
    const route = [ev.from ? `from:${ev.from}` : "", ev.to ? `to:${ev.to}` : ""].filter(Boolean).join(" → ");
    return `
      <div class="bus-event-row">
        <span class="bus-ev-ts">${escapeHtml(ts)}</span>
        <span class="bus-dir-badge ${dirCls}">${escapeHtml(kind)}</span>
        <span class="bus-ev-svc">${escapeHtml(ev.service || "")}</span>
        <span class="bus-ev-topic">${escapeHtml(ev.topic || "")}</span>
        <span class="bus-ev-route">${escapeHtml(route)}</span>
        <code class="bus-ev-data">${escapeHtml(payloadStr)}</code>
      </div>`;
  }).join("");
}

async function loadBusHistory() {
  try {
    const res = await api("/api/services/bus/history?limit=150");
    busState.events = Array.isArray(res.events) ? res.events : [];
    renderBusEvents();
  } catch { /* ignore */ }
}

function disconnectBusStream() {
  if (busState.source) {
    busState.source.close();
    busState.source = null;
  }
}

function connectBusStream() {
  disconnectBusStream();
  const badge = document.getElementById("bus-live-badge");
  if (busState.paused) {
    if (badge) { badge.textContent = "Paused"; badge.className = "status-pill paused"; }
    return;
  }
  const qs = new URLSearchParams();
  const tok = authState.required ? getStoredAccessToken() : null;
  if (tok) qs.set("token", tok);
  const url = `/api/services/bus/stream${qs.toString() ? `?${qs.toString()}` : ""}`;
  const es = new EventSource(url);
  busState.source = es;

  es.addEventListener("connected", () => {
    if (badge) { badge.textContent = "Live"; badge.className = "status-pill ok"; }
  });
  es.addEventListener("bus", (evt) => {
    if (busState.paused) return;
    try {
      const ev = JSON.parse(evt.data);
      busState.events.push(ev);
      if (busState.events.length > 250) busState.events.shift();
      renderBusEvents();
    } catch { /* ignore */ }
  });
  es.onerror = () => {
    if (badge && !busState.paused) { badge.textContent = "Reconnecting"; badge.className = "status-pill paused"; }
  };
}

function setJobsModalTab(tabName) {
  jobsActiveTab = (tabName === "sessions" || tabName === "services") ? tabName : "bg";
  document.getElementById("jobs-tab-bg")?.classList.toggle("active", jobsActiveTab === "bg");
  document.getElementById("jobs-tab-services")?.classList.toggle("active", jobsActiveTab === "services");
  document.getElementById("jobs-tab-sessions")?.classList.toggle("active", jobsActiveTab === "sessions");
  document.getElementById("jobs-pane-bg")?.classList.toggle("hidden", jobsActiveTab !== "bg");
  document.getElementById("jobs-pane-services")?.classList.toggle("hidden", jobsActiveTab !== "services");
  document.getElementById("jobs-pane-sessions")?.classList.toggle("hidden", jobsActiveTab !== "sessions");
  document.getElementById("jobs-clear-btn")?.classList.toggle("hidden", jobsActiveTab !== "bg");
  if (jobsActiveTab === "services") {
    loadBusHistory();
    connectBusStream();
  } else {
    disconnectBusStream();
  }
}

function openJobsModal(tabName = "bg") {
  setJobsModalTab(tabName);
  document.getElementById("jobs-modal-overlay")?.classList.remove("hidden");
  loadJobsAndSessions();
  if (jobsPollTimer) clearInterval(jobsPollTimer);
  jobsPollTimer = setInterval(() => {
    const ov = document.getElementById("jobs-modal-overlay");
    if (ov && !ov.classList.contains("hidden")) {
      loadJobsAndSessions();
    }
  }, 1500);
}

function closeJobsModal() {
  document.getElementById("jobs-modal-overlay")?.classList.add("hidden");
  disconnectBusStream();
  if (jobsPollTimer) {
    clearInterval(jobsPollTimer);
    jobsPollTimer = null;
  }
}

// =========================================================================
// Scheduled Jobs & Webhooks Modal (#2)
// =========================================================================
async function loadSchedulesList() {
  const listEl = document.getElementById("schedules-list");
  listEl.innerHTML = `<div class="log-empty">Loading schedules...</div>`;
  try {
    const data = await api("/api/schedules");
    const jobs = data.schedules || [];
    if (!jobs.length) {
      listEl.innerHTML = `<div class="log-empty">No scheduled jobs yet. Add one above or right-click any <code>.mini</code> / <code>.rs</code> script.</div>`;
      return;
    }
    listEl.innerHTML = jobs.map((j) => {
      const triggerText = j.cron ? `cron: ${j.cron}` : (j.interval_secs ? `every ${j.interval_secs}s` : "webhook / manual only");
      const pillCls = !j.enabled ? "paused" : (j.last_status === "ok" ? "ok" : (j.last_status ? "err" : "paused"));
      const pillText = !j.enabled ? "Paused" : (j.last_status ? `${j.last_status} (${j.run_count})` : "Active");
      return `
        <div class="manager-item">
          <div class="manager-item-main">
            <div class="manager-item-title">
              <span>${escapeHtml(j.name)}</span>
              <span class="status-pill ${pillCls}">${escapeHtml(pillText)}</span>
            </div>
            <div class="manager-item-sub">${escapeHtml(j.script)} · ${escapeHtml(triggerText)}${j.last_run_at ? ` · last: ${escapeHtml(j.last_run_at.slice(0, 19).replace("T", " "))}` : ""}</div>
          </div>
          <div class="manager-item-actions">
            <button type="button" class="tb-btn sched-act-run" data-id="${escapeHtml(j.id)}">Run Now</button>
            <button type="button" class="tb-btn sched-act-toggle" data-id="${escapeHtml(j.id)}">${j.enabled ? "Pause" : "Resume"}</button>
            <button type="button" class="tb-btn sched-act-hook" data-token="${escapeHtml(j.webhook_token)}" title="Copy POST webhook URL">Webhook</button>
            <button type="button" class="tb-btn sched-act-log" data-log="${escapeHtml(j.log_path)}">Log</button>
            <button type="button" class="tb-btn danger-hover sched-act-del" data-id="${escapeHtml(j.id)}">Delete</button>
          </div>
        </div>`;
    }).join("");

    listEl.querySelectorAll(".sched-act-run").forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        b.textContent = "Running...";
        try {
          const res = await api(`/api/schedules/${encodeURIComponent(b.dataset.id)}/run`, { method: "POST" });
          toast(res.ok ? `Job succeeded (${res.duration_ms.toFixed(0)} ms)` : `Job failed: ${res.error}`, res.ok ? "success" : "error");
          loadSchedulesList();
        } catch (err) {
          toast(err.message, "error");
          loadSchedulesList();
        }
      };
    });
    listEl.querySelectorAll(".sched-act-toggle").forEach((b) => {
      b.onclick = async () => {
        await api(`/api/schedules/${encodeURIComponent(b.dataset.id)}/toggle`, { method: "POST" });
        loadSchedulesList();
      };
    });
    listEl.querySelectorAll(".sched-act-hook").forEach((b) => {
      b.onclick = () => {
        const url = `${window.location.origin}/api/webhooks/${b.dataset.token}`;
        copyTextToClipboard(url, "Copied webhook POST URL");
      };
    });
    listEl.querySelectorAll(".sched-act-log").forEach((b) => {
      b.onclick = () => {
        closeSchedulesModal();
        openPathInTab(b.dataset.log);
      };
    });
    listEl.querySelectorAll(".sched-act-del").forEach((b) => {
      b.onclick = async () => {
        await api(`/api/schedules/${encodeURIComponent(b.dataset.id)}`, { method: "DELETE" });
        toast("Deleted schedule", "info");
        loadSchedulesList();
      };
    });
  } catch (err) {
    listEl.innerHTML = `<div class="log-empty">Failed to load schedules: ${escapeHtml(err.message)}</div>`;
  }
}

function openSchedulesModal(prefillScript = "") {
  const ov = document.getElementById("schedules-modal-overlay");
  ov?.classList.remove("hidden");
  if (prefillScript) {
    const sInp = document.getElementById("sched-script");
    const nInp = document.getElementById("sched-name");
    if (sInp) sInp.value = prefillScript;
    if (nInp && !nInp.value) nInp.value = prefillScript.split("/").pop();
  }
  loadSchedulesList();
}
function closeSchedulesModal() {
  document.getElementById("schedules-modal-overlay")?.classList.add("hidden");
}


// =========================================================================
// Encrypted Secrets Vault Modal (#8)
// =========================================================================
async function loadSecretsList() {
  const listEl = document.getElementById("secrets-list");
  listEl.innerHTML = `<div class="log-empty">Loading secrets...</div>`;
  try {
    const data = await api("/api/secrets");
    const secrets = data.secrets || [];
    if (!secrets.length) {
      listEl.innerHTML = `<div class="log-empty">No secrets stored yet. Add one above to inject it into kernels &amp; /invoke scripts.</div>`;
      return;
    }
    listEl.innerHTML = secrets.map((s) => `
      <div class="manager-item">
        <div class="manager-item-main">
          <div class="manager-item-title">
            <code>${escapeHtml(s.name)}</code>
            <span class="tb-meta">${escapeHtml(s.masked)}</span>
          </div>
          <div class="manager-item-sub">${escapeHtml(s.description || "No description")} · updated ${escapeHtml((s.updated_at || "").slice(0, 19).replace("T", " "))}</div>
        </div>
        <div class="manager-item-actions">
          <button type="button" class="tb-btn sec-act-copy" data-name="${escapeHtml(s.name)}">Copy Snippet</button>
          <button type="button" class="tb-btn danger-hover sec-act-del" data-name="${escapeHtml(s.name)}">Delete</button>
        </div>
      </div>`).join("");

    listEl.querySelectorAll(".sec-act-copy").forEach((b) => {
      b.onclick = () => copyTextToClipboard(`secret("${b.dataset.name}")`, `Copied secret("${b.dataset.name}")`);
    });
    listEl.querySelectorAll(".sec-act-del").forEach((b) => {
      b.onclick = async () => {
        await api(`/api/secrets/${encodeURIComponent(b.dataset.name)}`, { method: "DELETE" });
        toast(`Deleted secret ${b.dataset.name}`, "info");
        loadSecretsList();
      };
    });
  } catch (err) {
    listEl.innerHTML = `<div class="log-empty">Failed to load secrets: ${escapeHtml(err.message)}</div>`;
  }
}

function openSecretsModal() {
  document.getElementById("secrets-modal-overlay")?.classList.remove("hidden");
  loadSecretsList();
}
function closeSecretsModal() {
  document.getElementById("secrets-modal-overlay")?.classList.add("hidden");
}

// =========================================================================
// Permissions & Access Policy Manager Modal (Phase 1 RBAC)
// =========================================================================
async function loadPermissionsModal() {
  const summaryEl = document.getElementById("perm-me-summary");
  const capsEl = document.getElementById("perm-me-caps");
  const rolesEl = document.getElementById("perm-roles-table");
  const adminSec = document.getElementById("perm-admin-section");
  const simCapSel = document.getElementById("perm-sim-cap");
  if (!summaryEl || !capsEl || !rolesEl) return;

  summaryEl.textContent = "Loading...";
  try {
    const me = await api("/api/permissions/me");
    const perms = me.permissions || {};
    setPermissions(perms);

    const who = perms.username
      ? `${perms.username}${(perms.groups || []).length ? ` (groups: ${perms.groups.join(", ")})` : ""}`
      : "anonymous / local";
    const rolesStr = (perms.roles || []).join(", ") || "none";
    const mode = perms.enforced ? "Enforced" : "Open (local dev)";
    summaryEl.textContent = `${who} · Role(s): ${rolesStr} · Mode: ${mode}`;

    const allCaps = Array.isArray(me.all_capabilities) ? me.all_capabilities : [];
    const granted = new Set(perms.capabilities || []);
    capsEl.innerHTML = allCaps.map((cap) => {
      const has = !perms.enforced || granted.has(cap);
      return `<span class="perm-cap-pill ${has ? "granted" : "denied"}" title="${has ? "Granted" : "Not granted"}">${escapeHtml(cap)}</span>`;
    }).join("");

    const builtin = me.builtin_roles || {};
    const roleOrder = ["viewer", "app_user", "analyst", "developer", "admin"];
    rolesEl.innerHTML = roleOrder
      .filter((r) => Array.isArray(builtin[r]))
      .map((r) => {
        const active = (perms.roles || []).includes(r);
        const capList = builtin[r].join(", ");
        return `
          <div class="perm-role-row${active ? " active" : ""}">
            <div class="perm-role-name">
              <strong>${escapeHtml(r)}</strong>
              ${active ? `<span class="status-pill ok">current</span>` : ""}
              <span class="tb-meta">${builtin[r].length} caps</span>
            </div>
            <div class="perm-role-caps">${escapeHtml(capList)}</div>
          </div>`;
      }).join("");

    if (simCapSel) {
      const prev = simCapSel.value;
      simCapSel.innerHTML = allCaps
        .map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`)
        .join("");
      if (prev && allCaps.includes(prev)) simCapSel.value = prev;
    }

    const isAdmin = hasCap("admin:policy");
    if (adminSec) {
      adminSec.classList.toggle("hidden", !isAdmin);
    }
    if (isAdmin) {
      await loadPermissionsPolicyEditor();
    }
  } catch (err) {
    summaryEl.textContent = `Failed to load permissions: ${err.message}`;
  }
}

async function loadPermissionsPolicyEditor() {
  const pathEl = document.getElementById("perm-policy-path");
  const ta = document.getElementById("perm-policy-textarea");
  const statusEl = document.getElementById("perm-policy-status");
  if (!ta) return;
  try {
    const res = await api("/api/permissions/policy");
    if (pathEl) pathEl.textContent = res.policy_path || "";
    ta.value = JSON.stringify(res.policy || {}, null, 2);
    if (statusEl) {
      statusEl.textContent = res.enforced ? "Policy active & enforced" : "Policy loaded (open local dev mode)";
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `Could not load policy: ${err.message}`;
  }
}

function openPermissionsModal() {
  document.getElementById("permissions-modal-overlay")?.classList.remove("hidden");
  loadPermissionsModal();
}

function closePermissionsModal() {
  document.getElementById("permissions-modal-overlay")?.classList.add("hidden");
}


// =========================================================================
// Deploy & Access Control Modal (Mounted Apps & Scoped API Keys)
// =========================================================================
let deployActiveTab = "apps";
let deployEditingSlug = null;
let deployCachedApps = [];
let latestCreatedApiKey = "";

function splitCsvInput(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function setDeployModalTab(tabName) {
  deployActiveTab = tabName === "keys" ? "keys" : "apps";
  const appsTab = document.getElementById("deploy-tab-apps");
  const keysTab = document.getElementById("deploy-tab-keys");
  const appsPane = document.getElementById("deploy-pane-apps");
  const keysPane = document.getElementById("deploy-pane-keys");
  appsTab?.classList.toggle("active", deployActiveTab === "apps");
  keysTab?.classList.toggle("active", deployActiveTab === "keys");
  appsPane?.classList.toggle("hidden", deployActiveTab !== "apps");
  keysPane?.classList.toggle("hidden", deployActiveTab !== "keys");
}

function resetDeployAppForm() {
  deployEditingSlug = null;
  const form = document.getElementById("deploy-app-form");
  if (form) form.reset();
  const slugInp = document.getElementById("deploy-slug");
  if (slugInp) slugInp.disabled = false;
  const hideCb = document.getElementById("deploy-hide-chrome");
  if (hideCb) hideCb.checked = true;
  const submitBtn = document.getElementById("deploy-app-submit");
  if (submitBtn) submitBtn.textContent = "Deploy App";
  document.getElementById("deploy-app-cancel")?.classList.add("hidden");
}

function populateDeployFormForEdit(app) {
  deployEditingSlug = app.slug;
  const slugInp = document.getElementById("deploy-slug");
  if (slugInp) {
    slugInp.value = app.slug;
    slugInp.disabled = true;
  }
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val ?? "";
  };
  setVal("deploy-name", app.name || "");
  setVal("deploy-kind", app.kind || "ui");
  setVal("deploy-visibility", app.visibility || "private");
  setVal("deploy-target", app.target || "");
  setVal("deploy-desc", app.description || "");
  setVal("deploy-allowed-scripts", (app.allowed_scripts || []).join(", "));
  setVal("deploy-allowed-services", (app.allowed_services || []).join(", "));
  setVal("deploy-cors", (app.cors_origins || []).join(", "));
  setVal("deploy-rate-limit", app.rate_limit_per_min ? String(app.rate_limit_per_min) : "");
  const hideCb = document.getElementById("deploy-hide-chrome");
  if (hideCb) hideCb.checked = app.hide_workbench_chrome !== false;
  const getCb = document.getElementById("deploy-allow-get");
  if (getCb) getCb.checked = !!app.allow_get_invoke;
  const submitBtn = document.getElementById("deploy-app-submit");
  if (submitBtn) submitBtn.textContent = "Save Changes";
  document.getElementById("deploy-app-cancel")?.classList.remove("hidden");
}

async function loadDeployApps() {
  const listEl = document.getElementById("deploy-apps-list");
  if (listEl) listEl.innerHTML = `<div class="log-empty">Loading deployed apps...</div>`;
  try {
    const data = await api("/api/deploy/apps");
    const apps = data.apps || [];
    deployCachedApps = apps;
    const cntEl = document.getElementById("deploy-tab-apps-count");
    if (cntEl) cntEl.textContent = String(apps.length);
    if (!listEl) return;
    if (!apps.length) {
      listEl.innerHTML = `<div class="log-empty">No deployed apps yet. Fill out the form above or right-click any <code>.ui</code>, <code>.mini</code>, or <code>.rs</code> file in the sidebar to publish it at <code>/apps/&lt;slug&gt;</code>.</div>`;
      return;
    }
    listEl.innerHTML = apps.map((a) => {
      const visCls = !a.enabled
        ? "paused"
        : (a.visibility === "public" ? "ok" : (a.visibility === "api_key" ? "warn" : "paused"));
      const visLabel = !a.enabled
        ? "Paused"
        : (a.visibility === "public" ? "Public" : (a.visibility === "api_key" ? "API Key" : "Private"));
      const kindLabel = a.kind === "api" ? "API" : "UI";
      const extras = [];
      if (a.allowed_scripts?.length) extras.push(`scripts: ${a.allowed_scripts.join(", ")}`);
      if (a.allowed_services?.length) extras.push(`services: ${a.allowed_services.join(", ")}`);
      if (a.cors_origins?.length) extras.push(`CORS: ${a.cors_origins.join(", ")}`);
      if (a.rate_limit_per_min) extras.push(`${a.rate_limit_per_min}/min`);
      if (a.allow_get_invoke) extras.push("GET+POST");
      const metaLine = `/apps/${a.slug} -> ${a.target} · ${a.hit_count || 0} hit${a.hit_count === 1 ? "" : "s"}${extras.length ? ` · ${extras.join(" · ")}` : ""}`;
      return `
        <div class="manager-item">
          <div class="manager-item-main">
            <div class="manager-item-title">
              <span>${escapeHtml(a.name)}</span>
              <span class="status-pill running">${escapeHtml(kindLabel)}</span>
              <span class="status-pill ${visCls}">${escapeHtml(visLabel)}</span>
            </div>
            <div class="manager-item-sub" title="${escapeHtml(metaLine)}">${escapeHtml(metaLine)}</div>
          </div>
          <div class="manager-item-actions">
            ${a.kind === "ui"
              ? `<button type="button" class="tb-btn dep-act-open" data-slug="${escapeHtml(a.slug)}">Open</button>`
              : `<button type="button" class="tb-btn dep-act-curl" data-slug="${escapeHtml(a.slug)}">curl</button>`}
            <button type="button" class="tb-btn dep-act-url" data-slug="${escapeHtml(a.slug)}">URL</button>
            <button type="button" class="tb-btn dep-act-edit" data-slug="${escapeHtml(a.slug)}">Edit</button>
            <button type="button" class="tb-btn dep-act-toggle" data-slug="${escapeHtml(a.slug)}">${a.enabled ? "Pause" : "Enable"}</button>
            <button type="button" class="tb-btn danger-hover dep-act-del" data-slug="${escapeHtml(a.slug)}">Delete</button>
          </div>
        </div>`;
    }).join("");

    listEl.querySelectorAll(".dep-act-open").forEach((b) => {
      b.onclick = () => window.open(`/apps/${encodeURIComponent(b.dataset.slug)}`, "_blank", "noopener");
    });
    listEl.querySelectorAll(".dep-act-url").forEach((b) => {
      b.onclick = () => {
        const url = `${window.location.origin}/apps/${encodeURIComponent(b.dataset.slug)}`;
        copyTextToClipboard(url, `Copied ${url}`);
      };
    });
    listEl.querySelectorAll(".dep-act-curl").forEach((b) => {
      b.onclick = () => {
        const app = deployCachedApps.find((x) => x.slug === b.dataset.slug);
        const url = `${window.location.origin}/apps/${encodeURIComponent(b.dataset.slug)}`;
        const hdr = app && app.visibility === "api_key" ? ` -H "X-API-Key: YOUR_KEY"` : "";
        const cmd = `curl -X POST${hdr} -H "Content-Type: application/json" -d '{"name":"World"}' ${url}`;
        copyTextToClipboard(cmd, "Copied curl command");
      };
    });
    listEl.querySelectorAll(".dep-act-edit").forEach((b) => {
      b.onclick = () => {
        const app = deployCachedApps.find((x) => x.slug === b.dataset.slug);
        if (app) populateDeployFormForEdit(app);
      };
    });
    listEl.querySelectorAll(".dep-act-toggle").forEach((b) => {
      b.onclick = async () => {
        await api(`/api/deploy/apps/${encodeURIComponent(b.dataset.slug)}/toggle`, { method: "POST" });
        loadDeployApps();
      };
    });
    listEl.querySelectorAll(".dep-act-del").forEach((b) => {
      b.onclick = async () => {
        await api(`/api/deploy/apps/${encodeURIComponent(b.dataset.slug)}`, { method: "DELETE" });
        if (deployEditingSlug === b.dataset.slug) resetDeployAppForm();
        toast(`Deleted app '${b.dataset.slug}'`, "info");
        loadDeployApps();
      };
    });
  } catch (err) {
    if (listEl) listEl.innerHTML = `<div class="log-empty">Failed to load deployed apps: ${escapeHtml(err.message)}</div>`;
  }
}

async function loadApiKeys() {
  const listEl = document.getElementById("apikeys-list");
  if (listEl) listEl.innerHTML = `<div class="log-empty">Loading API keys...</div>`;
  try {
    const data = await api("/api/access/keys");
    const keys = data.keys || [];
    const cntEl = document.getElementById("deploy-tab-keys-count");
    if (cntEl) cntEl.textContent = String(keys.length);
    if (!listEl) return;
    if (!keys.length) {
      listEl.innerHTML = `<div class="log-empty">No scoped API keys created yet. Create one above to grant non-interactive access to specific apps, scripts, or services.</div>`;
      return;
    }
    listEl.innerHTML = keys.map((k) => {
      const pillCls = k.expired ? "err" : (k.enabled ? "ok" : "paused");
      const pillText = k.expired ? "Expired" : (k.enabled ? "Active" : "Paused");
      const scopesText = (k.scopes || []).join(", ");
      const sub = `${k.key_prefix} · scopes: ${scopesText} · ${k.use_count || 0} use${k.use_count === 1 ? "" : "s"}${k.expires_at ? ` · exp ${k.expires_at.slice(0, 10)}` : ""}`;
      return `
        <div class="manager-item">
          <div class="manager-item-main">
            <div class="manager-item-title">
              <span>${escapeHtml(k.name)}</span>
              <span class="status-pill ${pillCls}">${escapeHtml(pillText)}</span>
            </div>
            <div class="manager-item-sub" title="${escapeHtml(sub)}">${escapeHtml(sub)}</div>
          </div>
          <div class="manager-item-actions">
            <button type="button" class="tb-btn key-act-toggle" data-id="${escapeHtml(k.id)}">${k.enabled ? "Pause" : "Enable"}</button>
            <button type="button" class="tb-btn danger-hover key-act-del" data-id="${escapeHtml(k.id)}">Revoke</button>
          </div>
        </div>`;
    }).join("");

    listEl.querySelectorAll(".key-act-toggle").forEach((b) => {
      b.onclick = async () => {
        await api(`/api/access/keys/${encodeURIComponent(b.dataset.id)}/toggle`, { method: "POST" });
        loadApiKeys();
      };
    });
    listEl.querySelectorAll(".key-act-del").forEach((b) => {
      b.onclick = async () => {
        await api(`/api/access/keys/${encodeURIComponent(b.dataset.id)}`, { method: "DELETE" });
        toast("Revoked API key", "info");
        loadApiKeys();
      };
    });
  } catch (err) {
    if (listEl) listEl.innerHTML = `<div class="log-empty">Failed to load API keys: ${escapeHtml(err.message)}</div>`;
  }
}

function openDeployModal(tabName = "apps", prefill = null) {
  setDeployModalTab(tabName);
  document.getElementById("deploy-modal-overlay")?.classList.remove("hidden");
  if (prefill && prefill.target) {
    resetDeployAppForm();
    const base = prefill.target.split("/").pop().replace(/\.[^.]+$/, "");
    const slug = base.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "") || "app";
    const slugInp = document.getElementById("deploy-slug");
    const nameInp = document.getElementById("deploy-name");
    const kindSel = document.getElementById("deploy-kind");
    const targetInp = document.getElementById("deploy-target");
    if (slugInp) slugInp.value = slug;
    if (nameInp) nameInp.value = base;
    if (kindSel && prefill.kind) kindSel.value = prefill.kind;
    if (targetInp) targetInp.value = prefill.target;
  }
  loadDeployApps();
  loadApiKeys();
}

function closeDeployModal() {
  document.getElementById("deploy-modal-overlay")?.classList.add("hidden");
}


// =========================================================================
// Command Palette (Ctrl+Shift+P / Ctrl+P) & Find in Files (Ctrl+Shift+F) (#10)
// =========================================================================
let paletteItems = [];
let paletteIdx = 0;

function buildPaletteCommands() {
  const demo = typeof window !== "undefined" && !!window.__MLNB_WASM_DEMO__;
  const cmds = [
    { label: "New Notebook (.mnb)", meta: "Command", cap: "files:write", run: () => promptNewNotebook() },
    { label: "New Script / File", meta: "Command", cap: "files:write", run: () => promptNewFile() },
    { label: "New Minilang UI (.ui)", meta: "Command", cap: "files:write", run: () => promptNewUi() },
    { label: "New Folder", meta: "Command", cap: "files:write", run: () => promptNewFolder() },
    { label: "Upload Files...", meta: "Command", cap: "files:write", run: () => document.getElementById("file-upload-input")?.click() },
    { label: "Find in Files (Workspace Search)", meta: "Ctrl+Shift+F", cap: "files:read", run: () => openGrepModal() },
    { label: "Find & Replace in Active Tab", meta: "Ctrl+F / Ctrl+H", run: () => openFindReplaceBar(false) },
    { label: "Toggle Split Preview Pane", meta: "View", run: () => toggleSplitPane() },
    { label: "Jobs & Sessions Manager", meta: "Manager", cap: "jobs:manage", serverOnly: true, run: () => openJobsModal("bg") },
    { label: "Live Service Bus Inspector", meta: "Services", cap: "services:manage", serverOnly: true, run: () => openJobsModal("services") },
    { label: "Active Kernel Sessions", meta: "Manager", cap: "kernel:exec", serverOnly: true, run: () => openJobsModal("sessions") },
    { label: "Scheduled Jobs & Webhooks", meta: "Manager", cap: "schedules:manage", serverOnly: true, run: () => openSchedulesModal() },
    { label: "Encrypted Secrets Vault", meta: "Manager", cap: "secrets:read", serverOnly: true, run: () => openSecretsModal() },
    { label: "Deploy & Access Manager (Apps & Routes)", meta: "Deploy", cap: "admin:policy", serverOnly: true, run: () => openDeployModal("apps") },
    { label: "Scoped API Keys", meta: "Deploy", cap: "admin:policy", serverOnly: true, run: () => openDeployModal("keys") },
    { label: "Permissions & Access Policy", meta: "Security", serverOnly: true, run: () => openPermissionsModal() },
    { label: "Save Active Tab", meta: "Ctrl+S", cap: "files:write", run: () => saveActiveTab() },
    { label: "Notebook Checkpoints & History", meta: "Notebook", cap: "files:read", run: () => openCheckpointsModal() },
    { label: "Run All Cells", meta: "Notebook", cap: "kernel:exec", run: () => runAllCells() },
    { label: "Run Cells Above", meta: "Notebook", cap: "kernel:exec", run: () => runCellsAbove() },
    { label: "Run Cells Below", meta: "Notebook", cap: "kernel:exec", run: () => runCellsBelow() },
    { label: "Restart Active Kernel", meta: "Kernel", cap: "kernel:exec", run: () => restartKernel() },
    { label: "Interrupt Active Kernel", meta: "Kernel", cap: "kernel:exec", run: () => interruptKernel() },
    { label: "Toggle Debugger", meta: "Debug", cap: "kernel:exec", serverOnly: true, run: () => toggleDebugDrawer() },
    { label: "Debug Current Script / Cell", meta: "Debug", cap: "kernel:exec", serverOnly: true, run: () => startDebuggingActive() },
    { label: "Toggle Variable Inspector", meta: "View", cap: "kernel:exec", run: () => document.getElementById("btn-toggle-vars")?.click() },
    { label: "Toggle Sidebar", meta: "Ctrl+B", run: () => document.getElementById("btn-toggle-sidebar")?.click() },
    { label: "Toggle Light / Dark Theme", meta: "View", run: () => document.getElementById("btn-theme")?.click() },
    { label: "Refresh File Explorer", meta: "Files", run: () => loadDirectory() },
  ];
  if (demo) {
    cmds.push({
      label: "Reset Demo Workspace",
      meta: "WASM Demo",
      run: () => window.MlnbDemo?.resetDemoWorkspace(),
    });
  }
  return cmds.filter((c) => (!demo || !c.serverOnly) && (!c.cap || hasCap(c.cap)));
}

let paletteFileTimer = null;
async function updatePaletteList(query) {
  const q = (query || "").trim().toLowerCase();
  const cmds = buildPaletteCommands().filter((c) => !q || c.label.toLowerCase().includes(q) || c.meta.toLowerCase().includes(q));
  let fileHits = [];
  if (q.length >= 1) {
    try {
      const res = await api(`/api/files/search?q=${encodeURIComponent(q)}`);
      fileHits = (res.entries || []).filter((e) => e.kind === "file").slice(0, 15).map((e) => ({
        label: e.name,
        meta: e.path,
        run: () => openPathInTab(e.path),
      }));
    } catch { /* ignore */ }
  } else {
    fileHits = state.dirEntries.filter((e) => e.kind === "file").slice(0, 8).map((e) => ({
      label: e.name,
      meta: e.path,
      run: () => openPathInTab(e.path),
    }));
  }
  paletteItems = [...cmds, ...fileHits];
  paletteIdx = 0;
  renderPaletteItems();
}

function renderPaletteItems() {
  const listEl = document.getElementById("cmd-palette-list");
  if (!paletteItems.length) {
    listEl.innerHTML = `<div class="log-empty">No matching commands or files.</div>`;
    return;
  }
  listEl.innerHTML = paletteItems.map((item, i) => `
    <button type="button" class="cmd-palette-item${i === paletteIdx ? " selected" : ""}" data-pidx="${i}">
      <span>${escapeHtml(item.label)}</span>
      <span class="cmd-palette-meta">${escapeHtml(item.meta)}</span>
    </button>`).join("");
  listEl.querySelectorAll(".cmd-palette-item").forEach((btn) => {
    btn.onclick = () => {
      const item = paletteItems[Number(btn.dataset.pidx)];
      closeCommandPalette();
      item?.run();
    };
  });
}

function openCommandPalette(initial = "") {
  const ov = document.getElementById("cmd-palette-overlay");
  const inp = document.getElementById("cmd-palette-input");
  ov?.classList.remove("hidden");
  if (inp) {
    inp.value = initial;
    inp.focus();
    updatePaletteList(initial);
  }
}
function closeCommandPalette() {
  document.getElementById("cmd-palette-overlay")?.classList.add("hidden");
}

function openGrepModal() {
  const ov = document.getElementById("grep-modal-overlay");
  ov?.classList.remove("hidden");
  document.getElementById("grep-input")?.focus();
}
function closeGrepModal() {
  document.getElementById("grep-modal-overlay")?.classList.add("hidden");
}
async function runWorkspaceGrep() {
  const q = document.getElementById("grep-input").value.trim();
  const ext = document.getElementById("grep-ext").value.trim();
  const cs = document.getElementById("grep-case").checked;
  const statusEl = document.getElementById("grep-status");
  const resEl = document.getElementById("grep-results");
  if (!q) {
    resEl.innerHTML = `<div class="log-empty">Enter a search term.</div>`;
    statusEl.textContent = "";
    return;
  }
  statusEl.textContent = "Searching...";
  try {
    const qs = new URLSearchParams({ q, case: cs ? "true" : "false" });
    if (ext) qs.set("ext", ext);
    const data = await api(`/api/files/grep?${qs}`);
    const hits = data.matches || [];
    statusEl.textContent = `${hits.length} match${hits.length === 1 ? "" : "es"}`;
    if (!hits.length) {
      resEl.innerHTML = `<div class="log-empty">No matches found for "${escapeHtml(q)}".</div>`;
      return;
    }
    resEl.innerHTML = hits.map((m, idx) => {
      const pre = escapeHtml(m.text.slice(0, m.match_start));
      const mid = escapeHtml(m.text.slice(m.match_start, m.match_end));
      const post = escapeHtml(m.text.slice(m.match_end));
      const loc = m.cell_index != null
        ? `${m.path} · Cell ${m.cell_index + 1} · Line ${m.line}`
        : `${m.path}:${m.line}:${m.col}`;
      return `
        <div class="grep-row" data-gidx="${idx}">
          <div class="grep-row-loc">${escapeHtml(loc)}</div>
          <div class="grep-row-text">${pre}<span class="grep-highlight">${mid}</span>${post}</div>
        </div>`;
    }).join("");
    resEl.querySelectorAll(".grep-row").forEach((row) => {
      row.onclick = async () => {
        const hit = hits[Number(row.dataset.gidx)];
        closeGrepModal();
        await openPathInTab(hit.path);
        const tab = activeTab();
        if (tab?.kind === "notebook" && hit.cell_id) {
          selectCell(hit.cell_id, true);
        } else if (tab?.kind === "file") {
          const ta = document.getElementById("file-editor-textarea");
          if (ta) {
            const lines = (ta.value || "").split("\n");
            let pos = 0;
            for (let i = 0; i < Math.min(hit.line - 1, lines.length); i++) pos += lines[i].length + 1;
            pos += Math.max(0, hit.col - 1);
            ta.focus();
            ta.setSelectionRange(pos, pos + q.length);
          }
        }
      };
    });
  } catch (err) {
    statusEl.textContent = "";
    resEl.innerHTML = `<div class="log-empty">Search failed: ${escapeHtml(err.message)}</div>`;
  }
}

export function initManagers() {
  document.getElementById("btn-open-jobs")?.addEventListener("click", () => openJobsModal("bg"));
  document.getElementById("btn-manage-sessions")?.addEventListener("click", () => openJobsModal("sessions"));
  document.getElementById("jobs-modal-close")?.addEventListener("click", closeJobsModal);
  document.getElementById("jobs-modal-overlay")?.addEventListener("click", (e) => {
    if (e.target.id === "jobs-modal-overlay") closeJobsModal();
  });
  document.getElementById("jobs-tab-bg")?.addEventListener("click", () => setJobsModalTab("bg"));
  document.getElementById("jobs-tab-services")?.addEventListener("click", () => setJobsModalTab("services"));
  document.getElementById("jobs-tab-sessions")?.addEventListener("click", () => setJobsModalTab("sessions"));

  // Live Service Bus Inspector controls
  document.getElementById("bus-filter-service")?.addEventListener("input", (e) => {
    busState.filterService = e.target.value;
    renderBusEvents();
  });
  document.getElementById("bus-filter-topic")?.addEventListener("input", (e) => {
    busState.filterTopic = e.target.value;
    renderBusEvents();
  });
  document.getElementById("bus-toggle-stream")?.addEventListener("click", (e) => {
    busState.paused = !busState.paused;
    e.target.textContent = busState.paused ? "Resume" : "Pause";
    if (busState.paused) {
      disconnectBusStream();
      const badge = document.getElementById("bus-live-badge");
      if (badge) { badge.textContent = "Paused"; badge.className = "status-pill paused"; }
    } else {
      loadBusHistory();
      connectBusStream();
    }
  });
  document.getElementById("bus-clear-btn")?.addEventListener("click", async () => {
    try {
      await api("/api/services/bus/clear", { method: "POST" });
      busState.events = [];
      renderBusEvents();
      toast("Cleared service bus history", "info");
    } catch (err) {
      toast(`Failed to clear bus: ${err.message}`, "error");
    }
  });
  document.getElementById("bus-test-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const mode = document.getElementById("bus-test-mode").value;
    const svc = document.getElementById("bus-test-service").value.trim();
    const topic = document.getElementById("bus-test-topic").value.trim();
    const rawData = document.getElementById("bus-test-data").value.trim();
    const resEl = document.getElementById("bus-test-result");
    let data = null;
    if (rawData) {
      try { data = JSON.parse(rawData); } catch (err) {
        toast(`Invalid JSON payload: ${err.message}`, "error");
        return;
      }
    }
    if (resEl) {
      resEl.classList.remove("hidden");
      resEl.textContent = `Dispatching ${mode} -> ${svc}/${topic}...`;
    }
    try {
      let endpoint = `/api/services/${encodeURIComponent(svc)}/send`;
      let payload = { topic, data, from: "bus-inspector" };
      if (mode === "call") {
        endpoint = `/api/services/${encodeURIComponent(svc)}/call`;
        payload = { topic, data, from: "bus-inspector", timeout_ms: 10000 };
      } else if (mode === "broadcast") {
        endpoint = `/api/services/${encodeURIComponent(svc)}/emit`;
        payload = { topic, data };
      }
      const resp = await api(endpoint, { method: "POST", body: JSON.stringify(payload) });
      if (resEl) {
        resEl.textContent = JSON.stringify(resp, null, 2);
      }
      toast(`Dispatched ${mode} to '${svc}'`, "success");
    } catch (err) {
      if (resEl) resEl.textContent = `Error: ${err.message}`;
      toast(`Bus ${mode} failed: ${err.message}`, "error");
    }
  });
  document.getElementById("service-launch-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const script = document.getElementById("svc-script").value.trim();
    const name = document.getElementById("svc-name").value.trim() || null;
    const rawParams = document.getElementById("svc-params").value.trim();
    let params = null;
    if (rawParams) {
      try {
        params = JSON.parse(rawParams);
      } catch (err) {
        toast(`Invalid JSON params: ${err.message}`, "error");
        return;
      }
    }
    try {
      const res = await api("/api/services", {
        method: "POST",
        body: JSON.stringify({ script, name, params, replace: true }),
      });
      toast(`Started service '${res.service.name}'`, "success");
      document.getElementById("svc-name").value = "";
      document.getElementById("svc-script").value = "";
      document.getElementById("svc-params").value = "";
      loadJobsAndSessions();
    } catch (err) {
      toast(`Failed to start service: ${err.message}`, "error");
    }
  });
  document.getElementById("ftb-service")?.addEventListener("click", async () => {
    const tab = activeTab();
    if (!tab || tab.kind !== "file" || !tab.path) return;
    if (tab.dirty) await saveActiveTab();
    const parsed = parseRunParamsJson(tab._paramsText || "");
    if (!parsed.ok) {
      toast(`Invalid Params JSON: ${parsed.error}`, "error");
      openFileParamsPanel(tab, true);
      return;
    }
    const defaultName = tab.title.replace(/\.[^.]+$/, "");
    const chosen = await showModal({
      title: "Start Background Service",
      bodyHtml: `<p style="margin:0 0 8px;color:var(--text-secondary)">Run <code>${escapeHtml(tab.path)}</code> as a persistent service accessible by UIs via <code>service::on / send / call</code>:</p>`,
      confirmText: "Start Service",
      inputValue: defaultName,
    });
    if (!chosen || !chosen.trim()) return;
    try {
      const res = await api("/api/services", {
        method: "POST",
        body: JSON.stringify({
          script: tab.path,
          name: chosen.trim(),
          params: parsed.params || {},
          replace: true,
        }),
      });
      toast(`Service '${res.service.name}' is running`, "success");
      openJobsModal("services");
    } catch (err) {
      toast(`Failed to start service: ${err.message}`, "error");
    }
  });
  document.getElementById("jobs-refresh-btn")?.addEventListener("click", loadJobsAndSessions);
  document.getElementById("jobs-clear-btn")?.addEventListener("click", async () => {
    const res = await api("/api/jobs/clear", { method: "POST" });
    toast(`Cleared ${res.cleared || 0} finished job(s)`, "info");
    loadJobsAndSessions();
  });
  document.getElementById("job-launch-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const script = document.getElementById("job-script").value.trim();
    const name = document.getElementById("job-name").value.trim() || null;
    const rawParams = document.getElementById("job-params").value.trim();
    let params = null;
    if (rawParams) {
      try {
        params = JSON.parse(rawParams);
      } catch (err) {
        toast(`Invalid JSON params: ${err.message}`, "error");
        return;
      }
    }
    try {
      const res = await api("/api/jobs", {
        method: "POST",
        body: JSON.stringify({ script, name, params, source: "ui" }),
      });
      document.getElementById("job-script").value = "";
      document.getElementById("job-name").value = "";
      document.getElementById("job-params").value = "";
      toast(`Launched ${res.job.id}`, "success");
      loadJobsAndSessions();
    } catch (err) {
      toast(`Launch failed: ${err.message}`, "error");
    }
  });

  // Periodic lightweight badge sync for background jobs
  setInterval(() => {
    if (!authState.required || authState.user) refreshJobsBadge();
  }, 5000);


  document.getElementById("btn-open-schedules")?.addEventListener("click", () => openSchedulesModal());
  document.getElementById("schedules-modal-close")?.addEventListener("click", closeSchedulesModal);
  document.getElementById("schedules-modal-overlay")?.addEventListener("click", (e) => {
    if (e.target.id === "schedules-modal-overlay") closeSchedulesModal();
  });
  document.getElementById("schedule-create-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = document.getElementById("sched-name").value.trim();
    const script = document.getElementById("sched-script").value.trim();
    const cron = document.getElementById("sched-cron").value.trim() || null;
    const ivRaw = document.getElementById("sched-interval").value.trim();
    const interval_secs = ivRaw ? Number(ivRaw) : null;
    try {
      await api("/api/schedules", {
        method: "POST",
        body: JSON.stringify({ name: name || null, script, cron, interval_secs, enabled: true }),
      });
      document.getElementById("sched-name").value = "";
      document.getElementById("sched-script").value = "";
      document.getElementById("sched-cron").value = "";
      document.getElementById("sched-interval").value = "";
      toast("Schedule created", "success");
      loadSchedulesList();
    } catch (err) {
      toast(`Create schedule failed: ${err.message}`, "error");
    }
  });


  document.getElementById("btn-open-secrets")?.addEventListener("click", openSecretsModal);
  document.getElementById("secrets-modal-close")?.addEventListener("click", closeSecretsModal);
  document.getElementById("secrets-modal-overlay")?.addEventListener("click", (e) => {
    if (e.target.id === "secrets-modal-overlay") closeSecretsModal();
  });
  document.getElementById("secret-create-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = document.getElementById("secret-name").value.trim();
    const value = document.getElementById("secret-value").value;
    const description = document.getElementById("secret-desc").value.trim();
    try {
      await api(`/api/secrets/${encodeURIComponent(name)}`, {
        method: "PUT",
        body: JSON.stringify({ value, description }),
      });
      document.getElementById("secret-name").value = "";
      document.getElementById("secret-value").value = "";
      document.getElementById("secret-desc").value = "";
      toast(`Saved encrypted secret ${name}`, "success");
      loadSecretsList();
    } catch (err) {
      toast(`Failed to save secret: ${err.message}`, "error");
    }
  });

  // Deploy & Access Control Modal (Apps & Scoped API Keys)
  document.getElementById("btn-open-deploy")?.addEventListener("click", () => openDeployModal("apps"));
  document.getElementById("deploy-modal-close")?.addEventListener("click", closeDeployModal);
  document.getElementById("deploy-modal-overlay")?.addEventListener("click", (e) => {
    if (e.target.id === "deploy-modal-overlay") closeDeployModal();
  });
  document.getElementById("deploy-tab-apps")?.addEventListener("click", () => setDeployModalTab("apps"));
  document.getElementById("deploy-tab-keys")?.addEventListener("click", () => setDeployModalTab("keys"));
  document.getElementById("deploy-app-cancel")?.addEventListener("click", resetDeployAppForm);
  document.getElementById("deploy-app-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const slug = document.getElementById("deploy-slug").value.trim().toLowerCase();
    const name = document.getElementById("deploy-name").value.trim();
    const kind = document.getElementById("deploy-kind").value;
    const visibility = document.getElementById("deploy-visibility").value;
    const target = document.getElementById("deploy-target").value.trim();
    const description = document.getElementById("deploy-desc").value.trim();
    const allowed_scripts = splitCsvInput(document.getElementById("deploy-allowed-scripts").value);
    const allowed_services = splitCsvInput(document.getElementById("deploy-allowed-services").value);
    const cors_origins = splitCsvInput(document.getElementById("deploy-cors").value);
    const rlRaw = document.getElementById("deploy-rate-limit").value.trim();
    const rate_limit_per_min = rlRaw ? Number(rlRaw) : null;
    const hide_workbench_chrome = !!document.getElementById("deploy-hide-chrome")?.checked;
    const allow_get_invoke = !!document.getElementById("deploy-allow-get")?.checked;

    try {
      if (deployEditingSlug) {
        await api(`/api/deploy/apps/${encodeURIComponent(deployEditingSlug)}`, {
          method: "PUT",
          body: JSON.stringify({
            name: name || slug,
            description,
            kind,
            target,
            visibility,
            hide_workbench_chrome,
            allowed_scripts,
            allowed_services,
            allow_get_invoke,
            cors_origins,
            rate_limit_per_min,
          }),
        });
        toast(`Updated app '${deployEditingSlug}'`, "success");
      } else {
        await api("/api/deploy/apps", {
          method: "POST",
          body: JSON.stringify({
            slug,
            name: name || null,
            description: description || null,
            kind,
            target,
            visibility,
            enabled: true,
            hide_workbench_chrome,
            allowed_scripts,
            allowed_services,
            allow_get_invoke,
            cors_origins,
            rate_limit_per_min,
          }),
        });
        toast(`Deployed /apps/${slug}`, "success");
      }
      resetDeployAppForm();
      loadDeployApps();
    } catch (err) {
      toast(`Deploy failed: ${err.message}`, "error");
    }
  });

  document.querySelectorAll("#deploy-pane-keys .scope-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const inp = document.getElementById("apikey-scopes");
      if (!inp) return;
      const scope = chip.dataset.scope;
      const cur = splitCsvInput(inp.value);
      if (!cur.includes(scope)) cur.push(scope);
      inp.value = cur.join(", ");
    });
  });

  document.getElementById("apikey-create-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = document.getElementById("apikey-name").value.trim();
    const scopes = splitCsvInput(document.getElementById("apikey-scopes").value);
    const expRaw = document.getElementById("apikey-expires").value.trim();
    const expires_in_days = expRaw ? Number(expRaw) : null;
    try {
      const res = await api("/api/access/keys", {
        method: "POST",
        body: JSON.stringify({ name, scopes, expires_in_days }),
      });
      latestCreatedApiKey = res.key || "";
      const valEl = document.getElementById("apikey-created-value");
      if (valEl) valEl.textContent = latestCreatedApiKey;
      document.getElementById("apikey-created-banner")?.classList.remove("hidden");
      document.getElementById("apikey-name").value = "";
      document.getElementById("apikey-scopes").value = "";
      document.getElementById("apikey-expires").value = "";
      toast(`Created API key '${name}'`, "success");
      loadApiKeys();
    } catch (err) {
      toast(`Failed to create API key: ${err.message}`, "error");
    }
  });

  document.getElementById("apikey-copy-btn")?.addEventListener("click", () => {
    if (latestCreatedApiKey) copyTextToClipboard(latestCreatedApiKey, "Copied API key");
  });
  document.getElementById("apikey-copy-curl-btn")?.addEventListener("click", () => {
    if (latestCreatedApiKey) {
      copyTextToClipboard(
        `curl -H "X-API-Key: ${latestCreatedApiKey}" ${window.location.origin}/apps`,
        "Copied curl example"
      );
    }
  });
  document.getElementById("apikey-dismiss-btn")?.addEventListener("click", () => {
    latestCreatedApiKey = "";
    document.getElementById("apikey-created-banner")?.classList.add("hidden");
  });



  document.getElementById("btn-open-permissions")?.addEventListener("click", openPermissionsModal);
  document.getElementById("permissions-modal-close")?.addEventListener("click", closePermissionsModal);
  document.getElementById("permissions-modal-overlay")?.addEventListener("click", (e) => {
    if (e.target.id === "permissions-modal-overlay") closePermissionsModal();
  });
  document.getElementById("perm-reload-policy-btn")?.addEventListener("click", () => {
    loadPermissionsPolicyEditor();
    toast("Reloaded policy from server", "info");
  });
  document.getElementById("perm-save-policy-btn")?.addEventListener("click", async () => {
    const ta = document.getElementById("perm-policy-textarea");
    const statusEl = document.getElementById("perm-policy-status");
    if (!ta) return;
    let parsed;
    try {
      parsed = JSON.parse(ta.value);
    } catch (err) {
      if (statusEl) statusEl.textContent = `Invalid JSON: ${err.message}`;
      toast(`Invalid policy JSON: ${err.message}`, "error");
      return;
    }
    try {
      await api("/api/permissions/policy", {
        method: "PUT",
        body: JSON.stringify(parsed),
      });
      await refreshPermissions();
      await loadPermissionsModal();
      if (statusEl) statusEl.textContent = "Policy saved and applied live";
      toast("Permissions policy saved & applied", "success");
    } catch (err) {
      if (statusEl) statusEl.textContent = `Save failed: ${err.message}`;
      toast(`Failed to save policy: ${err.message}`, "error");
    }
  });
  document.getElementById("perm-sim-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const resEl = document.getElementById("perm-sim-result");
    const username = document.getElementById("perm-sim-user")?.value.trim() || "";
    const groupsRaw = document.getElementById("perm-sim-groups")?.value || "";
    const groups = groupsRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const capability = document.getElementById("perm-sim-cap")?.value || "files:read";
    const path = document.getElementById("perm-sim-path")?.value.trim() || null;
    const service = document.getElementById("perm-sim-service")?.value.trim() || null;
    try {
      const resp = await api("/api/permissions/check", {
        method: "POST",
        body: JSON.stringify({ username, groups, capability, path, service }),
      });
      const d = resp.decision || {};
      if (resEl) {
        resEl.classList.remove("hidden", "allowed", "denied");
        resEl.classList.add(d.allowed ? "allowed" : "denied");
        const rolesStr = (d.roles || []).join(", ") || "none";
        resEl.innerHTML = `<strong>${d.allowed ? "ALLOWED" : "DENIED"}</strong> · Roles: <code>${escapeHtml(rolesStr)}</code> · ${escapeHtml(d.reason || "")}`;
      }
    } catch (err) {
      if (resEl) {
        resEl.classList.remove("hidden", "allowed");
        resEl.classList.add("denied");
        resEl.textContent = `Evaluation failed: ${err.message}`;
      }
    }
  });

  document.getElementById("btn-command-palette")?.addEventListener("click", () => openCommandPalette());
  document.getElementById("cmd-palette-overlay")?.addEventListener("click", (e) => {
    if (e.target.id === "cmd-palette-overlay") closeCommandPalette();
  });
  document.getElementById("cmd-palette-input")?.addEventListener("input", (e) => {
    clearTimeout(paletteFileTimer);
    paletteFileTimer = setTimeout(() => updatePaletteList(e.target.value), 80);
  });
  document.getElementById("cmd-palette-input")?.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { closeCommandPalette(); return; }
    if (e.key === "ArrowDown" && paletteItems.length) {
      e.preventDefault();
      paletteIdx = (paletteIdx + 1) % paletteItems.length;
      renderPaletteItems();
    } else if (e.key === "ArrowUp" && paletteItems.length) {
      e.preventDefault();
      paletteIdx = (paletteIdx - 1 + paletteItems.length) % paletteItems.length;
      renderPaletteItems();
    } else if (e.key === "Enter" && paletteItems[paletteIdx]) {
      e.preventDefault();
      const item = paletteItems[paletteIdx];
      closeCommandPalette();
      item.run();
    }
  });

  // Find in Files (Grep) Modal

  document.getElementById("btn-find-in-files")?.addEventListener("click", openGrepModal);
  document.getElementById("grep-modal-close")?.addEventListener("click", closeGrepModal);
  document.getElementById("grep-modal-overlay")?.addEventListener("click", (e) => {
    if (e.target.id === "grep-modal-overlay") closeGrepModal();
  });
  document.getElementById("grep-run-btn")?.addEventListener("click", runWorkspaceGrep);
  document.getElementById("grep-input")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); runWorkspaceGrep(); }
    else if (e.key === "Escape") closeGrepModal();
  });
}

export {
  refreshJobsBadge,
  launchBackgroundJobQuick,
  loadJobsAndSessions,
  setJobsModalTab,
  openJobsModal,
  closeJobsModal,
  loadSchedulesList,
  openSchedulesModal,
  closeSchedulesModal,
  loadSecretsList,
  openSecretsModal,
  closeSecretsModal,
  loadDeployApps,
  loadApiKeys,
  openDeployModal,
  closeDeployModal,
  buildPaletteCommands,
  updatePaletteList,
  renderPaletteItems,
  openCommandPalette,
  closeCommandPalette,
  openGrepModal,
  closeGrepModal,
  runWorkspaceGrep,
};
