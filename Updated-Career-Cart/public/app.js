// Career Cart, student side.
// 1 Résumé (T4, T3) -> 2 Job posting (A1) -> 3 Keywords (A2, A3) -> 4 Tailor (T1)
// -> 5 Review and approve (R1) -> 6 Export.
// Everything the student types or decides is saved (server, encrypted) or kept
// in this browser, so an error or a reload never loses work.

import { buildDocx, buildPdf, diffWords } from "/lib/files.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const store = {
  get: (k, fallback = "") => { try { return localStorage.getItem(`cc-${k}`) ?? fallback; } catch { return fallback; } },
  set: (k, v) => { try { localStorage.setItem(`cc-${k}`, v); } catch { /* private mode */ } },
  del: (k) => { try { localStorage.removeItem(`cc-${k}`); } catch { /* private mode */ } },
};
const json = (s, fallback) => { try { return JSON.parse(s) ?? fallback; } catch { return fallback; } };
const words = (s) => (s || "").split(/\s+/).filter(Boolean).length;
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

const state = {
  token: store.get("token"),
  me: null,
  resume: null,                       // saved résumé (placeholders in place of personal details)
  pii: json(store.get("pii"), {}),    // placeholder -> real value. Lives only in this browser.
  parsed: null,                       // résumé being previewed before it's confirmed
  appId: store.get("app") || null,
  result: null,                       // keyword analysis
  analyzedPosting: "",
  overrides: new Map(),               // keyword id -> "have" | "dismissed"
  check: null,                        // "AI needs a quick check" (vague posting or big gap)
  draft: null,
  counts: { flags: 0, checks: 0, unreviewed: 0 },
  versions: [],
  regenerationsLeft: 3,
  approval: null,
  review: null,                       // human review request for this application (status timeline + feedback)
  tab: "resume",
  step: 1,
  busy: null,                         // AbortController of the running AI call
};

// ---------- API ----------

class ApiError extends Error {
  constructor(status, body) { super(body?.message || "Something went wrong."); this.status = status; this.body = body || {}; }
}

async function api(method, path, body, { signal, retry = true } = {}) {
  const res = await fetch(path, {
    method, signal,
    headers: { "Content-Type": "application/json", ...(state.token ? { "x-cc-token": state.token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401 && data?.reason === "no_session" && retry) {
    await newSession();
    return api(method, path, body, { signal, retry: false });
  }
  if (!res.ok && !(data && data.ok === false && res.status === 503 && path === "/api/analyze")) throw new ApiError(res.status, data);
  return data;
}

async function newSession() {
  const s = await fetch("/api/session", { method: "POST" }).then((r) => r.json());
  state.token = s.token;
  store.set("token", s.token);
}

function showMsg(el, text, kind) {
  el.textContent = text || "";
  el.className = `msg ${kind || ""}`;
  el.hidden = !text;
}

// ---------- steps ----------

function canEnter(n) {
  if (n >= 2 && !state.resume) return false;
  if (n === 3 && !state.result && !state.busy) return false;
  if (n >= 4 && !state.result?.isPosting) return false;
  if (n >= 5 && !state.draft) return false;
  if (n >= 6 && !state.approval) return false;
  return true;
}

function goTo(n) {
  if (!canEnter(n)) return;
  state.step = n;
  for (let i = 1; i <= 6; i++) $(`step-${i}`).hidden = i !== n;
  refreshStepper();
  if (n === 1) renderStep1();
  if (n === 2) renderStep2();
  if (n === 4) renderTailorSetup();
  if (n === 5) renderReview();
  if (n === 6) renderExport();
  updateButtons();
  ensurePolling();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function refreshStepper() {
  document.querySelectorAll(".step").forEach((b) => {
    const s = Number(b.dataset.step);
    b.classList.toggle("current", s === state.step);
    b.classList.toggle("done", s < state.step);
    b.disabled = !canEnter(s);
  });
  document.querySelectorAll(".stepper .bar").forEach((bar, i) => bar.classList.toggle("done", i + 1 < state.step));
}
document.querySelectorAll(".step").forEach((b) => b.addEventListener("click", () => goTo(Number(b.dataset.step))));

function updateButtons() {
  const hasPosting = $("posting").value.trim().length > 0;
  const n = words($("posting").value);
  const limit = state.me?.limits?.words || 1500;
  $("posting-words").textContent = hasPosting ? `(${n} of ${limit} words)` : "";
  $("posting-words").classList.toggle("warn-text", n > limit);
  $("analyze-btn").disabled = !hasPosting || Boolean(state.busy) || n > limit;
  $("confirm-note").textContent = !hasPosting ? "Add a link or paste the posting to continue."
    : n > limit ? `Over the ${limit}-word limit. Trim menus, benefits and boilerplate.` : "Check the text is the job description, then analyze.";
  $("parse-btn").disabled = !$("resume").value.trim();
  $("resume-note").textContent = $("resume").value.trim() ? "" : "Upload a file or paste your résumé to continue.";
  refreshStepper();
}

// ---------- intro ----------
const intro = $("intro");
if (intro) {
  const done = () => intro.remove();
  intro.addEventListener("click", () => { intro.classList.add("skip"); setTimeout(done, 260); });
  intro.addEventListener("animationend", (e) => { if (e.target === intro) done(); });
  if (matchMedia("(prefers-reduced-motion: reduce)").matches || store.get("seen-intro")) done();
  store.set("seen-intro", "1");
}

// =====================================================================
// Step 1: résumé upload (T4) and privacy (T3)
// =====================================================================

const SECTION_KINDS = ["Education", "Experience", "Projects", "Skills", "Leadership & Activities", "Summary", "Honors & Certifications", "Other"];

function renderStep1() {
  const hasSaved = Boolean(state.resume);
  const replacing = $("upload-card").dataset.replacing === "1";
  $("saved-card").hidden = !hasSaved || replacing || Boolean(state.parsed);
  $("upload-card").hidden = (hasSaved && !replacing) || Boolean(state.parsed);
  $("preview-card").hidden = !state.parsed;
  $("cancel-replace").hidden = !(hasSaved && replacing);
  if (hasSaved) {
    const r = state.resume;
    const hidden = Object.keys(state.pii);
    $("saved-summary").innerHTML = `
      <p class="hint">From ${esc(r.source)} · ${r.words} words · saved ${new Date(r.savedAt).toLocaleString()}</p>
      <ul class="sections">${r.sections.map((s) => `<li><strong>${esc(s.title)}</strong> <span class="hint">${plural(s.lines.length, "line")}</span></li>`).join("")}</ul>
      <p class="hint">${hidden.length ? `Hidden from the AI: ${hidden.map((p) => `<span class="ph">${esc(p)}</span>`).join(" ")}` : "No personal details were detected. If your name or contact details are on it, press Replace résumé and add them under “Hidden from the AI”."}</p>`;
  }
  const c = state.me?.consent || {};
  $("consent-shared").checked = Boolean(c.shared);
  if (c.name) $("consent-name").value = c.name;
  if (c.email) $("consent-email").value = c.email;
}

$("resume").value = store.get("paste");
$("resume").addEventListener("input", () => { store.set("paste", $("resume").value); updateButtons(); });
$("sample-resume").addEventListener("click", async (e) => {
  e.preventDefault();
  $("resume").value = await fetch("/samples/resume-sample.txt").then((r) => r.text());
  store.set("paste", $("resume").value);
  updateButtons();
});
$("replace-resume").addEventListener("click", () => { $("upload-card").dataset.replacing = "1"; renderStep1(); });
$("cancel-replace").addEventListener("click", () => { $("upload-card").dataset.replacing = ""; showMsg($("upload-msg"), ""); renderStep1(); });
$("to-step-2").addEventListener("click", () => goTo(2));

const toBase64 = (file) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).split(",")[1]);
  r.onerror = reject;
  r.readAsDataURL(file);
});

async function parseResume(payload, source) {
  showMsg($("upload-msg"), "Reading your résumé…", "info");
  $("parse-btn").disabled = true;
  try {
    const r = await api("POST", "/api/resume/parse", payload);
    state.parsed = { sections: r.sections, pii: r.pii, warnings: r.warnings, source, limit: r.limit };
    showMsg($("upload-msg"), "");
    renderStep1();
    renderPreview();
  } catch (err) {
    // Error state: the message sits in the panel where it happened; the pasted text is untouched.
    showMsg($("upload-msg"), err instanceof ApiError ? err.message : "We couldn't reach the server. Your text is still here. Try again.", "error");
  } finally {
    updateButtons();
  }
}

async function handleFile(file) {
  if (!file) return;
  if (file.size > 10 * 1024 * 1024) return showMsg($("upload-msg"), `${file.name} is over 10 MB. Upload a smaller PDF or Word file, or paste the text.`, "error");
  parseResume({ filename: file.name, data: await toBase64(file) }, file.name);
}
$("file").addEventListener("change", (e) => { handleFile(e.target.files[0]); e.target.value = ""; });
const drop = $("drop");
["dragover", "dragenter"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (e) => handleFile(e.dataTransfer.files[0]));
$("parse-btn").addEventListener("click", () => parseResume({ text: $("resume").value }, "pasted text"));

function readPreview() {
  if (!state.parsed) return;
  state.parsed.sections = [...document.querySelectorAll("#preview-sections .sec")].map((el) => ({
    title: el.querySelector("input").value, text: el.querySelector("textarea").value, kind: el.dataset.kind === "header" && el.querySelector("input").value === "Contact" ? "header" : undefined,
  }));
}

function renderPreview() {
  const p = state.parsed;
  if (!p) return;
  $("preview-warnings").innerHTML = p.warnings.map((w) => `<p class="msg warn">${esc(w)}</p>`).join("");
  $("preview-sections").innerHTML = p.sections.map((s, i) => `
    <div class="sec" data-kind="${esc(s.kind || "")}">
      <div class="sec-head">
        <input type="text" value="${esc(s.title)}" list="section-kinds" aria-label="Section title" />
        <button class="link" data-remove="${i}" type="button">Remove</button>
      </div>
      <textarea rows="${Math.min(14, Math.max(2, s.text.split("\n").length + 1))}" aria-label="${esc(s.title)} text">${esc(s.text)}</textarea>
    </div>`).join("") + `<datalist id="section-kinds">${SECTION_KINDS.map((k) => `<option value="${k}">`).join("")}</datalist>`;
  document.querySelectorAll("#preview-sections [data-remove]").forEach((b) => b.addEventListener("click", () => {
    readPreview(); state.parsed.sections.splice(Number(b.dataset.remove), 1); renderPreview();
  }));
  document.querySelectorAll("#preview-sections textarea").forEach((t) => t.addEventListener("input", previewWords));
  $("pii-list").innerHTML = p.pii.length
    ? p.pii.map((x, i) => `<li><span class="ph">${esc(x.kind)}</span> ${esc(x.value)} <button class="link" data-unhide="${i}" type="button">Don't hide</button></li>`).join("")
    : `<li class="hint">Nothing was detected. If your name, email or phone is on the résumé, add it below.</li>`;
  document.querySelectorAll("#pii-list [data-unhide]").forEach((b) => b.addEventListener("click", () => {
    readPreview(); state.parsed.pii.splice(Number(b.dataset.unhide), 1); renderPreview();
  }));
  previewWords();
}
function previewWords() {
  const n = words([...document.querySelectorAll("#preview-sections textarea")].map((t) => t.value).join(" "));
  const limit = state.parsed?.limit || 1500;
  $("preview-words").innerHTML = `<span class="${n > limit ? "warn-text" : ""}">${n} of ${limit} words.</span>`;
}
$("add-section").addEventListener("click", () => { readPreview(); state.parsed.sections.push({ title: "Projects", text: "" }); renderPreview(); });
$("pii-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("pii-value").value.trim();
  if (!v) return;
  readPreview();
  state.parsed.pii.push({ kind: "HIDDEN", value: v });
  $("pii-value").value = "";
  renderPreview();
});
$("preview-back").addEventListener("click", () => { state.parsed = null; renderStep1(); });

