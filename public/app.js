const $ = (id) => document.getElementById(id);
const els = {
  resume: $("resume"), url: $("url"), urlForm: $("url-form"), fetchBtn: $("fetch-btn"), fetchMsg: $("fetch-msg"),
  posting: $("posting"), analyzeBtn: $("analyze-btn"), confirmNote: $("confirm-note"),
  empty: $("empty-state"), progress: $("progress"), steps: $("steps"), slowMsg: $("slow-msg"), cancelBtn: $("cancel-btn"),
  unavailable: $("unavailable"), output: $("output"), summary: $("summary"),
  required: $("required"), preferred: $("preferred"), preferredCard: $("preferred-card"),
  dismissed: $("dismissed"), dismissedCount: $("dismissed-count"),
  missingList: $("missing-list"), copyMissing: $("copy-missing"),
  sourcePanel: $("source-panel"), sourceText: $("source-text"), sourceNote: $("source-note"),
};

let result = null;          // last analysis from the server
let analyzedPosting = "";   // the posting text that result belongs to
const overrides = new Map(); // keyword id -> "have" | "dismissed"
let controller = null;
let currentStep = 1;

// Keep inputs across reloads, so an error or refresh never loses the student's work.
for (const id of ["resume", "posting", "url"]) {
  els[id].value = localStorage.getItem(`cc-${id}`) || "";
  els[id].addEventListener("input", () => { localStorage.setItem(`cc-${id}`, els[id].value); updateButtons(); });
}

function updateButtons() {
  const hasResume = els.resume.value.trim().length > 0;
  const hasPosting = els.posting.value.trim().length > 0;
  $("to-step-2").disabled = !hasResume;
  $("resume-note").textContent = hasResume ? "" : "Add your resume to continue.";
  els.analyzeBtn.disabled = !hasPosting || Boolean(controller);
  els.confirmNote.textContent = hasPosting ? "Check the text is the job description, then analyze." : "Add a link or paste the posting to continue.";
  // Steps go in order: the stepper only lets you go back, never skip ahead.
  document.querySelectorAll(".step").forEach((b) => (b.disabled = Number(b.dataset.step) > currentStep));
}

// ---------- Steps: 1 Resume -> 2 Job posting -> 3 Keywords (in order) ----------
function canEnter(n) {
  if (n >= 2 && !els.resume.value.trim()) return false;
  if (n >= 3 && !result && !controller) return false;
  return true;
}
function goTo(n) {
  if (!canEnter(n)) return;
  currentStep = n;
  for (const i of [1, 2, 3]) $(`step-${i}`).hidden = i !== n;
  document.querySelectorAll(".step").forEach((b) => {
    const s = Number(b.dataset.step);
    b.classList.toggle("current", s === n);
    b.classList.toggle("done", s < n);
  });
  document.querySelectorAll(".stepper .bar").forEach((bar, i) => bar.classList.toggle("done", i + 1 < n));
  updateButtons();
  window.scrollTo({ top: 0, behavior: "smooth" });
}
document.querySelectorAll(".step").forEach((b) => b.addEventListener("click", () => {
  const n = Number(b.dataset.step);
  if (n < currentStep) goTo(n); // back only
}));
$("to-step-2").addEventListener("click", () => goTo(2));
$("back-to-1").addEventListener("click", () => goTo(1));
$("back-to-2").addEventListener("click", () => goTo(2));
$("start-over").addEventListener("click", () => {
  els.url.value = els.posting.value = "";
  localStorage.removeItem("cc-url"); localStorage.removeItem("cc-posting");
  showMsg(els.fetchMsg, "");
  updateButtons();
  goTo(2);
});
goTo(1);

// ---------- Intro: remove the overlay once it has faded (or on click) ----------
const intro = $("intro");
if (intro) {
  const done = () => intro.remove();
  intro.addEventListener("click", () => { intro.classList.add("skip"); setTimeout(done, 260); });
  intro.addEventListener("animationend", (e) => { if (e.target === intro) done(); });
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) done();
}

function showMsg(el, text, kind) {
  el.textContent = text;
  el.className = `msg ${kind || ""}`;
  el.hidden = !text;
}

// ---------- A1: fetch posting from a link ----------
els.urlForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  showMsg(els.fetchMsg, "Fetching the posting…", "info");
  els.fetchBtn.disabled = true;
  try {
    const r = await fetch("/api/fetch", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: els.url.value }),
    }).then((r) => r.json());
    if (r.ok) {
      els.posting.value = r.text;
      localStorage.setItem("cc-posting", r.text);
      showMsg(els.fetchMsg, "Got it. Check the text below is the job description (trim menus or footers if needed), then press Find keywords.", "ok");
    } else {
      showMsg(els.fetchMsg, r.message, "error");
      els.posting.focus();
    }
  } catch {
    showMsg(els.fetchMsg, "Something went wrong fetching that link. Paste the job description below instead.", "error");
  } finally {
    els.fetchBtn.disabled = false;
    updateButtons();
  }
});

