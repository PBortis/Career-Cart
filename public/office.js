// Career office side.
//   C1  advisor view: insights for each student who agreed to share
//   C5  job import: paste a company careers link, list its entry-level jobs
// Advisors see activity, never résumé or cover letter text.

import { diffWords } from '/lib/files.js';

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const state = {
  code: sessionStorage.getItem('cc-office') || '',
  data: null,
  selected: null,
  view: 'students',
  reviews: [],
  rq: null,
  rqKey: null,
  rqDrafts: {},
  rqBusy: false,
  candidates: null,
  tpBusy: null,
  tpError: null,
};

class ApiError extends Error {
  constructor(status, body) {
    super(body?.message || 'Something went wrong.');
    this.status = status;
    this.body = body || {};
  }
}
async function api(method, path, body, signal) {
  const res = await fetch(path, {
    method,
    signal,
    headers: { 'Content-Type': 'application/json', 'x-office-code': state.code },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* empty */
  }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}
function showMsg(el, text, kind) {
  el.textContent = text || '';
  el.className = `msg ${kind || ''}`;
  el.hidden = !text;
}
const ago = (iso) => {
  if (!iso) return 'never';
  const d = Math.floor((Date.now() - new Date(iso)) / 86_400_000);
  return d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`;
};

// ---------- sign-in ----------

$('gate-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  state.code = $('code').value.trim();
  await load(true);
});

async function load(fromGate) {
  try {
    state.data = await api('GET', '/api/office/overview');
  } catch (err) {
    if (fromGate)
      showMsg(
        $('gate-msg'),
        err.status === 403 ? err.message : "We couldn't reach the server. Try again.",
        'error',
      );
    $('gate').hidden = false;
    $('topnav').hidden = true;
    ['students', 'reviews', 'jobs', 'reports'].forEach((v) => ($(`view-${v}`).hidden = true));
    return;
  }
  sessionStorage.setItem('cc-office', state.code);
  $('gate').hidden = true;
  $('topnav').hidden = false;
  if (state.data.ai?.mock) {
    $('banner-wrap').hidden = false;
    $('banner').innerHTML =
      '<strong>Demo mode.</strong> AI talking points are canned sample text.';
  }
  refreshBadge();
  if (!state.selected || !state.data.students.some((s) => s.id === state.selected))
    state.selected = state.data.students[0]?.id || null;
  render();
}

document.querySelectorAll('#topnav .tab').forEach((t) =>
  t.addEventListener('click', () => {
    state.view = t.dataset.view;
    render();
  }),
);

function render() {
  document
    .querySelectorAll('#topnav .tab')
    .forEach((t) => t.classList.toggle('current', t.dataset.view === state.view));
  ['students', 'reviews', 'jobs', 'reports'].forEach(
    (v) => ($(`view-${v}`).hidden = v !== state.view),
  );
  if (state.view === 'students') renderStudents();
  if (state.view === 'reviews') loadReviews();
  if (state.view === 'jobs') renderJobs();
  if (state.view === 'reports') renderReports();
}

// ---------- C1: students ----------

function renderStudents() {
  const { students, notSharing } = state.data;
  $('student-list').innerHTML = students.length
    ? students
        .map(
          (
            s,
          ) => `<li><button data-id="${esc(s.id)}" class="${s.id === state.selected ? 'current' : ''}"><strong>${esc(s.name)}</strong>
        <small>${esc([s.program, s.gradYear].filter(Boolean).join(' · ') || s.email)}</small><small>${s.applications} posting${s.applications === 1 ? '' : 's'} · active ${ago(s.lastActive)}</small></button></li>`,
        )
        .join('')
    : `<li class="hint">No students are sharing yet.</li>`;
  $('student-list')
    .querySelectorAll('button')
    .forEach((b) =>
      b.addEventListener('click', () => {
        state.selected = b.dataset.id;
        state.tpError = null;
        renderStudents();
      }),
    );
  $('not-sharing-wrap').hidden = !notSharing.length;
  $('not-sharing-count').textContent = notSharing.length;
  $('not-sharing').innerHTML = notSharing
    .map((r) => `<li>${esc(r.name)} <span class="hint">${esc(r.email)}</span></li>`)
    .join('');

  const s = students.find((x) => x.id === state.selected);
  const detail = $('student-detail');
  if (!students.length) {
    // Empty (first use): never a blank screen. Say what's missing and offer one clear next action.
    detail.innerHTML = `<div class="card empty"><h2>Add students to get started</h2>
      <p>${notSharing.length ? `${notSharing.length} student${notSharing.length === 1 ? ' is' : 's are'} on your list, but none has turned on sharing yet.` : 'Once students share their activity, their gaps and talking points appear here.'}</p>
      <p class="hint">Students choose to share from step 1 of Career Cart (“Share my activity with my career office”). You only ever see activity, not their documents.</p>
      <div class="stack row" style="justify-content:center"><button class="primary" id="empty-invite">Copy invite link for students</button><button id="empty-upload">Upload student list (CSV)</button></div></div>`;
    $('empty-invite').addEventListener('click', copyInvite);
    $('empty-upload').addEventListener('click', () => $('roster-file').click());
    return;
  }
  if (!s) {
    detail.innerHTML = `<div class="card"><p class="hint">No student selected. Pick one from the list.</p></div>`;
    return;
  }

  const tp = s.talkingPoints;
  const busy = state.tpBusy === s.id;
  detail.innerHTML = `
    <div class="card"><h2>${esc(s.name)}</h2>
      <p class="hint">${esc([s.program, s.gradYear && `Class of ${s.gradYear}`, s.email].filter(Boolean).join(' · '))}<br>Last active ${ago(s.lastActive)} · ${s.applications} posting${s.applications === 1 ? '' : 's'} analysed</p></div>
    <div class="card" id="tp-card">
      <h2 style="display:flex;justify-content:space-between;align-items:center;gap:10px">Top talking points
        <button id="tp-btn" ${busy || !s.applications ? 'disabled' : ''}>${tp ? 'Regenerate' : 'Generate AI talking points'}</button></h2>
      <div id="tp-body">${talkingPointsHtml(s, tp, busy)}</div>
    </div>
    <div class="card"><h2>Insights <span class="tag">no AI: counted from the student's activity</span></h2>
      ${s.insights
        .map(
          (i, n) => `<div class="insight"><div>${esc(i.text)}</div>
        <div class="from"><span>From: ${esc(i.source)}</span>${i.unsure ? `<span class="unsure" title="Based on a single posting">Unsure: little data</span>` : ''}
        <button class="link" data-report="${n}">Report a problem</button></div></div>`,
        )
        .join('')}
    </div>`;
  $('tp-btn').addEventListener('click', () => generateTalkingPoints(s));
  detail
    .querySelectorAll('[data-report]')
    .forEach((b) =>
      b.addEventListener('click', () =>
        reportInsight(s, s.insights[Number(b.dataset.report)].text),
      ),
    );
  detail
    .querySelectorAll('[data-report-tp]')
    .forEach((b) =>
      b.addEventListener('click', () =>
        reportInsight(s, tp.points[Number(b.dataset.reportTp)].point),
      ),
    );
  $('tp-cancel')?.addEventListener('click', () => state.tpAbort?.abort());
}

function talkingPointsHtml(s, tp, busy) {
  if (busy)
    return `<p class="msg info">Generating talking points… <button class="link" id="tp-cancel">Cancel</button></p><p class="msg warn" id="tp-slow" hidden>Taking longer than usual. You can wait on this page, or go ahead with the insights below.</p>`;
  if (state.tpError)
    return `<p class="msg error">${esc(state.tpError)}</p>${tp ? pointsHtml(tp, true) : ''}`;
  if (!s.applications)
    return `<p class="hint">This student hasn't analysed a posting yet, so there is nothing to base talking points on.</p>`;
  if (!tp)
    return `<p class="hint">Click the <strong>Generate AI talking points</strong> button above.</p>`;
  return pointsHtml(tp, false);
}
function pointsHtml(tp, stale) {
  return `${stale ? `<p class="hint">Showing the points generated ${ago(tp.generatedAt)}.</p>` : ''}
    ${tp.unsure ? `<p class="msg warn"><strong>The AI isn't sure about these.</strong> ${esc(tp.reason || '')} Use your own judgement.</p>` : ''}
    <ol>${tp.points
      .map(
        (
          p,
          n,
        ) => `<li>${esc(p.point)}<div class="from" style="font-size:12px;color:var(--muted)">Based on: ${esc(p.basedOn || 'not stated')}
      ${p.grounded ? '' : `<span class="unsure" title="We couldn't match this to a recorded fact">Unsure: source not matched</span>`} <button class="link" data-report-tp="${n}">Report a problem</button></div></li>`,
      )
      .join('')}</ol>
    <p class="hint"><span class="tag">AI-generated</span> ${new Date(tp.generatedAt).toLocaleString()}. Written from the insights below only; the AI never sees the student's name or documents.</p>`;
}

async function generateTalkingPoints(s) {
  state.tpBusy = s.id;
  state.tpError = null;
  state.tpAbort = new AbortController();
  renderStudents();
  const slow = setTimeout(() => {
    const el = $('tp-slow');
    if (el) el.hidden = false;
  }, 10_000);
  try {
    const r = await api(
      'POST',
      `/api/office/students/${s.id}/talking-points`,
      {},
      state.tpAbort.signal,
    );
    s.talkingPoints = r.talkingPoints;
  } catch (err) {
    if (err.name !== 'AbortError')
      state.tpError =
        err instanceof ApiError
          ? err.message
          : "We couldn't reach the server. Try again, or go ahead with advising on your own.";
  } finally {
    clearTimeout(slow);
    state.tpBusy = null;
    renderStudents();
  }
}

function reportInsight(student, about) {
  dialog(
    `<h2>Report a problem</h2><p class="hint">“${esc(about)}”</p><textarea id="report-text" rows="3" placeholder="What looks wrong?"></textarea><div id="report-msg" class="msg" hidden></div>
    <div class="actions spread"><button data-no>Cancel</button><button class="primary" data-yes>Send report</button></div>`,
    (box, close) => {
      box.querySelector('[data-no]').addEventListener('click', close);
      box.querySelector('[data-yes]').addEventListener('click', async () => {
        try {
          await api('POST', '/api/office/reports', {
            studentId: student.id,
            about,
            detail: $('report-text').value,
          });
          close();
          load();
        } catch (err) {
          showMsg($('report-msg'), err.message, 'error');
        }
      });
    },
  );
}

async function copyInvite() {
  const link = `${location.origin}/`;
  const text = `Tailor your résumé for each job with Career Cart: ${link}\nTo let the career office help you, open step 1 and turn on “Share my activity with my career office”.`;
  try {
    await navigator.clipboard.writeText(text);
    showMsg($('roster-msg'), 'Invite copied. Paste it into an email or newsletter.', 'ok');
  } catch {
    showMsg($('roster-msg'), text, 'info');
  }
}
$('invite').addEventListener('click', copyInvite);

$('roster-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (!/\.csv$/i.test(file.name))
    return showMsg(
      $('roster-msg'),
      `${file.name} isn't a CSV file. Export your list as CSV (name, email, program, grad year) and try again.`,
      'error',
    );
  try {
    const r = await api('POST', '/api/office/roster', { csv: await file.text() });
    showMsg(
      $('roster-msg'),
      `${r.added} student${r.added === 1 ? '' : 's'} added or updated.${r.skipped ? ` ${r.skipped} row${r.skipped === 1 ? '' : 's'} skipped (no valid email).` : ''}`,
      'ok',
    );
    await load();
  } catch (err) {
    showMsg($('roster-msg'), err.message, 'error');
  }
});