$("confirm-resume").addEventListener("click", async () => {
  readPreview();
  const btn = $("confirm-resume");
  btn.disabled = true;
  try {
    const r = await api("PUT", "/api/resume", { sections: state.parsed.sections, hide: state.parsed.pii, source: state.parsed.source });
    state.resume = r.resume;
    state.pii = r.map;
    store.set("pii", JSON.stringify(r.map));
    state.parsed = null;
    $("upload-card").dataset.replacing = "";
    showMsg($("preview-msg"), "");
    // A new résumé changes Found/Missing, so the old analysis no longer applies.
    state.result = null; state.draft = null; state.approval = null; state.review = null; state.appId = null; store.del("app");
    show("empty");
    goTo(2);
  } catch (err) {
    showMsg($("preview-msg"), err instanceof ApiError ? err.message : "We couldn't save that. Your text is still here. Try again.", "error");
  } finally {
    btn.disabled = false;
  }
});

$("consent-save").addEventListener("click", async () => {
  try {
    const r = await api("PUT", "/api/consent", { shared: $("consent-shared").checked, name: $("consent-name").value, email: $("consent-email").value });
    state.me.consent = r.consent;
    showMsg($("consent-msg"), r.consent.shared ? "Sharing is on. Your advisor can see your activity, not your documents." : "Sharing is off.", "ok");
  } catch (err) {
    showMsg($("consent-msg"), err.message, "error");
  }
});

// =====================================================================
// Step 2: job posting (A1)
// =====================================================================

for (const id of ["posting", "url"]) {
  $(id).value = store.get(id);
  $(id).addEventListener("input", () => { store.set(id, $(id).value); updateButtons(); });
}

function renderStep2() {
  const jobs = state.me?.jobs || [];
  $("office-jobs-card").hidden = !jobs.length;
  $("office-jobs").innerHTML = jobs.map((j) => `<li><span><strong>${esc(j.title)}</strong> <span class="hint">${esc([j.company, j.location].filter(Boolean).join(" · "))}</span></span>
    <button class="link" data-job="${esc(j.id)}">Use this posting</button></li>`).join("");
  document.querySelectorAll("#office-jobs [data-job]").forEach((b) => b.addEventListener("click", () => {
    const job = jobs.find((j) => j.id === b.dataset.job);
    if (job.description) { setPosting(job.description, job.url || ""); showMsg($("fetch-msg"), "Loaded from your career office. Check the text, then press Find keywords.", "ok"); }
    else { $("url").value = job.url; store.set("url", job.url); $("url-form").requestSubmit(); }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }));
  const recent = (state.me?.applications || []).filter((a) => a.roleTitle || a.company).slice(0, 5);
  $("recent-card").hidden = !recent.length;
  $("recent").innerHTML = recent.map((a) => `<li><span><strong>${esc(a.roleTitle || "Job posting")}</strong> <span class="hint">${esc(a.company || "")} · ${a.approved ? "approved" : a.hasDraft ? "draft in progress" : "keywords only"}</span></span>
    <button class="link" data-app="${esc(a.id)}">Open</button></li>`).join("");
  document.querySelectorAll("#recent [data-app]").forEach((b) => b.addEventListener("click", () => openApplication(b.dataset.app, true)));
}

function setPosting(text, url) {
  $("posting").value = text; store.set("posting", text);
  if (url !== undefined) { $("url").value = url; store.set("url", url); }
  updateButtons();
}

$("url-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  showMsg($("fetch-msg"), "Fetching the posting…", "info");
  $("fetch-btn").disabled = true;
  try {
    const r = await api("POST", "/api/fetch", { url: $("url").value });
    if (r.ok) {
      setPosting(r.text);
      showMsg($("fetch-msg"), "Got it. Check the text below is the job description (trim menus or footers if needed), then press Find keywords.", "ok");
    } else {
      showMsg($("fetch-msg"), r.message, "error");
      $("posting").focus();
    }
  } catch {
    showMsg($("fetch-msg"), "Something went wrong fetching that link. Paste the job description below instead.", "error");
  } finally {
    $("fetch-btn").disabled = false;
    updateButtons();
  }
});

document.querySelectorAll(".sample").forEach((b) => b.addEventListener("click", async () => {
  setPosting(await fetch(`/samples/${b.dataset.file}.txt`).then((r) => r.text()), "");
  showMsg($("fetch-msg"), "");
}));
$("back-to-1").addEventListener("click", () => goTo(1));
$("back-to-2").addEventListener("click", () => goTo(2));
$("empty-to-2").addEventListener("click", () => goTo(2));
$("start-over").addEventListener("click", () => { setPosting("", ""); showMsg($("fetch-msg"), ""); goTo(2); });

// =====================================================================
// Step 3: keywords (A2) and Found / Missing (A3)
// =====================================================================

const KW_STEPS = ["Reading the posting", "Finding required and preferred keywords", "Checking each keyword against the posting text", "Comparing with your résumé"];

function startProgress(listEl, slowEl, steps, slowAfterMs, barEl) {
  listEl.innerHTML = steps.map((s) => `<li>${esc(s)}</li>`).join("");
  const items = [...listEl.children];
  let i = 0;
  items[0].className = "active";
  const setBar = () => { if (barEl) barEl.style.width = `${Math.round(((i + 0.5) / items.length) * 100)}%`; };
  setBar();
  const stepTimer = setInterval(() => {
    if (i < items.length - 1) { items[i].className = "done"; items[++i].className = "active"; setBar(); }
  }, barEl ? 3000 : 1500);
  const slowTimer = setTimeout(() => (slowEl.hidden = false), slowAfterMs);
  return () => { clearInterval(stepTimer); clearTimeout(slowTimer); slowEl.hidden = true; };
}

function show(view) {
  $("empty-state").hidden = view !== "empty";
  $("progress").hidden = view !== "progress";
  $("unavailable").hidden = view !== "unavailable";
  $("output").hidden = view !== "output";
  $("to-step-4").hidden = !(view === "output" && state.result?.isPosting);
}

// "Unavailable": say the service is down, confirm nothing was lost, offer a way
// to keep going, and offer to tell the student when it's back.
function unavailableCard(el, title, message, actions) {
  el.innerHTML = `<h2>${esc(title)}</h2><p>${esc(message)}</p><div class="stack row">${actions.map((a, i) => `<button data-i="${i}" class="${a.primary ? "primary" : ""}">${esc(a.label)}</button>`).join("")}
    <button data-notify>Tell me when it's back</button></div><p class="hint" data-notify-note></p>`;
  el.querySelectorAll("[data-i]").forEach((b) => b.addEventListener("click", () => actions[Number(b.dataset.i)].run()));
  el.querySelector("[data-notify]").addEventListener("click", (e) => {
    e.target.disabled = true;
    const note = el.querySelector("[data-notify-note]");
    note.textContent = "We'll check every 20 seconds and tell you here. You can keep this tab open in the background.";
    const timer = setInterval(async () => {
      if (el.hidden) return clearInterval(timer);
      const s = await fetch("/api/ai-status").then((r) => r.json()).catch(() => ({ ok: false }));
      if (!s.ok) return;
      clearInterval(timer);
      note.innerHTML = "<strong>The AI is back.</strong> Press Try again.";
      document.title = "● AI is back · Career Cart";
      window.addEventListener("focus", () => (document.title = "Career Cart"), { once: true });
    }, 20_000);
  });
}

