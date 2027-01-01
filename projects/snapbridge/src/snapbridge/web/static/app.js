const state = {
  step: 1,
  scan: null,
  adapters: [],
  googleOAuth: { connected: false, has_client: false, client_id: "" },
  selectedAdapterId: "google_photos",
  currentJobId: null,
  itemFilter: "",
  eventSource: null,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function goStep(step) {
  state.step = step;
  $$(".step-panel").forEach((el) => el.classList.add("hidden"));
  $(`#step-${step}`).classList.remove("hidden");
  $$(".step-tab").forEach((tab) => {
    tab.classList.toggle("active", Number(tab.dataset.step) === step);
  });
}

async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.detail || data.message || `Request failed (${res.status})`);
  }
  return data;
}

async function init() {
  const health = await api("/api/health");
  const pill = $("#ffmpeg-pill");
  if (health.ffmpeg_available) {
    pill.textContent = "FFmpeg ready";
    pill.className = "pill pill-ok";
  } else {
    pill.textContent = "FFmpeg missing (video overlays/metadata limited)";
    pill.className = "pill pill-warn";
  }

  $("#google-redirect-uri").textContent = `${window.location.origin}/api/oauth/google/callback`;
  await loadAdapters();
  bindEvents();
}

async function loadAdapters() {
  const data = await api("/api/adapters");
  state.adapters = data.adapters;
  state.googleOAuth = data.google_oauth;
  renderAdapterCards();
  selectAdapter(state.selectedAdapterId);
}

function renderAdapterCards() {
  const grid = $("#adapter-cards");
  grid.innerHTML = "";
  for (const a of state.adapters) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = `adapter-card ${a.id === state.selectedAdapterId ? "selected" : ""}`;
    card.innerHTML = `<h3>${escapeHtml(a.name)}</h3><p>${escapeHtml(a.tagline)}</p>`;
    card.addEventListener("click", () => selectAdapter(a.id));
    grid.appendChild(card);
  }
}

function selectAdapter(adapterId) {
  state.selectedAdapterId = adapterId;
  renderAdapterCards();
  const adapter = state.adapters.find((a) => a.id === adapterId);
  if (!adapter) return;

  $("#adapter-config-box").classList.remove("hidden");
  $("#adapter-config-title").textContent = `Configure ${adapter.name}`;
  $("#test-result").classList.add("hidden");

  const stepsEl = $("#setup-steps");
  stepsEl.innerHTML = adapter.setup_steps.map((s) => `<li>${escapeHtml(s)}</li>`).join("");

  const googleBox = $("#google-oauth-box");
  const badge = $("#adapter-badge");
  if (adapter.id === "google_photos") {
    googleBox.classList.remove("hidden");
    badge.classList.remove("hidden");
    if (state.googleOAuth.connected) {
      badge.textContent = "Google Photos Connected";
      badge.className = "pill pill-ok";
      $("#btn-google-disconnect").classList.remove("hidden");
    } else {
      badge.textContent = "Not Connected";
      badge.className = "pill pill-warn";
      $("#btn-google-disconnect").classList.add("hidden");
    }
  } else {
    googleBox.classList.add("hidden");
    badge.classList.add("hidden");
  }

  const fieldsEl = $("#adapter-fields");
  fieldsEl.innerHTML = "";
  for (const f of adapter.fields) {
    const wrap = document.createElement("div");
    wrap.className = "field";
    const savedVal = adapter.saved_config?.[f.key];
    const hasSecret = adapter.has_secrets?.[f.key];
    const val = savedVal !== undefined && savedVal !== "" ? savedVal : (f.default ?? "");

    if (f.field_type === "boolean") {
      wrap.innerHTML = `
        <label class="toggle">
          <input type="checkbox" data-field="${f.key}" ${val ? "checked" : ""} />
          <span><strong>${escapeHtml(f.label)}</strong> — ${escapeHtml(f.help_text || "")}</span>
        </label>`;
    } else if (f.field_type === "select") {
      const opts = (f.options || [])
        .map((o) => `<option value="${escapeHtml(o.value)}" ${o.value === val ? "selected" : ""}>${escapeHtml(o.label)}</option>`)
        .join("");
      wrap.innerHTML = `
        <label>${escapeHtml(f.label)}</label>
        <select data-field="${f.key}">${opts}</select>
        ${f.help_text ? `<div class="help">${escapeHtml(f.help_text)}</div>` : ""}`;
    } else {
      const inputType = f.field_type === "password" ? "password" : "text";
      const ph = hasSecret ? "Saved locally (leave blank to reuse)" : (f.placeholder || "");
      wrap.innerHTML = `
        <label>${escapeHtml(f.label)}${f.required ? " *" : ""}</label>
        <input type="${inputType}" data-field="${f.key}" value="${escapeHtml(String(val))}" placeholder="${escapeHtml(ph)}" />
        ${f.help_text ? `<div class="help">${escapeHtml(f.help_text)}</div>` : ""}`;
    }
    fieldsEl.appendChild(wrap);
  }
}