// ---------- C5: jobs ----------

function renderJobs() {
  const jobs = state.data.jobs;
  $('listed').innerHTML = jobs.length
    ? `<table class="jobs"><tr><th>Job</th><th>Company</th><th></th></tr>${jobs.map((j) => `<tr><td>${j.url ? `<a href="${esc(j.url)}" target="_blank" rel="noopener">${esc(j.title)}</a>` : esc(j.title)}<div class="hint" style="margin:0">${esc(j.location || '')}${j.description ? ' · description saved' : ''}</div></td><td>${esc(j.company)}</td><td><button class="link" data-remove="${esc(j.id)}">Remove</button></td></tr>`).join('')}</table>`
    : `<p class="hint">No jobs are listed yet. Paste a company careers link above, or add a job by hand.</p>`;
  $('listed')
    .querySelectorAll('[data-remove]')
    .forEach((b) =>
      b.addEventListener('click', async () => {
        state.data.jobs = (await api('DELETE', `/api/office/jobs/${b.dataset.remove}`)).jobs;
        renderJobs();
      }),
    );
  renderCandidates();
}

function renderCandidates() {
  const c = state.candidates;
  const el = $('import-results');
  if (!c) {
    el.innerHTML = '';
    return;
  }
  const relevant = c.jobs.filter((j) => j.relevant).length;
  el.innerHTML = `<p class="hint">Found ${c.jobs.length} job${c.jobs.length === 1 ? '' : 's'}; ${relevant} look${relevant === 1 ? 's' : ''} suitable for students and new graduates. Check the list: a link on the page isn't always a job.</p>
    <label for="c-company">Company name shown to students</label><input type="text" id="c-company" value="${esc(c.company)}" />
    <table class="jobs"><tr><th></th><th>Job</th><th>Location</th></tr>${c.jobs
      .map(
        (
          j,
          i,
        ) => `<tr><td><input type="checkbox" data-i="${i}" ${j.relevant ? 'checked' : ''} aria-label="List ${esc(j.title)}" /></td>
      <td><a href="${esc(j.url)}" target="_blank" rel="noopener">${esc(j.title)}</a>${j.relevant ? (j.early ? ` <span class="tag">early career</span>` : '') : ` <span class="tag">senior</span>`}</td><td>${esc(j.location)}</td></tr>`,
      )
      .join('')}</table>
    <div class="actions spread"><button id="c-clear">Discard</button><button class="primary" id="c-publish">List selected jobs for students</button></div>`;
  $('c-clear').addEventListener('click', () => {
    state.candidates = null;
    renderCandidates();
  });
  $('c-publish').addEventListener('click', async () => {
    const picked = [...el.querySelectorAll('input[type=checkbox]:checked')].map(
      (b) => c.jobs[Number(b.dataset.i)],
    );
    try {
      const r = await api('POST', '/api/office/jobs', {
        jobs: picked,
        company: $('c-company').value,
      });
      state.data.jobs = r.jobs;
      state.candidates = null;
      showMsg(
        $('import-msg'),
        `${r.added} job${r.added === 1 ? '' : 's'} listed for students.${r.duplicates ? ` ${r.duplicates} already listed.` : ''}`,
        'ok',
      );
      renderJobs();
    } catch (err) {
      showMsg($('import-msg'), err.message, 'error');
    }
  });
}