$("analyze-btn").addEventListener("click", async () => {
  state.busy = new AbortController();
  updateButtons();
  goTo(3);
  show("progress");
  const stop = startProgress($("steps"), $("slow-msg"), KW_STEPS, 15_000);
  const posting = $("posting").value;
  try {
    const r = await api("POST", "/api/analyze", { posting, url: $("url").value.trim() || null, applicationId: state.appId }, { signal: state.busy.signal });
    if (!r.ok) {
      if (r.reason === "too_long") { goTo(2); showMsg($("fetch-msg"), r.message, "error"); return; }
      unavailableCard($("unavailable"), "Analysis unavailable", r.message, [{ label: "Try again", primary: true, run: () => $("analyze-btn").click() }, { label: "Back to posting", run: () => goTo(2) }]);
      show("unavailable");
      return;
    }
    if (r.applicationId !== state.appId) { state.overrides.clear(); state.draft = null; state.approval = null; state.review = null; state.versions = []; state.regenerationsLeft = state.me?.limits?.regenerations ?? 3; }
    state.appId = r.applicationId; store.set("app", r.applicationId || "");
    state.result = r;
    state.analyzedPosting = posting;
    state.check = r.check || null;
    renderKeywords();
    show("output");
    refreshMe();
  } catch (err) {
    if (err.name === "AbortError") { show(state.result ? "output" : "empty"); return; }
    unavailableCard($("unavailable"), "Analysis unavailable", "We couldn't reach the server. Nothing was lost: your posting and résumé are still here. Try again in a minute.", [{ label: "Try again", primary: true, run: () => $("analyze-btn").click() }]);
    show("unavailable");
  } finally {
    stop();
    state.busy = null;
    updateButtons();
  }
});
$("cancel-btn").addEventListener("click", () => state.busy?.abort());

const LABEL = { found: "Found", missing: "Missing", check: "Check", have: "I have this" };
const effectiveStatus = (kw) => (state.overrides.get(kw.id) === "have" ? "have" : kw.status);

let overrideTimer;
function saveOverrides() {
  clearTimeout(overrideTimer);
  overrideTimer = setTimeout(async () => {
    if (!state.appId) return;
    try { state.check = (await api("PUT", `/api/applications/${state.appId}/overrides`, { overrides: Object.fromEntries(state.overrides) })).check; } catch { /* kept locally; retried on the next change */ }
    if (state.step === 4) renderTailorSetup();
    if (state.step === 5) renderReview();
  }, 300);
}

function row(kw, dismissed) {
  const status = effectiveStatus(kw);
  const li = document.createElement("li");
  li.className = `kw ${status}`;
  li.innerHTML = `
    <span class="chip ${status}">${LABEL[status]}</span>
    <span class="name">${esc(kw.keyword)}</span>
    <span class="type">${esc(kw.type)}</span>
    ${kw.unsure ? `<span class="unsure" title="${esc(kw.unsureReason)}">Unsure</span>` : ""}
    ${kw.note ? `<span class="note">${esc(kw.note)}</span>` : ""}
    ${kw.unsure ? `<span class="note">${esc(kw.unsureReason)}</span>` : ""}
    <span class="btns">
      <button class="link" data-act="source">Source</button>
      ${dismissed
        ? `<button class="link" data-act="restore">Restore</button>`
        : `${status === "missing" || status === "check" ? `<button class="link" data-act="have">I have this</button>` : ""}
           ${status === "have" ? `<button class="link" data-act="undo">Undo</button>` : ""}
           <button class="link" data-act="dismiss">Not relevant</button>`}
    </span>`;
  li.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    const act = b.dataset.act;
    if (act === "source") return showSource(kw);
    if (act === "have") state.overrides.set(kw.id, "have");
    if (act === "dismiss") state.overrides.set(kw.id, "dismissed");
    if (act === "restore" || act === "undo") state.overrides.delete(kw.id);
    saveOverrides();
    renderKeywords();
  }));
  return li;
}

function renderKeywords() {
  const result = state.result;
  if (!result) return;
  const el = { required: $("required"), preferred: $("preferred"), dismissed: $("dismissed"), summary: $("summary") };
  el.required.innerHTML = el.preferred.innerHTML = el.dismissed.innerHTML = "";
  $("source-panel").hidden = true;
  const cards = ["required-card", "preferred-card", "dismissed-card", "gap-card"];

  if (!result.isPosting) {
    el.summary.innerHTML = `<h2>This doesn't look like a job posting</h2><p>${esc(result.notice || "No keywords were extracted.")}</p><p class="hint">Paste the full job description, including the requirements, and try again.</p>`;
    cards.forEach((c) => ($(c).hidden = true));
    return;
  }
  cards.forEach((c) => ($(c).hidden = false));

  const all = [...result.required, ...result.preferred];
  const isOut = (k) => state.overrides.get(k.id) === "dismissed";
  const active = all.filter((k) => !isOut(k));
  for (const kw of result.required) if (!isOut(kw)) el.required.append(row(kw));
  for (const kw of result.preferred) if (!isOut(kw)) el.preferred.append(row(kw));
  if (!el.required.children.length) el.required.innerHTML = `<li class="hint">No required keywords.</li>`;
  if (!el.preferred.children.length) {
    el.preferred.innerHTML = `<li class="hint">${result.preferredNoneListed ? "Preferred: none listed. This posting doesn't separate required from preferred, so everything is under Required." : "No preferred keywords."}</li>`;
  }
  const dismissed = all.filter(isOut);
  for (const kw of dismissed) el.dismissed.append(row(kw, true));
  $("dismissed-count").textContent = dismissed.length;

  const count = (s) => active.filter((k) => effectiveStatus(k) === s).length;
  const reqActive = result.required.filter((k) => !isOut(k));
  const reqMissing = reqActive.filter((k) => effectiveStatus(k) === "missing").length;
  const reqCheck = reqActive.filter((k) => effectiveStatus(k) === "check").length;
  const unsure = active.filter((k) => k.unsure).length;
  const reqCovered = reqActive.filter((k) => ["found", "have"].includes(effectiveStatus(k))).length;
  const pct = reqActive.length ? Math.round((100 * reqCovered) / reqActive.length) : 100;
  el.summary.innerHTML = `
    <div class="ring" style="--pct:${pct}" title="${reqCovered} of ${reqActive.length} required keywords found"><span><b>${pct}%</b><small>required<br>covered</small></span></div>
    <h2>${esc(result.roleTitle || "Job posting")}${result.company ? ` · ${esc(result.company)}` : ""}</h2>
    <p class="counts"><span class="chip found">${count("found") + count("have")} found</span>
      <span class="chip missing">${count("missing")} missing</span>
      ${count("check") ? `<span class="chip check">${count("check")} to check</span>` : ""}
      ${unsure ? `<span class="unsure">${unsure} unsure</span>` : ""}</p>
    <p class="hint">${reqMissing ? `${plural(reqMissing, "required keyword")} ${reqMissing > 1 ? "are" : "is"} missing from your résumé. ` : reqCheck ? `${plural(reqCheck, "required item")} to confirm yourself. ` : "Your résumé covers every required keyword. "}
      Click <em>Source</em> on any keyword to see the line it came from. The AI can be wrong, so check anything that looks off.
      ${result.cached ? " (Cached result: no new AI call.)" : result.model ? ` (${esc(result.model)}, ${(result.ms / 1000).toFixed(1)}s)` : ""}</p>`;

  const missing = active.filter((k) => ["missing", "check"].includes(effectiveStatus(k)));
  $("missing-list").textContent = missing.length
    ? missing.map((k) => `${k.group === "required" ? "[Required]" : "[Preferred]"} ${k.keyword}${effectiveStatus(k) === "check" ? " (check)" : ""}`).join("\n")
    : "Nothing missing.";
}

$("copy-missing").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("missing-list").textContent);
  $("copy-missing").textContent = "Copied";
  setTimeout(() => ($("copy-missing").textContent = "Copy missing list"), 1500);
});

// "Wrong without knowing it": show the source beside the keyword.
function showSource(kw) {
  const text = state.analyzedPosting;
  const idx = findLoose(text, kw.evidence);
  $("source-note").innerHTML = `<strong>${esc(kw.keyword)}</strong> (${esc(kw.group)}). ` +
    (idx ? "Highlighted below is the line the AI used." : `<span class="warn-text">The AI's quote wasn't found in the posting: "${esc(kw.evidence)}". It may be invented. Check before relying on it.</span>`);
  $("source-text").innerHTML = idx ? `${esc(text.slice(0, idx[0]))}<mark>${esc(text.slice(idx[0], idx[1]))}</mark>${esc(text.slice(idx[1]))}` : esc(text);
  $("source-panel").hidden = false;
  $("source-panel").querySelector("mark")?.scrollIntoView({ block: "center", behavior: "smooth" });
}
function findLoose(text, quote) {
  if (!quote) return null;
  const pattern = quote.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['\u2018\u2019]/g, "['\u2018\u2019]")).join("\\s+");
  const m = new RegExp(pattern, "i").exec(text);
  return m ? [m.index, m.index + m[0].length] : null;
}
$("close-source").addEventListener("click", () => ($("source-panel").hidden = true));
$("to-step-4").addEventListener("click", () => goTo(4));

// =====================================================================
// Step 4: generate the tailored draft (T1)
// =====================================================================

const TAILOR_STEPS = ["Replacing your personal details with placeholders", "Matching your experience to the posting", "Drafting the cover letter", "Checking every change against your original résumé"];
const jobName = () => [state.result?.roleTitle, state.result?.company].filter(Boolean).join(" at ") || "this job";