// Samples
document.querySelectorAll(".sample").forEach((b) =>
  b.addEventListener("click", async () => {
    els.posting.value = await fetch(`/samples/${b.dataset.file}.txt`).then((r) => r.text());
    localStorage.setItem("cc-posting", els.posting.value);
    showMsg(els.fetchMsg, "");
    updateButtons();
  }));
$("sample-resume").addEventListener("click", async () => {
  els.resume.value = await fetch("/samples/resume-sample.txt").then((r) => r.text());
  localStorage.setItem("cc-resume", els.resume.value);
  updateButtons();
});

// ---------- A2: analyze ----------
const STEPS = ["Reading the posting", "Finding required and preferred keywords", "Checking each keyword against the posting text", "Comparing with your resume"];

function startProgress() {
  els.steps.innerHTML = STEPS.map((s) => `<li>${s}</li>`).join("");
  const items = [...els.steps.children];
  let i = 0;
  items[0].className = "active";
  const stepTimer = setInterval(() => {
    if (i < items.length - 1) { items[i].className = "done"; items[++i].className = "active"; }
  }, 1500);
  const slowTimer = setTimeout(() => (els.slowMsg.hidden = false), 15_000);
  return () => { clearInterval(stepTimer); clearTimeout(slowTimer); els.slowMsg.hidden = true; };
}

function show(view) {
  els.empty.hidden = view !== "empty";
  els.progress.hidden = view !== "progress";
  els.unavailable.hidden = view !== "unavailable";
  els.output.hidden = view !== "output";
}

els.analyzeBtn.addEventListener("click", async () => {
  controller = new AbortController();
  updateButtons();
  goTo(3);
  show("progress");
  const stop = startProgress();
  const posting = els.posting.value;
  try {
    const res = await fetch("/api/analyze", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
      body: JSON.stringify({ posting, resume: els.resume.value }),
    });
    const r = await res.json();
    if (!r.ok) {
      els.unavailable.innerHTML = `<h2>Analysis unavailable</h2><p>${esc(r.message)}</p><button id="retry">Try again</button>`;
      $("retry").onclick = () => els.analyzeBtn.click();
      show("unavailable");
      return;
    }
    if (posting !== analyzedPosting) overrides.clear();
    result = r;
    analyzedPosting = posting;
    render();
    show("output");
  } catch (err) {
    if (err.name === "AbortError") { show(result ? "output" : "empty"); return; }
    els.unavailable.innerHTML = `<h2>Analysis unavailable</h2><p>We couldn't reach the server. Your posting and resume are still here. Try again in a minute.</p>`;
    show("unavailable");
  } finally {
    stop();
    controller = null;
    updateButtons();
  }
});

els.cancelBtn.addEventListener("click", () => controller?.abort());

// ---------- A3: Found / Missing, overrides, dismissed ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const LABEL = { found: "Found", missing: "Missing", check: "Check", have: "I have this" };

function effectiveStatus(kw) {
  return overrides.get(kw.id) === "have" ? "have" : kw.status;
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
  li.querySelectorAll("button").forEach((b) =>
    b.addEventListener("click", () => {
      const act = b.dataset.act;
      if (act === "source") return showSource(kw);
      if (act === "have") overrides.set(kw.id, "have");
      if (act === "dismiss") overrides.set(kw.id, "dismissed");
      if (act === "restore" || act === "undo") overrides.delete(kw.id);
      render();
    }));
  return li;
}