$('import-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('import-btn').disabled = true;
  showMsg($('import-msg'), 'Looking for jobs on that page…', 'info');
  const slow = setTimeout(
    () =>
      showMsg(
        $('import-msg'),
        'Still looking. Some sites are slow to answer; this stops after 10 seconds.',
        'warn',
      ),
    5000,
  );
  try {
    const r = await api('POST', '/api/office/jobs/import', { url: $('import-url').value });
    if (r.ok) {
      state.candidates = r;
      showMsg($('import-msg'), '');
    } else {
      state.candidates = null;
      showMsg($('import-msg'), r.message, 'error');
      $('manual-card').open = true;
    } // input stays in the box
    renderCandidates();
  } catch (err) {
    showMsg(
      $('import-msg'),
      err instanceof ApiError
        ? err.message
        : "We couldn't reach the server. The link is still in the box. Try again.",
      'error',
    );
  } finally {
    clearTimeout(slow);
    $('import-btn').disabled = false;
  }
});

$('m-add').addEventListener('click', async () => {
  try {
    const r = await api('POST', '/api/office/jobs', {
      jobs: [
        {
          title: $('m-title').value,
          company: $('m-company').value,
          url: $('m-url').value.trim(),
          description: $('m-desc').value,
        },
      ],
    });
    state.data.jobs = r.jobs;
    ['m-title', 'm-company', 'm-url', 'm-desc'].forEach((id) => ($(id).value = ''));
    showMsg(
      $('manual-msg'),
      r.added ? 'Listed for students.' : 'That job is already listed.',
      'ok',
    );
    renderJobs();
  } catch (err) {
    showMsg($('manual-msg'), err.message, 'error');
  }
});