function renderTailorSetup() {
  $("tailor-role").textContent = jobName();
  const r = state.resume;
  $("tailor-resume").innerHTML = r ? `${esc(r.source)}<br>${r.sections.filter((s) => s.kind !== "header").map((s) => `${esc(s.title)} (${s.lines.length})`).join(" · ")}` : "";
  const active = [...state.result.required, ...state.result.preferred].filter((k) => state.overrides.get(k.id) !== "dismissed");
  const covered = active.filter((k) => ["found", "have"].includes(effectiveStatus(k)));
  $("tailor-job").innerHTML = `${esc(state.result.roleTitle || "Role not stated")}<br>${esc(state.result.company || "Company not stated")}<br>${covered.length} of ${plural(active.length, "keyword")} on your résumé`;
  const hidden = Object.keys(state.pii);
  $("privacy-note").innerHTML = `<strong>Privacy:</strong> ${hidden.length ? `${hidden.map((p) => `<span class="ph">${esc(p)}</span>`).join(" ")} stand in for your personal details. The AI never sees the real values.` : "no personal details were found on your résumé to hide."}`;
  const c = state.check;
  $("tailor-check").hidden = !c;
  if (c) $("tailor-check").innerHTML = `<strong>AI needs a quick check.</strong> ${esc(c.reason)} Your résumé will still be tailored; the cover letter will wait for your call on the next screen.`;
  $("open-draft").hidden = !state.draft;
  $("generate-btn").textContent = state.draft ? `Regenerate (${state.regenerationsLeft} left)` : "Generate Tailored Draft";
  $("generate-btn").disabled = Boolean(state.draft) && state.regenerationsLeft <= 0;
  $("tailor-setup").hidden = false;
  $("tailor-progress").hidden = true;
  $("tailor-unavailable").hidden = true;
}
$("back-to-3").addEventListener("click", () => goTo(3));
$("open-draft").addEventListener("click", () => goTo(5));

async function tailor(body, { fromReview = false } = {}) {
  if (state.busy) return;
  await flushSave();
  state.busy = new AbortController();
  if (state.step !== 4) { state.step = 4; for (let i = 1; i <= 6; i++) $(`step-${i}`).hidden = i !== 4; refreshStepper(); }
  $("tailor-setup").hidden = true; $("tailor-unavailable").hidden = true; $("tailor-progress").hidden = false;
  $("tailor-progress-title").textContent = `Tailoring your application for ${state.result?.company || "this job"}…`;
  const steps = body.part === "cover" ? TAILOR_STEPS.slice(2) : body.part === "resume" ? [TAILOR_STEPS[0], TAILOR_STEPS[1], TAILOR_STEPS[3]] : TAILOR_STEPS;
  const stop = startProgress($("tailor-steps"), $("tailor-slow"), steps, 10_000, $("tailor-bar"));
  try {
    const r = await api("POST", `/api/applications/${state.appId}/tailor`, body, { signal: state.busy.signal });
    setDraft(r.draft, r.counts);
    state.regenerationsLeft = r.regenerationsLeft;
    state.approval = null;
    if (body.part === "cover") state.tab = "cover";
    state.busy = null;
    goTo(5);
    loadVersions();
  } catch (err) {
    state.busy = null;
    if (err.name === "AbortError") { fromReview ? goTo(5) : renderTailorSetup(); return; }
    if (err instanceof ApiError && ["regeneration_limit", "review_active"].includes(err.body.reason)) {
      if (fromReview) { goTo(5); showMsg($("draft-msg"), err.message, "warn"); } else { renderTailorSetup(); $("tailor-check").hidden = false; $("tailor-check").textContent = err.message; }
      return;
    }
    const msg = err instanceof ApiError ? err.message : "We couldn't reach the server. Nothing was lost: your résumé, posting and edits are saved. Try again in a minute.";
    $("tailor-progress").hidden = true;
    unavailableCard($("tailor-unavailable"), "The AI is unavailable", msg, [
      { label: "Try again", primary: true, run: () => tailor(body, { fromReview }) },
      state.draft ? { label: "Back to my draft", run: () => goTo(5) } : { label: "Edit my résumé by hand instead", run: () => tailor({ manual: true }) },
      { label: "Copy my inputs", run: copyInputs },
    ]);
    $("tailor-unavailable").hidden = false;
  } finally {
    stop();
    state.busy = null;
    updateButtons();
  }
}
async function copyInputs() {
  const resume = state.resume.sections.map((s) => `${s.title}\n${s.lines.map((l) => (l.bullet ? `• ${l.text}` : l.text)).join("\n")}`).join("\n\n");
  await navigator.clipboard.writeText(`RÉSUMÉ\n${restore(resume)}\n\nJOB POSTING\n${state.analyzedPosting || $("posting").value}`);
  $("tailor-unavailable").querySelector("[data-notify-note]").textContent = "Copied your résumé and the posting to the clipboard.";
}
$("generate-btn").addEventListener("click", () => tailor({ part: "both" }));
$("tailor-cancel").addEventListener("click", () => state.busy?.abort());

// =====================================================================
// Step 5: review and approve (R1)
// =====================================================================

const restore = (text) => Object.entries(state.pii).reduce((t, [ph, v]) => t.split(ph).join(v || ph), String(text ?? ""));
const RESOLVED = new Set(["accepted", "rejected", "edited", "confirmed", "unchanged"]);
const level = (item) => (item.flags?.some((f) => f.level === "verify") ? "verify" : item.flags?.length ? "check" : null);
const isOpen = (item) => !RESOLVED.has(item.status);

function setDraft(draft, counts) {
  state.draft = draft;
  state.counts = counts || countUnresolved();
}

function countUnresolved() {
  const c = { flags: 0, checks: 0, unreviewed: 0 };
  const visit = (item, isChange) => {
    if (!isOpen(item)) return;
    const lv = level(item);
    if (lv === "verify") c.flags++; else if (lv === "check") c.checks++; else if (isChange) c.unreviewed++;
  };
  for (const s of state.draft?.resume?.sections || []) for (const l of s.lines) visit(l, l.changed);
  for (const p of state.draft?.cover?.paragraphs || []) visit(p, true);
  return c;
}

// Saving: every decision is saved straight away (debounced), so a reload loses nothing.
let saveTimer = null;
let savePending = false;
function queueSave() {
  savePending = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 600);
}
async function flushSave(extra = {}) {
  clearTimeout(saveTimer);
  if (!state.draft || !state.appId || (!savePending && !extra.keepVersion)) return;
  savePending = false;
  try {
    const r = await api("PUT", `/api/applications/${state.appId}/draft`, { draft: state.draft, ...extra });
    state.versions = r.versions;
    $("draft-note").textContent = `Saved ${new Date().toLocaleTimeString()}.`;
  } catch {
    savePending = true;
    $("draft-note").textContent = "Couldn't save just now. Your changes are still on this page; we'll retry on your next change.";
  }
}
window.addEventListener("beforeunload", () => { if (savePending) flushSave(); });

function changed() {
  state.counts = countUnresolved();
  state.approval = null;
  queueSave();
  renderReview();
}

function lineRef(id) {
  for (const s of state.resume?.sections || []) {
    const i = s.lines.findIndex((l) => l.id === id);
    if (i >= 0) return { section: s.title, n: i + 1, text: s.lines[i].text };
  }
  return null;
}
const findLine = (id) => { for (const s of state.draft.resume.sections) for (const l of s.lines) if (l.id === id) return l; return null; };
const findPara = (id) => state.draft.cover.paragraphs.find((p) => p.id === id);

function diffHtml(original, text) {
  return diffWords(restore(original), restore(text)).map((w) => (w.added ? `<ins>${esc(w.text)}</ins>` : esc(w.text))).join(" ");
}

function flagsHtml(item) {
  return (item.flags || []).map((f) => `<div class="flag ${f.level}"><span class="badge ${f.level}">${f.level === "verify" ? "Verify accuracy" : "Check"}</span> ${esc(f.why)}</div>`).join("");
}

function lineHtml(l, section, index) {
  // Employer / project lines (the non-bullet lines of a bulleted section) are set apart, as on a résumé.
  const extra = section?.kind === "header" ? (index === 0 ? "name" : "") : !l.bullet && section?.lines.some((x) => x.bullet) ? "entry" : "";
  const lv = l.changed ? level(l) : null;
  const shown = l.status === "rejected" ? l.original : l.text;
  const body = l.changed && l.status !== "rejected" && l.status !== "edited" ? diffHtml(l.original, l.text) : esc(restore(shown));
  const ref = lineRef(l.id);
  let meta = "";
  if (l.changed) {
    const open = isOpen(l);
    const stateNote = { accepted: "Accepted", confirmed: "Confirmed accurate by you", rejected: "Reverted to your original", edited: "Edited by you" }[l.status];
    meta = `<div class="ln-meta">
      ${open || l.status === "confirmed" ? flagsHtml(l) : ""}
      ${l.reason && l.status !== "rejected" && l.status !== "edited" ? `<div class="why"><strong>Why:</strong> ${esc(l.reason)}</div>` : ""}
      ${ref ? `<div class="src"><strong>Source:</strong> ${esc(ref.section)}, line ${ref.n}: <q>${esc(restore(l.original))}</q></div>` : ""}
      <div class="ln-actions">
        ${open ? `<button data-act="${lv ? "confirm" : "accept"}" class="mini primary">${lv ? "It's accurate, keep it" : "Accept"}</button>
                  <button data-act="edit" class="mini">Edit</button><button data-act="reject" class="mini">Revert to original</button>`
               : `<span class="done-note ${l.status}">${stateNote}</span><button data-act="undo" class="link">Undo</button>${l.status !== "rejected" ? `<button data-act="edit" class="link">Edit</button>` : ""}`}
      </div></div>`;
  } else if (l.status === "edited") {
    meta = `<div class="ln-meta"><div class="ln-actions"><span class="done-note edited">Edited by you</span><button data-act="undo" class="link">Undo</button><button data-act="edit" class="link">Edit</button></div></div>`;
  }
  return `<div class="ln ${extra} ${l.changed ? "changed" : ""} ${lv && isOpen(l) ? `lv-${lv}` : ""} st-${l.status}" id="ln-${l.id}" data-id="${l.id}">
    <div class="ln-text ${l.bullet ? "bullet" : ""}">${body}${!l.changed && l.status !== "edited" ? `<button data-act="edit" class="link edit-hover" title="Edit this line by hand">Edit</button>` : ""}</div>${meta}${rvNoteHtml(l.id)}</div>`;
}