function render() {
  if (!result) return;
  els.required.innerHTML = els.preferred.innerHTML = els.dismissed.innerHTML = "";
  els.sourcePanel.hidden = true;

  if (!result.isPosting) {
    els.summary.innerHTML = `<h2>This doesn't look like a job posting</h2><p>${esc(result.notice || "No keywords were extracted.")}</p><p class="hint">Paste the full job description, including the requirements, and try again.</p>`;
    $("required-card").hidden = els.preferredCard.hidden = $("dismissed-card").hidden = $("gap-card").hidden = true;
    return;
  }
  $("required-card").hidden = els.preferredCard.hidden = $("dismissed-card").hidden = $("gap-card").hidden = false;

  const all = [...result.required, ...result.preferred];
  const active = all.filter((k) => overrides.get(k.id) !== "dismissed");
  const dismissed = all.filter((k) => overrides.get(k.id) === "dismissed");

  for (const kw of result.required) if (overrides.get(kw.id) !== "dismissed") els.required.append(row(kw));
  for (const kw of result.preferred) if (overrides.get(kw.id) !== "dismissed") els.preferred.append(row(kw));
  if (!els.required.children.length) els.required.innerHTML = `<li class="hint">No required keywords.</li>`;
  if (!els.preferred.children.length) {
    els.preferred.innerHTML = `<li class="hint">${result.preferredNoneListed ? "Preferred: none listed. This posting doesn't separate required from preferred, so everything is under Required." : "No preferred keywords."}</li>`;
  }
  for (const kw of dismissed) els.dismissed.append(row(kw, true));
  els.dismissedCount.textContent = dismissed.length;

  const count = (s) => active.filter((k) => effectiveStatus(k) === s).length;
  const reqMissing = result.required.filter((k) => overrides.get(k.id) !== "dismissed" && effectiveStatus(k) === "missing").length;
  const reqCheck = result.required.filter((k) => overrides.get(k.id) !== "dismissed" && effectiveStatus(k) === "check").length;
  const unsure = active.filter((k) => k.unsure).length;
  const reqActive = result.required.filter((k) => overrides.get(k.id) !== "dismissed");
  const reqCovered = reqActive.filter((k) => ["found", "have"].includes(effectiveStatus(k))).length;
  const pct = reqActive.length ? Math.round((100 * reqCovered) / reqActive.length) : 100;
  els.summary.innerHTML = `
    <div class="ring" style="--pct:${pct}" title="${reqCovered} of ${reqActive.length} required keywords found"><span><b>${pct}%</b><small>required<br>covered</small></span></div>
    <h2>${esc(result.roleTitle || "Job posting")}${result.company ? ` · ${esc(result.company)}` : ""}</h2>
    <p class="counts"><span class="chip found">${count("found") + count("have")} found</span>
      <span class="chip missing">${count("missing")} missing</span>
      ${count("check") ? `<span class="chip check">${count("check")} to check</span>` : ""}
      ${unsure ? `<span class="unsure">${unsure} unsure</span>` : ""}</p>
    <p class="hint">${reqMissing ? `${reqMissing} required keyword${reqMissing > 1 ? "s are" : " is"} missing from your resume. ` : reqCheck ? `${reqCheck} required item${reqCheck > 1 ? "s" : ""} to confirm yourself. ` : "Your resume covers every required keyword. "}
      Click <em>Source</em> on any keyword to see the line it came from. The AI can be wrong, so check anything that looks off.
      ${result.cached ? " (Cached result: no new AI call.)" : ` (${result.model}, ${(result.ms / 1000).toFixed(1)}s)`}</p>`;

  const missing = active.filter((k) => ["missing", "check"].includes(effectiveStatus(k)));
  els.missingList.textContent = missing.length
    ? missing.map((k) => `${k.group === "required" ? "[Required]" : "[Preferred]"} ${k.keyword}${effectiveStatus(k) === "check" ? " (check)" : ""}`).join("\n")
    : "Nothing missing.";
}

els.copyMissing.addEventListener("click", async () => {
  await navigator.clipboard.writeText(els.missingList.textContent);
  els.copyMissing.textContent = "Copied";
  setTimeout(() => (els.copyMissing.textContent = "Copy missing list"), 1500);
});

// ---------- "Wrong without knowing it": show the source beside the keyword ----------
function showSource(kw) {
  const text = analyzedPosting;
  const idx = findLoose(text, kw.evidence);
  els.sourceNote.innerHTML = `<strong>${esc(kw.keyword)}</strong> (${kw.group}). ` +
    (idx ? "Highlighted below is the line the AI used." : `<span class="warn-text">The AI's quote wasn't found in the posting: "${esc(kw.evidence)}". It may be invented. Check before relying on it.</span>`);
  els.sourceText.innerHTML = idx
    ? `${esc(text.slice(0, idx[0]))}<mark>${esc(text.slice(idx[0], idx[1]))}</mark>${esc(text.slice(idx[1]))}`
    : esc(text);
  els.sourcePanel.hidden = false;
  els.sourcePanel.querySelector("mark")?.scrollIntoView({ block: "center", behavior: "smooth" });
}

// Find evidence in the original text, tolerant of whitespace and quote-style differences.
function findLoose(text, quote) {
  if (!quote) return null;
  const pattern = quote.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['\u2018\u2019]/g, "['\u2018\u2019]")).join("\\s+");
  const m = new RegExp(pattern, "i").exec(text);
  return m ? [m.index, m.index + m[0].length] : null;
}

$("close-source").addEventListener("click", () => (els.sourcePanel.hidden = true));