// ---------- human review: the reviewer's side ----------
// A student's request is an explicit "please read my documents", so the reviewer sees
// that request's frozen copy. It has placeholders ([NAME], [EMAIL]) instead of contact details.

const OPEN = new Set(['submitted', 'in_review']);
const STATUS_LABEL = {
  submitted: 'Waiting',
  in_review: 'In review',
  reviewed: 'Returned',
  completed: 'Student decided',
  cancelled: 'Cancelled',
};
const when = (iso) =>
  iso
    ? new Date(iso).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })
    : '';

async function refreshBadge() {
  try {
    const r = await api('GET', '/api/office/reviews');
    state.reviews = r.items;
    const n = r.items.filter((i) => OPEN.has(i.status)).length;
    $('rq-badge').hidden = !n;
    $('rq-badge').textContent = n;
  } catch {
    /* the badge is a convenience */
  }
}

async function loadReviews() {
  await refreshBadge();
  if (!state.rqKey || !state.reviews.some((i) => i.key === state.rqKey))
    state.rqKey =
      state.reviews.find((i) => OPEN.has(i.status))?.key || state.reviews[0]?.key || null;
  renderQueue();
  await openReview(state.rqKey);
}

function renderQueue() {
  $('rq-list').innerHTML = state.reviews.length
    ? state.reviews
        .map(
          (
            i,
          ) => `<li><button data-key="${esc(i.key)}" class="${i.key === state.rqKey ? 'current' : ''}"><span><strong>${esc(i.student)}</strong> <span class="rq-status ${i.status}">${STATUS_LABEL[i.status]}</span></span>
        <small>${esc([i.role, i.company].filter(Boolean).join(' at ') || 'Job posting')}</small><small>Sent ${when(i.requestedAt)}${i.verifyFlags ? ` · ${i.verifyFlags} flagged` : ''}${i.reviewerName && i.status !== 'submitted' ? ` · ${esc(i.reviewerName)}` : ''}</small></button></li>`,
        )
        .join('')
    : `<li class="hint">No requests yet.</li>`;
  $('rq-list')
    .querySelectorAll('button')
    .forEach((b) =>
      b.addEventListener('click', () => {
        state.rqKey = b.dataset.key;
        renderQueue();
        openReview(b.dataset.key);
      }),
    );
}