function paraHtml(p) {
  const lv = level(p);
  const open = isOpen(p);
  const sources = (p.sources || []).map(lineRef).filter(Boolean);
  return `<div class="ln changed para ${lv && open ? `lv-${lv}` : ""} st-${p.status}" id="ln-${p.id}" data-id="${p.id}" data-para="1">
    <div class="ln-text">${esc(restore(p.text))}</div>
    <div class="ln-meta">
      ${open || p.status === "confirmed" ? flagsHtml(p) : ""}
      ${sources.length ? `<div class="src"><strong>Based on:</strong> ${sources.map((s) => `${esc(s.section)}, line ${s.n}: <q>${esc(restore(s.text))}</q>`).join("; ")}</div>` : p.aiText && open ? `<div class="src">No résumé line is cited for this paragraph.</div>` : ""}
      <div class="ln-actions">
        ${open ? `<button data-act="${lv ? "confirm" : "accept"}" class="mini primary">${lv ? "It's accurate, keep it" : "Accept"}</button>` : `<span class="done-note ${p.status}">${{ accepted: "Accepted", confirmed: "Confirmed accurate by you", edited: "Edited by you" }[p.status] || ""}</span>${p.aiText ? `<button data-act="undo" class="link">Undo</button>` : ""}`}
        <button data-act="edit" class="${open ? "mini" : "link"}">Edit</button><button data-act="remove" class="${open ? "mini" : "link"}">Remove</button>
      </div></div>${rvNoteHtml(p.id)}</div>`;
}

function renderDoc() {
  const d = state.draft;
  const doc = $("doc");
  const sbs = $("side-by-side").checked && state.tab === "resume";
  $("doc-grid").classList.toggle("sbs", sbs);
  $("doc-original").hidden = !sbs;
  document.querySelector(".review").classList.toggle("sbs", sbs);
  $("side-by-side").closest("label").hidden = state.tab !== "resume";
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("current", t.dataset.tab === state.tab));

  if (state.tab === "resume") {
    $("doc-hint").textContent = "Highlighted words are what the AI changed. Check each change against your real experience.";
    const notices = [];
    if (d.resume.sectionsMoved) notices.push("Sections were reordered to put the most relevant first. No content moved between jobs or projects.");
    if (!d.resume.sections.some((s) => s.lines.some((l) => l.changed))) notices.push(d.cover?.mode === "manual" ? "This is your original résumé. Edit any line by hand." : "The AI didn't suggest any changes: your résumé already fits, or nothing could be reworded truthfully. You can still edit any line by hand.");
    $("doc-notices").innerHTML = notices.map((n) => `<p class="msg info">${esc(n)}</p>`).join("");
    doc.innerHTML = d.resume.sections.map((s) => `${s.kind === "header" ? "" : `<h3>${esc(s.title)}${s.moved ? ` <span class="tag">bullets reordered</span>` : ""}</h3>`}${s.lines.map((l, i) => lineHtml(l, s, i)).join("")}`).join("");
    if (sbs) {
      $("doc-original").innerHTML = `<p class="hint">Your original</p>` + state.resume.sections.map((s) => `<h3>${esc(s.title)}</h3>${s.lines.map((l) => `<div class="ln" id="orig-${l.id}"><div class="ln-text ${l.bullet ? "bullet" : ""}">${esc(restore(l.text))}</div></div>`).join("")}`).join("");
    }
  } else {
    renderCover();
  }
  doc.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => act(b.closest(".ln"), b.dataset.act)));
  wireReviewButtons(doc);
  if (sbs) doc.querySelectorAll(".ln.changed").forEach((el) => el.addEventListener("mouseenter", () => {
    $("doc-original").querySelectorAll(".hl").forEach((x) => x.classList.remove("hl"));
    const o = $(`orig-${el.dataset.id}`);
    if (o) { o.classList.add("hl"); o.scrollIntoView({ block: "nearest", behavior: "smooth" }); }
  }));
}

function renderCover() {
  const c = state.draft.cover || { paragraphs: [], notices: [] };
  const doc = $("doc");
  $("doc-hint").textContent = "Every sentence is new text, so read it all. Flagged paragraphs mention something that isn't on your résumé.";
  $("doc-notices").innerHTML = (c.notices || []).map((n) => `<p class="msg warn">${esc(n)}</p>`).join("");
  if (c.paused) {
    // "Unsure (AI)": mark it, say why, and let the student decide. Nothing proceeds on a guess.
    const p = state.check || c.paused;
    const cleared = !state.check;
    doc.innerHTML = `<div class="msg warn quick-check"><h3>AI needs a quick check</h3><p>${esc(cleared ? "Thanks. With what you've confirmed, the letter can be written normally." : p.reason)}</p>
      ${!cleared && p.missing?.length ? `<p>Do you have any of these? Mark the ones you can truthfully claim:</p><ul class="quick-list">${p.missing.map((k) => `<li>${esc(k.keyword)} <button class="link" data-have="${esc(k.id)}">I have this</button></li>`).join("")}</ul>` : ""}
      <div class="stack row">
        ${cleared ? `<button class="primary" data-cover="normal">Write the cover letter</button>` : `<button class="primary" data-cover="conservative">Write a conservative cover letter</button>`}
        <button data-goto="2">Paste a fuller posting</button><button data-manual-cover>Write it myself</button>
      </div><p class="hint">A conservative letter sticks to what is on your résumé and doesn't claim you meet the missing requirements.</p></div>`;
    doc.querySelectorAll("[data-have]").forEach((b) => b.addEventListener("click", () => { state.overrides.set(b.dataset.have, "have"); b.closest("li").innerHTML += ` <span class="done-note accepted">noted</span>`; b.remove(); saveOverrides(); renderKeywords(); }));
    doc.querySelectorAll("[data-cover]").forEach((b) => b.addEventListener("click", () => tailor({ part: "cover", coverMode: b.dataset.cover }, { fromReview: true })));
    doc.querySelector("[data-goto]").addEventListener("click", () => goTo(2));
    doc.querySelector("[data-manual-cover]").addEventListener("click", () => { c.paused = null; c.mode = "manual"; addParagraph(); });
    return;
  }
  const name = state.pii["[NAME]"] || "[NAME]";
  doc.innerHTML = `<p class="letter-line">Dear Hiring Manager,</p>${c.paragraphs.map(paraHtml).join("")}
    ${c.paragraphs.length ? "" : `<p class="hint">No letter yet. Add a paragraph, or generate one from the Draft panel.</p>`}
    <button class="link" id="add-para">+ Add a paragraph</button>
    <p class="letter-line">Sincerely,<br>${esc(name)}</p>`;
  $("add-para").addEventListener("click", addParagraph);
}

function addParagraph() {
  const c = state.draft.cover;
  const p = { id: `u${Date.now()}`, text: "", aiText: null, sources: [], flags: [], status: "edited" };
  c.paragraphs.push(p);
  renderReview();
  act($(`ln-${p.id}`), "edit");
}

function act(el, action) {
  const id = el.dataset.id;
  const isPara = el.dataset.para === "1";
  const item = isPara ? findPara(id) : findLine(id);
  if (!item) return;
  if (action === "edit") return editInline(el, item, isPara);
  if (action === "accept") item.status = "accepted";
  if (action === "confirm") item.status = "confirmed";
  if (action === "reject") item.status = "rejected";
  if (action === "remove") state.draft.cover.paragraphs = state.draft.cover.paragraphs.filter((p) => p.id !== id);
  if (action === "undo") {
    if (isPara) { item.text = item.aiText || item.text; item.status = "pending"; }
    else if (item.changed) { item.text = item.aiText || item.text; item.status = "pending"; }
    else { item.text = item.original; item.status = "unchanged"; }
  }
  changed();
}

function editInline(el, item, isPara) {
  const current = item.status === "rejected" ? item.original : item.text;
  el.innerHTML = `<textarea rows="${isPara ? 5 : 2}">${esc(restore(current))}</textarea>
    <div class="ln-actions"><button class="mini primary" data-save>Save</button><button class="mini" data-cancel>Cancel</button>
    <span class="hint">Your own edits are free and unlimited. You're responsible for what you write here.</span></div>`;
  const ta = el.querySelector("textarea");
  ta.focus();
  el.querySelector("[data-cancel]").addEventListener("click", () => {
    if (isPara && !item.text.trim()) state.draft.cover.paragraphs = state.draft.cover.paragraphs.filter((p) => p.id !== item.id);
    renderReview();
  });
  el.querySelector("[data-save]").addEventListener("click", () => {
    // Put placeholders back in, so stored text never holds the real details.
    let text = ta.value.replace(/\s+/g, " ").trim();
    for (const [ph, v] of Object.entries(state.pii)) if (v) text = text.split(v).join(ph);
    if (!text) { if (isPara) state.draft.cover.paragraphs = state.draft.cover.paragraphs.filter((p) => p.id !== item.id); return changed(); }
    if (text !== current) { item.text = text; item.status = "edited"; }
    changed();
  });
}