function readAdapterConfig() {
  const cfg = {};
  $$("#adapter-fields [data-field]").forEach((el) => {
    const key = el.dataset.field;
    cfg[key] = el.type === "checkbox" ? el.checked : el.value.trim();
  });
  return cfg;
}

function readOptions() {
  return {
    merge_overlays: $("#opt-overlays").checked,
    use_local_timezone: $("#opt-tz").checked,
    deduplicate: $("#opt-dedupe").checked,
    media_filter: $("#opt-filter").value,
    album_name: readAdapterConfig().album_name || "Snapchat Memories",
  };
}

function renderScanSummary(summary) {
  state.scan = summary;
  $("#scan-error").classList.add("hidden");
  $("#scan-result").classList.remove("hidden");

  const gpsPct = summary.total_items ? Math.round((summary.with_gps / summary.total_items) * 100) : 0;
  const span = summary.earliest_utc && summary.latest_utc
    ? `${summary.earliest_utc.slice(0, 10)} → ${summary.latest_utc.slice(0, 10)}`
    : "Unknown";

  $("#scan-stats").innerHTML = [
    ["Format", summary.export_format.replace("_", " ")],
    ["Total Memories", summary.total_items],
    ["Photos / Videos", `${summary.images} / ${summary.videos}`],
    ["Overlays to Merge", summary.with_overlays],
    ["GPS Coverage", `${gpsPct}%`],
    ["Date Range", span],
  ]
    .map(([l, v]) => `<div class="stat"><div class="label">${escapeHtml(l)}</div><div class="value">${escapeHtml(String(v))}</div></div>`)
    .join("");

  const warnBox = $("#scan-warnings");
  warnBox.innerHTML = (summary.warnings || [])
    .map((w) => `<div class="alert alert-warn">${escapeHtml(w)}</div>`)
    .join("");

  $("#btn-to-step-3").disabled = summary.total_items === 0;
}

async function scanPaths() {
  const lines = $("#local-paths").value.split("\n").map((s) => s.trim()).filter(Boolean);
  if (!lines.length) {
    showScanError("Enter at least one local file or folder path.");
    return;
  }
  try {
    const summary = await api("/api/scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paths: lines }),
    });
    renderScanSummary(summary);
  } catch (err) {
    showScanError(err.message);
  }
}

async function uploadFiles(fileList) {
  if (!fileList || !fileList.length) return;
  $("#dropzone-label").textContent = `Uploading & scanning ${fileList.length} file(s)…`;
  const form = new FormData();
  for (const f of fileList) form.append("files", f);
  try {
    const summary = await api("/api/upload-export", { method: "POST", body: form });
    $("#local-paths").value = summary.sources.join("\n");
    renderScanSummary(summary);
  } catch (err) {
    showScanError(err.message);
  } finally {
    $("#dropzone-label").textContent = "Drop export files here or click to browse";
  }
}

function showScanError(msg) {
  const box = $("#scan-error");
  box.textContent = msg;
  box.classList.remove("hidden");
}

async function connectGooglePhotos() {
  const cfg = readAdapterConfig();
  if (cfg.client_id && cfg.client_secret) {
    await api("/api/oauth/google/credentials", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: cfg.client_id, client_secret: cfg.client_secret }),
    });
  } else if (!state.googleOAuth.has_client) {
    showTestResult(false, "Import client_secret_*.json or fill in Client ID & Client Secret first.");
    return;
  }
  window.open("/api/oauth/google/start", "snapbridge-google-oauth", "width=540,height=700");
}

function showTestResult(ok, msg) {
  const el = $("#test-result");
  el.textContent = msg;
  el.className = `alert ${ok ? "alert-ok" : "alert-error"}`;
  el.classList.remove("hidden");
}