async function openReview(key) {
  const box = $('rq-detail');
  if (!key) {
    box.innerHTML = `<div class="card empty"><h2>No review requests yet</h2><p>When a student asks for a human review from step 5 of Career Cart, it shows up here with their tailored résumé and cover letter.</p></div>`;
    return;
  }
  try {
    state.rq = (await api('GET', `/api/office/reviews/${key}`)).review;
  } catch (err) {
    box.innerHTML = `<div class="card msg error"><h2>Couldn't open that request</h2><p>${esc(err.message)}</p><button id="rq-reload">Refresh the list</button></div>`;
    $('rq-reload').addEventListener('click', loadReviews);
    return;
  }
  renderReview();
}

// Comments the reviewer is writing are kept in this browser tab until they're sent, so a refresh loses nothing.
const draftKey = () => `cc-rq-${state.rqKey}`;
function drafts() {
  if (!state.rqDrafts[state.rqKey]) {
    try {
      state.rqDrafts[state.rqKey] = JSON.parse(sessionStorage.getItem(draftKey())) || {
        overall: '',
        comments: {},
      };
    } catch {
      state.rqDrafts[state.rqKey] = { overall: '', comments: {} };
    }
  }
  return state.rqDrafts[state.rqKey];
}
const saveDrafts = () => sessionStorage.setItem(draftKey(), JSON.stringify(drafts()));

function flagsHtml(flags) {
  return (flags || [])
    .map(
      (f) =>
        `<div class="flag ${f.level}"><span class="badge ${f.level}">${f.level === 'verify' ? 'Verify accuracy' : 'Check'}</span> ${esc(f.why)}</div>`,
    )
    .join('');
}