function renderSide() {
  const c = state.counts;
  const total = c.flags + c.checks + c.unreviewed;
  $("counter").innerHTML = `
    <div class="count-big ${c.flags ? "bad" : "good"}"><b>${c.flags}</b><span>unresolved ${c.flags === 1 ? "flag" : "flags"}</span></div>
    <p class="hint">${c.checks} to check · ${plural(c.unreviewed, "edit")} not reviewed</p>
    <button class="primary" id="approve-btn">Approve final version</button>
    <p class="hint">${total ? "You can approve with items open, but you'll be shown what's left first." : "Everything has been reviewed."}</p>`;
  $("approve-btn").addEventListener("click", approve);

  // Riskiest first: "Verify accuracy" flags, then "Check", across both documents.
  const items = [];
  for (const s of state.draft.resume.sections) for (const l of s.lines) if (l.changed && isOpen(l) && level(l)) items.push({ id: l.id, tab: "resume", lv: level(l), text: l.text, where: s.title });
  for (const p of state.draft.cover?.paragraphs || []) if (isOpen(p) && level(p)) items.push({ id: p.id, tab: "cover", lv: level(p), text: p.text, where: "Cover letter" });
  items.sort((a, b) => (a.lv === b.lv ? 0 : a.lv === "verify" ? -1 : 1));
  $("todo").innerHTML = items.length
    ? items.map((i) => `<li><button class="link" data-jump="${i.id}" data-tab="${i.tab}"><span class="badge ${i.lv}">${i.lv === "verify" ? "Verify" : "Check"}</span> <span class="hint">${esc(i.where)}</span><br>${esc(restore(i.text).slice(0, 90))}${i.text.length > 90 ? "…" : ""}</button></li>`).join("")
    : `<li class="hint">${c.unreviewed ? "No flagged claims. Some edits are still waiting for you to accept or revert." : "Nothing is waiting for you."}</li>`;
  $("todo").querySelectorAll("[data-jump]").forEach((b) => b.addEventListener("click", () => jump(b.dataset.jump, b.dataset.tab)));

  const left = state.regenerationsLeft;
  const hasCover = state.draft.cover?.paragraphs?.length > 0;
  $("regen-resume").textContent = `Regenerate résumé (${left} left)`;
  $("regen-cover").textContent = hasCover ? `Regenerate cover letter (${left} left)` : "Generate cover letter";
  const rvLocked = reviewActive();
  $("regen-resume").disabled = left <= 0 || rvLocked;
  $("regen-cover").disabled = (hasCover && left <= 0) || Boolean(state.draft.cover?.paused) || rvLocked;
  $("accept-all").disabled = c.unreviewed === 0;
  $("previous-draft").disabled = !state.versions.length || rvLocked;
  $("draft-lock-note").hidden = !rvLocked;
  renderReviewCard();
  $("previous-draft").textContent = state.versions.length ? `Previous draft (${state.versions.length} saved)` : "Previous draft";

  const used = new Set();
  for (const s of state.draft.resume.sections) for (const l of s.lines) if (l.changed && l.status !== "rejected") (l.keywords || []).forEach((k) => used.add(k));
  const all = state.result ? [...state.result.required, ...state.result.preferred].filter((k) => state.overrides.get(k.id) !== "dismissed") : [];
  const missing = all.filter((k) => effectiveStatus(k) === "missing");
  $("feedback").innerHTML = `
    <p class="hint">Used in the AI's edits:</p><p>${used.size ? [...used].map((k) => `<span class="chip found">${esc(k)}</span>`).join(" ") : `<span class="hint">None.</span>`}</p>
    <p class="hint">Missing from your résumé (not added, because the AI may not invent them):</p>
    <p>${missing.length ? missing.map((k) => `<span class="chip missing">${esc(k.keyword)}${k.group === "required" ? " (required)" : ""}</span>`).join(" ") : `<span class="hint">None.</span>`}</p>
    ${missing.length ? `<p class="hint">Tip: add one of these by hand only if you really have it.</p>` : ""}`;
}

function renderReview() {
  if (!state.draft) return;
  renderDoc();
  renderSide();
}

function jump(id, tab) {
  if (tab && tab !== state.tab) { state.tab = tab; renderReview(); }
  const el = $(`ln-${id}`);
  if (!el) return;
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.classList.add("pulse");
  setTimeout(() => el.classList.remove("pulse"), 1600);
}

document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => { state.tab = t.dataset.tab; renderReview(); }));
$("side-by-side").addEventListener("change", renderReview);
$("accept-all").addEventListener("click", () => {
  for (const s of state.draft.resume.sections) for (const l of s.lines) if (l.changed && isOpen(l) && !level(l)) l.status = "accepted";
  for (const p of state.draft.cover?.paragraphs || []) if (isOpen(p) && !level(p)) p.status = "accepted";
  changed();
});
$("save-version").addEventListener("click", async () => {
  savePending = true;
  await flushSave({ keepVersion: true, label: "Saved by you" });
  renderSide();
  showMsg($("draft-msg"), "Version saved. Use Previous draft to go back to it.", "ok");
});
$("regen-resume").addEventListener("click", () => confirmDialog("Regenerate the résumé?", `The AI will rewrite the résumé from your original. Your current draft, including your edits and decisions, is kept under Previous draft. ${state.regenerationsLeft} of ${state.me?.limits?.regenerations ?? 3} regenerations left for this posting.`, "Regenerate résumé", () => tailor({ part: "resume" }, { fromReview: true })));
$("regen-cover").addEventListener("click", () => {
  const mode = state.draft.cover?.mode === "conservative" ? "conservative" : "normal";
  if (!state.draft.cover?.paragraphs?.length) return tailor({ part: "cover", coverMode: mode }, { fromReview: true });
  confirmDialog("Regenerate the cover letter?", "The AI will write the letter again. Your current draft is kept under Previous draft.", "Regenerate cover letter", () => tailor({ part: "cover", coverMode: mode }, { fromReview: true }));
});
$("previous-draft").addEventListener("click", async () => {
  await flushSave();
  try {
    const r = await api("POST", `/api/applications/${state.appId}/restore`, { versionId: "previous" });
    setDraft(r.draft, r.counts);
    state.versions = r.versions;
    state.approval = null;
    renderReview();
    showMsg($("draft-msg"), "Went back to the previous draft. The one you were on is saved too, so press Previous draft again to return to it.", "ok");
  } catch (err) { showMsg($("draft-msg"), err.message, "error"); }
});

async function loadVersions() {
  try { const r = await api("GET", `/api/applications/${state.appId}`); state.versions = r.versions; state.check = r.check; if (state.step === 5) renderSide(); } catch { /* not critical */ }
}

// "Approve final version" shows the number of unresolved flags, and the student can go back.
function approve() {
  const rv = state.review;
  const undecided = rv?.status === "reviewed" ? rv.pending : 0;
  if (reviewActive()) {
    return dialog(`<h2>Your reviewer hasn't finished</h2><p>${esc(rv.status === "in_review" ? "A reviewer is reading this draft right now." : "Your review request is still waiting for a reviewer.")} If you approve now, you'll miss their feedback.</p>
      <div class="actions spread"><button class="primary" data-wait>Keep waiting</button><button data-anyway>Approve anyway</button></div>`, (box, close) => {
      box.querySelector("[data-wait]").addEventListener("click", close);
      box.querySelector("[data-anyway]").addEventListener("click", () => { close(); approveCore(); });
    });
  }
  if (undecided) {
    return dialog(`<h2>${plural(undecided, "piece")} of reviewer feedback to decide</h2><p>Accept or reject each one first, so your final version reflects what you chose.</p>
      <div class="actions spread"><button class="primary" data-go>Go to the feedback</button><button data-anyway>Approve anyway</button></div>`, (box, close) => {
      box.querySelector("[data-go]").addEventListener("click", () => { close(); $("review-card").scrollIntoView({ block: "start", behavior: "smooth" }); });
      box.querySelector("[data-anyway]").addEventListener("click", () => { close(); approveCore(); });
    });
  }
  approveCore();
}

function approveCore() {
  const c = state.counts;
  const total = c.flags + c.checks + c.unreviewed;
  const go = async () => {
    await flushSave();
    try {
      const r = await api("POST", `/api/applications/${state.appId}/approve`);
      state.approval = r.approval;
      goTo(6);
      refreshMe();
    } catch (err) { showMsg($("draft-msg"), err.message, "error"); }
  };
  if (!total) return go();
  const lines = [
    c.flags ? `<li><strong>${plural(c.flags, "flagged claim")}</strong> not in your original résumé ${c.flags === 1 ? "is" : "are"} unresolved. If you approve, ${c.flags === 1 ? "it stays" : "they stay"} in your documents as written.</li>` : "",
    c.checks ? `<li>${plural(c.checks, "item")} to check.</li>` : "",
    c.unreviewed ? `<li>${plural(c.unreviewed, "edit")} you haven't accepted or reverted. Approving accepts ${c.unreviewed === 1 ? "it" : "them"}.</li>` : "",
  ].join("");
  dialog(`<h2>${plural(total, "item")} still open</h2><ul>${lines}</ul><p class="hint">You are the one sending this, so only approve what you can stand behind in an interview.</p>
    <div class="actions spread"><button class="primary" data-review>Review remaining</button><button data-anyway>Approve anyway</button></div>`, (box, close) => {
    box.querySelector("[data-review]").addEventListener("click", () => {
      close();
      const first = [...state.draft.resume.sections.flatMap((s) => s.lines.filter((l) => l.changed).map((l) => ({ ...l, tab: "resume" }))), ...(state.draft.cover?.paragraphs || []).map((p) => ({ ...p, tab: "cover" }))]
        .filter(isOpen).sort((a, b) => ["verify", "check", null].indexOf(level(a)) - ["verify", "check", null].indexOf(level(b)))[0];
      if (first) jump(first.id, first.tab);
    });
    box.querySelector("[data-anyway]").addEventListener("click", () => { close(); go(); });
  });
}

// =====================================================================
// Human review: request it, watch the status timeline, decide on feedback
// =====================================================================

const RV_STEPS = [
  { key: "submitted", label: "Sent" },
  { key: "in_review", label: "In review" },
  { key: "reviewed", label: "Reviewed" },
  { key: "completed", label: "Decided" },
];
const reviewActive = () => ["submitted", "in_review"].includes(state.review?.status);
const rvAt = (status) => state.review?.events?.find((e) => e.status === status)?.at;
const rvTime = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "");
const rvComments = () => state.review?.feedback?.comments || [];