async function testSelectedAdapter() {
  try {
    const cfg = readAdapterConfig();
    if (state.selectedAdapterId === "google_photos" && cfg.client_id && cfg.client_secret) {
      await api("/api/oauth/google/credentials", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: cfg.client_id, client_secret: cfg.client_secret }),
      });
    }
    const res = await api(`/api/adapters/${state.selectedAdapterId}/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config: cfg }),
    });
    showTestResult(res.ok, res.message);
  } catch (err) {
    showTestResult(false, err.message);
  }
}

async function startMigration() {
  if (!state.scan || !state.scan.sources?.length) {
    goStep(2);
    showScanError("Scan an export before starting migration.");
    return;
  }
  try {
    const data = await api("/api/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        paths: state.scan.sources,
        adapter_id: state.selectedAdapterId,
        adapter_config: readAdapterConfig(),
        options: readOptions(),
        auto_start: true,
      }),
    });
    openJob(data.job.id);
  } catch (err) {
    showTestResult(false, err.message);
  }
}

function openJob(jobId) {
  state.currentJobId = jobId;
  goStep(4);
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }

  const es = new EventSource(`/api/jobs/${jobId}/events`);
  state.eventSource = es;
  es.onmessage = (evt) => {
    const payload = JSON.parse(evt.data);
    if (payload.job) renderJob(payload.job);
    if (["completed", "failed", "paused", "quota_paused", "error"].includes(payload.type)) {
      loadJobItems();
    }
  };
  es.onerror = () => {
    es.close();
    refreshJobOnce();
  };
  refreshJobOnce();
  loadJobItems();
}

async function refreshJobOnce() {
  if (!state.currentJobId) return;
  const data = await api(`/api/jobs/${state.currentJobId}`);
  renderJob(data.job);
}

function renderJob(job) {
  const c = job.counts || {};
  const total = Math.max(1, c.total || job.total_items || 0);
  const procDone = (c.processed_done || 0) + (c.processed_skipped || 0) + (c.processed_failed || 0);
  const uploadTarget = Math.max(1, c.processed_done || total);
  const upDone = (c.uploaded_done || 0) + (c.uploaded_skipped || 0) + (c.uploaded_failed || 0);

  const procPct = c.total ? Math.min(100, Math.round((procDone / total) * 100)) : 0;
  const upPct = c.processed_done ? Math.min(100, Math.round((upDone / uploadTarget) * 100)) : 0;

  $("#proc-pct").textContent = `${procPct}%`;
  $("#proc-bar").style.width = `${procPct}%`;
  $("#up-pct").textContent = `${upPct}%`;
  $("#up-bar").style.width = `${upPct}%`;

  $("#job-meta").textContent = `${job.id} • Adapter: ${job.adapter_id} • Format: ${job.export_format}`;

  const pill = $("#job-status-pill");
  pill.textContent = job.status.replace("_", " ").toUpperCase();
  pill.className = "pill " + (
    job.status === "completed" ? "pill-ok"
    : job.status === "quota_paused" || job.status === "paused" ? "pill-warn"
    : job.status === "failed" ? "pill-err"
    : "pill-muted"
  );

  const banner = $("#job-banner");
  if (job.error_message) {
    banner.textContent = job.error_message;
    banner.className = `alert ${job.status === "quota_paused" ? "alert-warn" : "alert-error"}`;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }

  const failedTotal = (c.processed_failed || 0) + (c.uploaded_failed || 0);
  $("#job-stats").innerHTML = [
    ["Total", c.total || 0],
    ["Processed", c.processed_done || 0],
    ["Uploaded", c.uploaded_done || 0],
    ["Overlays Merged", c.overlays_merged || 0],
    ["Skipped Dupes", (c.processed_skipped || 0) + (c.uploaded_skipped || 0)],
    ["Failed", failedTotal],
  ]
    .map(([l, v]) => `<div class="stat"><div class="label">${l}</div><div class="value">${v}</div></div>`)
    .join("");

  const isRunning = job.status === "running";
  $("#btn-pause").classList.toggle("hidden", !isRunning);
  $("#btn-resume").classList.toggle("hidden", !["paused", "quota_paused", "ready"].includes(job.status));
  $("#btn-retry").classList.toggle("hidden", isRunning || failedTotal === 0);
}

async function loadJobItems() {
  if (!state.currentJobId) return;
  const q = state.itemFilter ? `?status=${encodeURIComponent(state.itemFilter)}&limit=200` : "?limit=200";
  const data = await api(`/api/jobs/${state.currentJobId}/items${q}`);
  const tbody = $("#items-tbody");
  if (!data.items.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">No items match this filter yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = data.items
    .map((it) => `
      <tr>
        <td>${escapeHtml(it.staged_filename || it.source?.original_name || it.item_key)}</td>
        <td>${escapeHtml(it.media_type)}</td>
        <td>${escapeHtml(it.capture_utc || "—")}</td>
        <td>${escapeHtml(it.process_status)}</td>
        <td>${escapeHtml(it.upload_status)}</td>
        <td class="muted">${escapeHtml(it.error || it.remote_id || "")}</td>
      </tr>`)
    .join("");
}

async function openHistory() {
  const panel = $("#history-panel");
  panel.classList.remove("hidden");
  const data = await api("/api/jobs");
  const list = $("#history-list");
  if (!data.jobs.length) {
    list.innerHTML = `<p class="muted">No previous jobs yet.</p>`;
    return;
  }
  list.innerHTML = data.jobs
    .map((j) => `
      <div class="history-row">
        <div>
          <strong>${escapeHtml(j.id)}</strong> • ${escapeHtml(j.adapter_id)}
          <div class="muted">${escapeHtml(j.created_at)} • ${j.counts.uploaded_done}/${j.counts.total} uploaded • ${escapeHtml(j.status)}</div>
        </div>
        <button class="btn btn-ghost btn-sm" data-open-job="${escapeHtml(j.id)}" type="button">Open</button>
      </div>`)
    .join("");
  $$("[data-open-job]").forEach((btn) => {
    btn.addEventListener("click", () => {
      panel.classList.add("hidden");
      openJob(btn.dataset.openJob);
    });
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function bindEvents() {
  $$(".step-tab").forEach((t) => t.addEventListener("click", () => goStep(Number(t.dataset.step))));
  $$("[data-goto]").forEach((b) => b.addEventListener("click", () => goStep(Number(b.dataset.goto))));
  $("#btn-to-step-2").addEventListener("click", () => goStep(2));
  $("#btn-to-step-3").addEventListener("click", () => goStep(3));
  $("#btn-scan-paths").addEventListener("click", scanPaths);

  const dropzone = $("#dropzone");
  const fileInput = $("#file-input");
  fileInput.addEventListener("change", () => uploadFiles(fileInput.files));
  dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("dragover"); });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    uploadFiles(e.dataTransfer.files);
  });

  $("#btn-copy-redirect").addEventListener("click", async () => {
    await navigator.clipboard.writeText($("#google-redirect-uri").textContent);
    $("#btn-copy-redirect").textContent = "Copied!";
    setTimeout(() => ($("#btn-copy-redirect").textContent = "Copy URI"), 1500);
  });

  $("#google-json-input").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const raw = JSON.parse(await file.text());
      const res = await api("/api/oauth/google/credentials", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ raw_json: raw }),
      });
      await loadAdapters();
      showTestResult(true, `Imported Google OAuth credentials (${res.client_id.slice(0, 24)}…). Now click Connect Google Photos.`);
    } catch (err) {
      showTestResult(false, err.message);
    }
  });

  $("#btn-google-connect").addEventListener("click", connectGooglePhotos);
  $("#btn-google-disconnect").addEventListener("click", async () => {
    await api("/api/oauth/google/disconnect", { method: "POST" });
    await loadAdapters();
    showTestResult(true, "Disconnected Google Photos tokens.");
  });

  window.addEventListener("message", async (evt) => {
    if (evt.data?.type === "snapbridge-google-oauth") {
      await loadAdapters();
      if (evt.data.ok) {
        showTestResult(true, "Google Photos connected! Click 'Test Connection' or 'Start Migration'.");
      } else {
        showTestResult(false, `Google OAuth failed: ${evt.data.error || "unknown error"}`);
      }
    }
  });

  $("#btn-test-adapter").addEventListener("click", testSelectedAdapter);
  $("#btn-start-migration").addEventListener("click", startMigration);

  $("#btn-pause").addEventListener("click", async () => {
    if (state.currentJobId) await api(`/api/jobs/${state.currentJobId}/pause`, { method: "POST" });
  });
  $("#btn-resume").addEventListener("click", async () => {
    if (!state.currentJobId) return;
    await api(`/api/jobs/${state.currentJobId}/start`, { method: "POST" });
    openJob(state.currentJobId);
  });
  $("#btn-retry").addEventListener("click", async () => {
    if (!state.currentJobId) return;
    await api(`/api/jobs/${state.currentJobId}/retry-failed`, { method: "POST" });
    openJob(state.currentJobId);
  });
  $("#btn-new-run").addEventListener("click", () => goStep(2));

  $$(".item-filter").forEach((btn) => {
    btn.addEventListener("click", () => {
      $$(".item-filter").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.itemFilter = btn.dataset.filter;
      loadJobItems();
    });
  });

  $("#btn-history").addEventListener("click", openHistory);
  $("#btn-close-history").addEventListener("click", () => $("#history-panel").classList.add("hidden"));
}

init().catch((err) => console.error("SnapBridge init failed:", err));