function itemHtml(item, kind, label, editable, extraClass = '') {
  const d = drafts().comments[item.id];
  const mine = state.rq.status === 'in_review';
  const sent = state.rq.feedback?.comments?.find((c) => c.targetId === item.id);
  const shown =
    kind === 'line' && item.changed
      ? diffWords(item.original, item.text)
          .map((w) => (w.added ? `<ins>${esc(w.text)}</ins>` : esc(w.text)))
          .join(' ')
      : esc(item.text);
  const lv = item.flags?.some((f) => f.level === 'verify')
    ? 'verify'
    : item.flags?.length
      ? 'check'
      : '';
  return `<div class="ln ${kind === 'line' && item.changed ? 'changed' : ''} ${lv ? `lv-${lv}` : ''} ${extraClass}" data-id="${esc(item.id)}" data-label="${esc(label)}" data-editable="${editable ? 1 : 0}" data-text="${esc(item.text)}">
    <div class="ln-text ${item.bullet ? 'bullet' : ''}">${shown}</div>
    ${item.changed && item.original !== item.text ? `<div class="ln-meta"><div class="src"><strong>Student's original:</strong> <q>${esc(item.original)}</q></div></div>` : ''}
    ${(item.flags || []).length ? `<div class="ln-meta">${flagsHtml(item.flags)}</div>` : ''}
    ${
      sent
        ? `<div class="rq-mine"><strong>Your comment:</strong> ${esc(sent.text)}${sent.suggestion ? `<br><strong>Suggested:</strong> ${esc(sent.suggestion)}` : ''}<br><span class="hint">${sent.decision === 'pending' ? "Student hasn't decided yet" : `Student ${sent.decision} this`}</span></div>`
        : mine
          ? d
            ? commentForm(item.id, d, editable, item.text)
            : `<div class="ln-actions"><button class="mini" data-comment="${esc(item.id)}">Comment</button></div>`
          : ''
    }
  </div>`;
}

function commentForm(id, d, editable, text) {
  return `<div class="rq-form" data-form="${esc(id)}">
    <label class="hint" for="rq-t-${esc(id)}">Your comment</label>
    <textarea id="rq-t-${esc(id)}" rows="2" maxlength="1500" data-field="text">${esc(d.text || '')}</textarea>
    ${
      editable
        ? `<label class="hint" for="rq-s-${esc(id)}">Suggested wording <span>(optional: the student can accept it into their draft)</span></label>
    <textarea id="rq-s-${esc(id)}" rows="2" maxlength="1000" data-field="suggestion" placeholder="${esc(text)}">${esc(d.suggestion || '')}</textarea>`
        : `<p class="hint">Contact, education, employer, title and date lines can be commented on but not reworded.</p>`
    }
    <div class="ln-actions"><button class="mini" data-discard="${esc(id)}">Discard</button></div>
  </div>`;
}

function renderReview() {
  const rv = state.rq;
  const box = $('rq-detail');
  const snap = rv.snapshot;
  const mine = rv.status === 'in_review';
  const kw = snap.keywords || [];
  const miss = kw.filter((k) => k.status === 'missing');
  const nDrafts = Object.values(drafts().comments).filter(
    (c) => (c.text || '').trim() || (c.suggestion || '').trim(),
  ).length;

  const head = `<div class="card"><h2>${esc([snap.job.roleTitle, snap.job.company].filter(Boolean).join(' at ') || 'Job posting')} <span class="rq-status ${rv.status}">${STATUS_LABEL[rv.status]}</span></h2>
    <p class="hint">From ${esc(rv.student)} · sent ${when(rv.requestedAt)}${rv.reviewerName ? ` · reviewer: ${esc(rv.reviewerName)}` : ''}${rv.status === 'completed' || rv.status === 'reviewed' ? ` · returned ${when(rv.returnedAt)}` : ''}</p>
    ${rv.note ? `<div class="rq-mine"><strong>The student asked:</strong> ${esc(rv.note)}</div>` : ''}
    <p class="hint" style="margin-top:8px">Contact details are hidden from you: you'll see placeholders like [NAME]. Each change the AI made is highlighted, with the student's original and any accuracy flags.</p>
    ${kw.length ? `<p class="hint"><strong>Keyword match:</strong> ${kw.filter((k) => k.status !== 'missing').length} of ${kw.length} covered${miss.length ? `. Missing: ${miss.map((k) => esc(k.keyword)).join(', ')}` : ''}</p>` : ''}
    ${rv.status === 'submitted' ? `<div class="stack row"><input type="text" id="rq-name" maxlength="60" placeholder="Your name as the student will see it" value="${esc(sessionStorage.getItem('cc-reviewer-name') || '')}" style="max-width:280px" /><button class="primary" id="rq-start">Start review</button></div><p class="hint">Starting tells the student you're on it, and pauses regenerating their draft so your comments stay lined up.</p>` : ''}
    ${rv.status === 'cancelled' ? `<p class="msg info">The student cancelled this request.</p>` : ''}
    <div id="rq-msg" class="msg" hidden></div></div>`;

  const doc = `<div class="card rq-doc"><div class="doc-head"><div class="tabs"><button class="tab current" data-rq-tab="resume">Tailored résumé</button><button class="tab" data-rq-tab="cover">Cover letter</button></div></div>
    <div class="doc" id="rq-resume">${snap.resume.sections.map((s, si) => `${s.kind === 'header' ? '' : `<h3>${esc(s.title)}</h3>`}${s.lines.map((l, i) => itemHtml(l, 'line', `${s.title}, line ${i + 1}`, l.editable && s.kind !== 'header', s.kind === 'header' && i === 0 ? 'name' : '')).join('')}`).join('')}</div>
    <div class="doc" id="rq-cover" hidden>${snap.cover.paragraphs.length ? snap.cover.paragraphs.map((p, i) => itemHtml(p, 'para', `Cover letter, paragraph ${i + 1}`, true)).join('') : `<p class="hint">This draft has no cover letter.</p>`}</div></div>`;

  const send = mine
    ? `<div class="card rq-bar"><h2>Overall note</h2>
      <textarea id="rq-overall" rows="3" maxlength="2000" placeholder="What's working, and the one or two things to fix first.">${esc(drafts().overall)}</textarea>
      <div class="actions spread"><span class="hint">${nDrafts ? `${nDrafts} line comment${nDrafts === 1 ? '' : 's'} written` : 'No line comments yet'}</span><button class="primary" id="rq-return" ${state.rqBusy ? 'disabled' : ''}>Return feedback to student</button></div></div>`
    : rv.status === 'reviewed' || rv.status === 'completed'
      ? `<div class="card"><h2>Feedback you returned</h2><p>${esc(rv.feedback?.overall || 'No overall note.')}</p>
        <p class="hint">${rv.feedback.comments.length} comment${rv.feedback.comments.length === 1 ? '' : 's'} · ${rv.feedback.comments.filter((c) => c.decision === 'accepted').length} accepted · ${rv.feedback.comments.filter((c) => c.decision === 'rejected').length} rejected · ${rv.feedback.comments.filter((c) => c.decision === 'pending').length} undecided</p></div>`
      : '';

  box.innerHTML = head + doc + send;
  wireReview();
}

function wireReview() {
  const box = $('rq-detail');
  box.querySelectorAll('[data-rq-tab]').forEach((t) =>
    t.addEventListener('click', () => {
      box.querySelectorAll('[data-rq-tab]').forEach((x) => x.classList.toggle('current', x === t));
      $('rq-resume').hidden = t.dataset.rqTab !== 'resume';
      $('rq-cover').hidden = t.dataset.rqTab !== 'cover';
    }),
  );
  $('rq-start')?.addEventListener('click', async () => {
    const name = $('rq-name').value.trim();
    if (name) sessionStorage.setItem('cc-reviewer-name', name);
    try {
      state.rq = (
        await api('POST', `/api/office/reviews/${state.rqKey}/start`, { reviewerName: name })
      ).review;
      await refreshBadge();
      renderQueue();
      renderReview();
    } catch (err) {
      showMsg($('rq-msg'), err.message, 'error');
    }
  });
  box.querySelectorAll('[data-comment]').forEach((b) =>
    b.addEventListener('click', () => {
      const item = b.closest('.ln');
      drafts().comments[b.dataset.comment] = { text: '', suggestion: '' };
      saveDrafts();
      b.closest('.ln-actions').outerHTML = commentForm(
        b.dataset.comment,
        drafts().comments[b.dataset.comment],
        item.dataset.editable === '1',
        item.dataset.text,
      );
      wireForms(item);
      item.querySelector('textarea').focus();
    }),
  );
  box.querySelectorAll('.ln').forEach(wireForms);
  $('rq-overall')?.addEventListener('input', (e) => {
    drafts().overall = e.target.value;
    saveDrafts();
  });
  $('rq-return')?.addEventListener('click', returnFeedback);
}

function wireForms(item) {
  item.querySelectorAll('[data-form] textarea').forEach((ta) =>
    ta.addEventListener('input', () => {
      drafts().comments[item.dataset.id][ta.dataset.field] = ta.value;
      saveDrafts();
      const n = Object.values(drafts().comments).filter(
        (c) => (c.text || '').trim() || (c.suggestion || '').trim(),
      ).length;
      const hint = document.querySelector('.rq-bar .hint');
      if (hint)
        hint.textContent = n
          ? `${n} line comment${n === 1 ? '' : 's'} written`
          : 'No line comments yet';
    }),
  );
  item.querySelector('[data-discard]')?.addEventListener('click', () => {
    delete drafts().comments[item.dataset.id];
    saveDrafts();
    renderReview();
  });
}

function returnFeedback() {
  const d = drafts();
  const comments = Object.entries(d.comments)
    .map(([targetId, c]) => ({ targetId, text: c.text, suggestion: c.suggestion }))
    .filter((c) => (c.text || '').trim() || (c.suggestion || '').trim());
  if (!d.overall.trim() && !comments.length)
    return (
      showMsg($('rq-msg'), 'Add an overall note or at least one comment first.', 'warn'),
      window.scrollTo({ top: 0, behavior: 'smooth' })
    );
  dialog(
    `<h2>Return feedback?</h2><p>${comments.length} line comment${comments.length === 1 ? '' : 's'}${d.overall.trim() ? ' and an overall note' : ''} will go to the student. They choose what to accept. You can't edit it after sending.</p>
    <div class="actions spread"><button data-no>Keep editing</button><button class="primary" data-yes>Return to student</button></div>`,
    (b, close) => {
      b.querySelector('[data-no]').addEventListener('click', close);
      b.querySelector('[data-yes]').addEventListener('click', async () => {
        close();
        state.rqBusy = true;
        try {
          state.rq = (
            await api('POST', `/api/office/reviews/${state.rqKey}/return`, {
              overall: d.overall,
              comments,
            })
          ).review;
          delete state.rqDrafts[state.rqKey];
          sessionStorage.removeItem(draftKey());
          await refreshBadge();
          renderQueue();
        } catch (err) {
          showMsg($('rq-msg'), err.message, 'error');
          window.scrollTo({ top: 0, behavior: 'smooth' });
        } finally {
          state.rqBusy = false;
          renderReview();
        }
      });
    },
  );
}

// ---------- reports ----------

function renderReports() {
  const r = state.data.reports;
  $('reports').innerHTML = r.length
    ? r
        .map(
          (x) =>
            `<div class="insight"><div>${esc(x.detail)}</div><div class="from"><span>${x.from === 'advisor' ? 'Advisor' : 'Student'} · ${esc(x.area)} · ${new Date(x.at).toLocaleString()}</span>${x.about ? `<span>About: ${esc(x.about)}</span>` : ''}</div></div>`,
        )
        .join('')
    : `<p class="hint">Nothing has been reported. Students and advisors can use “Report a problem” next to any AI result or insight.</p>`;
}

function dialog(html, wire) {
  $('dialog').innerHTML = html;
  $('overlay').hidden = false;
  const close = () => ($('overlay').hidden = true);
  $('overlay').onclick = (e) => {
    if (e.target === $('overlay')) close();
  };
  wire($('dialog'), close);
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $('overlay').hidden = true;
});

if (state.code) load(false);