function renderReviewCard() {
  const el = $("review-card");
  const rv = state.review;
  if (!rv || rv.status === "cancelled") {
    el.innerHTML = `<h2>Human review <span class="tag">optional</span></h2>
      ${rv ? `<p class="hint">Your last request was cancelled.</p>` : ""}
      <p class="hint">Ask a career advisor to read your tailored résumé and cover letter and send back comments. You decide what to keep.</p>
      <button class="primary" id="rv-request">Request a human review</button>`;
    $("rv-request").addEventListener("click", openRequestDialog);
    ensurePolling();
    return;
  }

  const idx = RV_STEPS.findIndex((s) => s.key === rv.status);
  const done = (i) => i < idx || (rv.status === "completed" && i === idx);
  const track = `<ol class="rv-track" aria-label="Review status">${RV_STEPS.map((s, i) =>
    `<li class="${done(i) ? "done" : i === idx ? "current" : ""}" ${i === idx ? 'aria-current="step"' : ""} title="${esc(rvTime(rvAt(s.key)))}"><i>${done(i) ? "✓" : i + 1}</i><span>${s.label}</span></li>`).join("")}</ol>`;

  const who = rv.reviewerName || "A reviewer";
  const comments = rvComments();
  const accepted = comments.filter((c) => c.decision === "accepted").length;
  const rejected = comments.filter((c) => c.decision === "rejected").length;
  const status = {
    submitted: `Sent ${rvTime(rvAt("submitted"))}. Waiting for a reviewer to pick it up.`,
    in_review: `${who} started reviewing ${rvTime(rvAt("in_review"))}. Feedback will show up here when they're done.`,
    reviewed: `${who} sent feedback ${rvTime(rvAt("reviewed"))}.${rv.pending ? ` ${plural(rv.pending, "item")} left for you to decide.` : ""}`,
    completed: comments.length ? `All done: you accepted ${accepted} and rejected ${rejected}.` : "All done.",
  }[rv.status];

  let body = "";
  if (rv.status === "reviewed" || rv.status === "completed") {
    const general = comments.filter((c) => !c.targetId);
    const targeted = comments.filter((c) => c.targetId);
    body = `${rv.feedback?.overall ? `<div class="rv-overall"><strong>${esc(who)}'s overall note</strong><p>${esc(rv.feedback.overall)}</p></div>` : ""}
      ${targeted.length ? `<p class="hint">Comments on your documents (they also appear next to the line):</p><ul class="rv-list">${targeted.map((c) => `<li><button class="link" data-rv-jump="${esc(c.targetId)}" data-tab="${c.targetType === "paragraph" ? "cover" : "resume"}"><span class="rv-dot ${c.decision}"></span>${esc(c.targetLabel)}</button> <span class="hint">${c.decision === "pending" ? "to decide" : c.decision}</span></li>`).join("")}</ul>` : ""}
      ${general.map((c) => rvCommentHtml(c)).join("")}
      ${!comments.length && rv.status === "reviewed" ? `<p class="hint">Your reviewer had no line-by-line comments.</p>` : ""}`;
  }

  const actions = rv.status === "submitted" ? `<button id="rv-cancel">Cancel request</button>`
    : rv.status === "reviewed" && !comments.length ? `<button class="primary" id="rv-finish">Close out this review</button>`
    : rv.status === "completed" ? `<button id="rv-again">Request another review</button>` : "";

  el.innerHTML = `<h2>Human review</h2>${track}
    <p class="rv-status" role="status" aria-live="polite">${esc(status)}</p>
    ${rv.note && rv.status !== "completed" ? `<p class="hint">You asked: “${esc(rv.note)}”</p>` : ""}
    ${body}${actions ? `<div class="stack row">${actions}</div>` : ""}`;

  $("rv-cancel")?.addEventListener("click", () => confirmDialog("Cancel this request?", "The reviewer won't see it. You can send a new request any time.", "Cancel request", () => rvCall("cancel")));
  $("rv-finish")?.addEventListener("click", () => rvCall("finish"));
  $("rv-again")?.addEventListener("click", openRequestDialog);
  el.querySelectorAll("[data-rv-jump]").forEach((b) => b.addEventListener("click", () => jump(b.dataset.rvJump, b.dataset.tab)));
  wireReviewButtons(el);
  ensurePolling();
}

async function rvCall(action) {
  try {
    await flushSave();
    const r = await api("POST", `/api/applications/${state.appId}/review/${action}`);
    state.review = r.review;
    renderReview();
  } catch (err) {
    showMsg($("draft-msg"), err.message, "error");
    pollReview(); // e.g. a reviewer started a moment ago, so it can't be cancelled
  }
}

// One piece of feedback: the comment, the suggested wording (if any) and Accept / Reject.
function rvCommentHtml(c, { inline = false } = {}) {
  const rv = state.review;
  const open = c.decision === "pending" && rv.status === "reviewed";
  const cur = c.targetId ? (c.targetType === "paragraph" ? findPara(c.targetId) : findLine(c.targetId)) : null;
  const curText = cur ? (cur.status === "rejected" && cur.original != null ? cur.original : cur.text) : null;
  const sugg = c.suggestion && curText != null && c.decision === "pending"
    ? diffWords(restore(curText), restore(c.suggestion)).map((w) => (w.added ? `<ins>${esc(w.text)}</ins>` : esc(w.text))).join(" ")
    : c.suggestion ? esc(restore(c.suggestion)) : "";
  const outcome = c.decision === "accepted" ? (c.suggestion ? "Accepted · wording added to your draft" : "Accepted")
    : c.decision === "rejected" ? "Rejected" : "";
  return `<div class="rv-note st-${c.decision}" data-cid="${esc(c.id)}">
    <div class="rv-head"><span class="badge rv">Reviewer</span> <span class="hint">${esc(rv.reviewerName || "Reviewer")}${inline ? "" : ` · ${esc(c.targetLabel)}`}</span></div>
    ${c.text ? `<p>${esc(c.text)}</p>` : ""}
    ${sugg ? `<div class="rv-sugg"><strong>${c.decision === "pending" ? "Suggested wording" : "Their suggestion"}:</strong> ${sugg}</div>` : ""}
    ${open ? `<div class="ln-actions"><button class="mini primary" data-rv="accepted" data-cid="${esc(c.id)}">${c.suggestion ? "Accept suggestion" : "Accept"}</button><button class="mini" data-rv="rejected" data-cid="${esc(c.id)}">Reject</button></div>`
      : outcome ? `<div class="ln-actions"><span class="done-note ${c.decision}">${outcome}</span></div>` : ""}
  </div>`;
}

function rvNoteHtml(id) {
  const rv = state.review;
  if (!rv || !["reviewed", "completed"].includes(rv.status)) return "";
  const c = rvComments().find((x) => x.targetId === id);
  return c ? rvCommentHtml(c, { inline: true }) : "";
}

function wireReviewButtons(root) {
  root.querySelectorAll("[data-rv]").forEach((b) => b.addEventListener("click", () => decideFeedback(b.dataset.cid, b.dataset.rv)));
}

async function decideFeedback(cid, decision) {
  try {
    await flushSave(); // so the server's copy of the draft is current before a suggestion is written into it
    const r = await api("POST", `/api/applications/${state.appId}/review/comments/${cid}`, { decision });
    state.review = r.review;
    if (r.draft) { setDraft(r.draft, r.counts); state.approval = null; }
    renderReview();
    showMsg($("draft-msg"),
      r.flagged ? "The reviewer's wording is in your draft. It mentions something that isn't on your original résumé, so it's flagged for you to confirm."
        : r.draft ? "The reviewer's wording was added to your draft." : "",
      r.flagged ? "warn" : "ok");
  } catch (err) {
    showMsg($("draft-msg"), err.message, "error");
  }
}

function openRequestDialog() {
  const flags = state.counts.flags;
  dialog(`<h2>Request a human review</h2>
    <p>A career advisor will read your tailored résumé and cover letter and send back comments. Nothing in your draft changes unless you accept it.</p>
    <h3 class="sub">What the reviewer will see</h3>
    <ul><li>Your tailored résumé and cover letter as they are right now, with each AI change and flag</li>
      <li>The job posting and how your keywords match</li>
      <li>Not your contact details: they see placeholders like [NAME] and [EMAIL]</li></ul>
    ${flags ? `<p class="msg warn">${plural(flags, "flagged claim")} ${flags === 1 ? "is" : "are"} still unresolved. You can send it anyway, but the reviewer will see ${flags === 1 ? "it" : "them"}.</p>` : ""}
    <label for="rv-name">What should the reviewer call you? <span class="hint">(optional)</span></label>
    <input type="text" id="rv-name" maxlength="40" autocomplete="off" placeholder="A first name is fine" />
    <label for="rv-note">What would you like them to focus on? <span class="hint">(optional)</span></label>
    <textarea id="rv-note" rows="3" maxlength="600" placeholder="e.g. Is my second bullet too long? Does the cover letter sound like me?"></textarea>
    <p class="hint">Please don't put your email or phone number here.</p>
    <div id="rv-dlg-msg" class="msg" hidden></div>
    <div class="actions spread"><button data-no>Cancel</button><button class="primary" data-yes>Send for review</button></div>`, (box, close) => {
    box.querySelector("[data-no]").addEventListener("click", close);
    box.querySelector("[data-yes]").addEventListener("click", async (e) => {
      e.target.disabled = true;
      try {
        await flushSave(); // the reviewer gets exactly what the student has on screen
        const r = await api("POST", `/api/applications/${state.appId}/review`, { note: $("rv-note").value, displayName: $("rv-name").value });
        state.review = r.review;
        close();
        renderSide();
        $("review-card").scrollIntoView({ block: "nearest", behavior: "smooth" });
      } catch (err) {
        e.target.disabled = false;
        showMsg($("rv-dlg-msg"), err.message, "error");
      }
    });
  });
}

// While a request is open, check for status changes every few seconds (only on the review page, only while visible).
let rvTimer = null;
function ensurePolling() {
  const want = state.step === 5 && reviewActive();
  if (want && !rvTimer) rvTimer = setInterval(pollReview, 8000);
  if (!want && rvTimer) { clearInterval(rvTimer); rvTimer = null; }
}
async function pollReview() {
  if (document.hidden || !state.appId) return;
  try {
    const r = await api("GET", `/api/applications/${state.appId}/review`);
    const before = state.review?.status;
    state.review = r.review;
    if (r.review?.status !== before && state.step === 5) {
      // Don't rebuild the document under a line the student is typing in.
      if (document.querySelector("#doc textarea")) renderSide(); else renderReview();
    }
  } catch { /* try again on the next tick */ }
  ensurePolling();
}

// ---------- dialogs ----------
function dialog(html, wire) {
  $("dialog").innerHTML = html;
  $("overlay").hidden = false;
  const close = () => ($("overlay").hidden = true);
  $("overlay").onclick = (e) => { if (e.target === $("overlay")) close(); };
  wire($("dialog"), close);
  $("dialog").querySelector("button")?.focus();
}
function confirmDialog(title, text, okLabel, run) {
  dialog(`<h2>${esc(title)}</h2><p>${esc(text)}</p><div class="actions spread"><button data-no>Cancel</button><button class="primary" data-yes>${esc(okLabel)}</button></div>`, (box, close) => {
    box.querySelector("[data-no]").addEventListener("click", close);
    box.querySelector("[data-yes]").addEventListener("click", () => { close(); run(); });
  });
}
document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("overlay").hidden = true; });

// "Report a problem" (keywords and drafts).
document.querySelectorAll(".report").forEach((b) => b.addEventListener("click", () => {
  dialog(`<h2>Report a problem</h2><p class="hint">Tell us what looks wrong (a keyword that isn't in the posting, a wrong Found/Missing mark, a change that isn't true). Don't include personal details.</p>
    <textarea rows="4" id="report-text" placeholder="What looks wrong?"></textarea><div id="report-msg" class="msg" hidden></div>
    <div class="actions spread"><button data-no>Cancel</button><button class="primary" data-yes>Send report</button></div>`, (box, close) => {
    box.querySelector("[data-no]").addEventListener("click", close);
    box.querySelector("[data-yes]").addEventListener("click", async () => {
      try {
        await api("POST", "/api/report", { area: b.dataset.area, about: jobName(), detail: $("report-text").value });
        box.innerHTML = `<h2>Thanks</h2><p>Your report was sent.</p><div class="actions end"><button class="primary" data-no>Close</button></div>`;
        box.querySelector("[data-no]").addEventListener("click", close);
      } catch (err) { showMsg($("report-msg"), err.message, "error"); }
    });
  });
}));

// =====================================================================
// Step 6: export
// =====================================================================

function finalText(item) { return item.status === "rejected" ? item.original : item.text; }

function placeholdersInDraft() {
  const all = JSON.stringify(state.draft) + JSON.stringify(state.resume);
  return [...new Set([...Object.keys(state.pii), ...(all.match(/\[[A-Z_]+(?:_\d+)?\]/g) || [])])];
}

function resumeBlocks() {
  const blocks = [];
  for (const s of state.draft.resume.sections) {
    if (s.kind === "header") {
      s.lines.forEach((l, i) => blocks.push({ type: i === 0 ? "name" : "contact", text: restore(finalText(l)) }));
      continue;
    }
    blocks.push({ type: "heading", text: s.title });
    const hasBullets = s.lines.some((l) => l.bullet);
    s.lines.forEach((l, i) => {
      if (hasBullets && !l.bullet && i > 0) blocks.push({ type: "space" }); // gap before the next job or project
      blocks.push({ type: l.bullet ? "bullet" : "line", text: restore(finalText(l)), bold: hasBullets && !l.bullet });
    });
  }
  return blocks;
}

function coverBlocks() {
  const header = state.draft.resume.sections.find((s) => s.kind === "header");
  const name = restore(header?.lines[0] ? finalText(header.lines[0]) : state.pii["[NAME]"] || "");
  const blocks = [];
  if (name) blocks.push({ type: "line", text: name, bold: true });
  for (const l of header?.lines.slice(1) || []) blocks.push({ type: "line", text: restore(finalText(l)) });
  blocks.push({ type: "space" }, { type: "line", text: new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }) }, { type: "space" });
  if (state.result?.company) blocks.push({ type: "line", text: state.result.company }, { type: "space" });
  blocks.push({ type: "para", text: "Dear Hiring Manager," });
  for (const p of state.draft.cover.paragraphs) blocks.push({ type: "para", text: restore(p.text) });
  blocks.push({ type: "line", text: "Sincerely," }, { type: "line", text: name });
  return blocks;
}

const blocksToText = (blocks) => blocks.map((b) => (b.type === "bullet" ? `• ${b.text}` : b.type === "heading" ? `\n${b.text.toUpperCase()}` : b.type === "space" ? "" : b.type === "para" ? `${b.text}\n` : b.text)).join("\n");

function renderExport() {
  const a = state.approval;
  const hasCover = state.draft.cover?.paragraphs?.length > 0;
  $("export-summary").innerHTML = `Approved ${new Date(a.at).toLocaleString()} for <strong>${esc(jobName())}</strong>.` +
    (a.flags ? ` <span class="warn-text">${plural(a.flags, "flagged claim")} ${a.flags === 1 ? "was" : "were"} left unresolved.</span> You can go back and review ${a.flags === 1 ? "it" : "them"}.` : " No flagged claims were left unresolved.");
  const phs = placeholdersInDraft();
  $("pii-restore").innerHTML = phs.length
    ? phs.map((p) => `<label class="pii-row"><span class="ph">${esc(p)}</span><input type="text" data-ph="${esc(p)}" value="${esc(state.pii[p] || "")}" placeholder="Type what this should say" /></label>`).join("")
    : `<p class="hint">No personal details were hidden, so there is nothing to put back.</p>`;
  $("pii-restore").querySelectorAll("input").forEach((i) => i.addEventListener("input", () => {
    state.pii[i.dataset.ph] = i.value;
    store.set("pii", JSON.stringify(state.pii));
    preview();
  }));
  document.querySelectorAll("[data-export^='cover']").forEach((b) => (b.disabled = !hasCover));
  $("cover-export-note").textContent = hasCover ? "" : "There is no cover letter in this draft. Go back to review to write or generate one.";
  const preview = () => {
    const missing = phs.filter((p) => !state.pii[p]);
    $("export-preview").textContent = blocksToText(resumeBlocks()) + (hasCover ? `\n\n${"-".repeat(40)}\n\n${blocksToText(coverBlocks())}` : "");
    $("cover-export-note").textContent = (hasCover ? "" : "There is no cover letter in this draft. Go back to review to write or generate one. ") + (missing.length ? `Fill in ${missing.join(", ")} above, or it will appear as a placeholder in your files.` : "");
  };
  preview();
}

function download(bytes, filename, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

document.querySelectorAll("[data-export]").forEach((b) => b.addEventListener("click", () => {
  const [doc, format] = b.dataset.export.split("-");
  const blocks = doc === "resume" ? resumeBlocks() : coverBlocks();
  const safe = (s) => String(s || "").replace(/[^\p{L}\p{N} ._-]/gu, "").trim();
  const name = safe(state.pii["[NAME]"]) || "My";
  const file = `${name} ${doc === "resume" ? "Resume" : "Cover Letter"}${state.result?.company ? ` - ${safe(state.result.company)}` : ""}.${format}`;
  if (format === "pdf") download(buildPdf(blocks), file, "application/pdf");
  else download(buildDocx(blocks), file, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
}));
$("back-to-5").addEventListener("click", () => goTo(5));
$("another-job").addEventListener("click", () => { setPosting("", ""); goTo(2); });

// =====================================================================
// Start
// =====================================================================

async function refreshMe() {
  try { state.me = await api("GET", "/api/me"); } catch { /* keep the old copy */ }
}

async function openApplication(id, navigate) {
  try {
    const r = await api("GET", `/api/applications/${id}`);
    const a = r.application;
    state.appId = a.id; store.set("app", a.id);
    state.result = a.analysis;
    state.analyzedPosting = a.postingText;
    state.overrides = new Map(Object.entries(a.overrides || {}));
    state.check = r.check;
    state.versions = r.versions;
    state.regenerationsLeft = (state.me?.limits?.regenerations ?? 3) - (a.regenerations || 0);
    state.approval = a.approval || null;
    state.review = a.review || null;
    state.draft = null;
    if (a.draft) setDraft(a.draft);
    setPosting(a.postingText, a.url || "");
    renderKeywords();
    show("output");
    if (navigate) goTo(a.draft ? 5 : 3);
    return true;
  } catch {
    state.appId = null; store.del("app");
    return false;
  }
}

async function start() {
  try {
    if (!state.token) await newSession();
    state.me = await api("GET", "/api/me");
  } catch {
    $("banner").hidden = false;
    $("banner").textContent = "We couldn't reach the server. Check it's running, then reload. Anything you pasted is still here.";
    return;
  }
  state.resume = state.me.resume;
  if (state.me.ai?.mock) {
    $("banner").hidden = false;
    $("banner").innerHTML = "<strong>Demo mode.</strong> AI output is canned sample text, with deliberate mistakes so you can see the flags work. Add a Gemini key and run <code>npm start</code> for real AI.";
  }
  show("empty");
  let step = state.resume ? 2 : 1;
  if (state.resume && state.appId && (await openApplication(state.appId, false))) step = state.approval ? 6 : state.draft ? 5 : state.result ? 3 : 2;
  updateButtons();
  goTo(step);
}
start();
