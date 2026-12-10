// Small server: holds the API key and the encrypted data, serves the pages,
// and exposes the API. The browser never sees GEMINI_API_KEY.
//
//   Student   /            résumé -> posting -> keywords -> tailored draft -> review -> export
//   Office    /office      advisor view (C1) and job import (C5)

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize as normPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { fetchPosting } from './lib/fetchPosting.js';
import { extractKeywords } from './lib/extract.js';
import { AIUnavailableError, aiStatus, isMock, MODEL } from './lib/ai.js';
import { matchAll } from './lib/match.js';
import { detectPII, assignPlaceholders, maskWith } from './lib/privacy.js';
import {
  fileToText,
  sectionize,
  buildLines,
  sectionsToText,
  wordCount,
  UploadError,
  MAX_WORDS,
} from './lib/resume.js';
import {
  createStudent,
  getStudent,
  updateStudent,
  updateStudentById,
  listStudents,
  getOffice,
  updateOffice,
  pushVersion,
  newId,
} from './lib/store.js';
import {
  createReview,
  transition,
  cleanFeedback,
  applySuggestion,
  studentView,
  reviewerView,
  queueItem,
  pendingCount,
  ReviewError,
  ACTIVE,
  LIMITS as REVIEW_LIMITS,
} from './lib/review.js';
import {
  generateResume,
  generateCover,
  manualResume,
  needsCheck,
  countUnresolved,
  MAX_REGENERATIONS,
} from './lib/tailor.js';
import {
  parseRoster,
  studentSummary,
  talkingPoints,
  importJobs,
  isEarlyCareer,
} from './lib/office.js';

const PORT = Number(process.env.PORT) || 3000;
const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC = join(ROOT, 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};
const OFFICE_CODE = process.env.OFFICE_CODE || 'demo-office';
const AI_DOWN =
  "Sorry, the AI isn't available right now. Nothing was lost: your résumé, posting and edits are saved. Try again in a minute.";

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function send(res, status, body) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJson(req, limit = 400_000) {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > limit)
      throw new HttpError(413, 'That is too large to send. Try a smaller file or less text.');
  }
  try {
    return JSON.parse(data || '{}');
  } catch {
    throw new HttpError(400, 'Bad request.');
  }
}

async function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  if (rel === 'office') rel = 'office.html';
  const base = rel.startsWith('samples/') ? ROOT : PUBLIC;
  const file = normPath(join(base, rel));
  if (!file.startsWith(base)) return send(res, 403, { error: 'forbidden' });
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(body);
  } catch {
    send(res, 404, { error: 'not found' });
  }
}

// ---------- who is asking ----------

const tokenOf = (req) => req.headers['x-cc-token'];

function requireStudent(req) {
  const student = getStudent(tokenOf(req));
  if (!student)
    throw new HttpError(401, "Your session wasn't found. Reload the page to start a new one.", {
      reason: 'no_session',
    });
  return student;
}

function requireOffice(req) {
  const given = Buffer.from(String(req.headers['x-office-code'] || ''));
  const want = Buffer.from(OFFICE_CODE);
  if (given.length !== want.length || !timingSafeEqual(given, want))
    throw new HttpError(403, "That office access code isn't right.", { reason: 'bad_code' });
}

// R4: an application can only be opened with the token of the student who owns it.
function ownApp(student, id) {
  const app = student.applications?.[id];
  if (!app)
    throw new HttpError(403, "You don't have access to that application.", { reason: 'denied' });
  return app;
}

const appSummary = (a) => ({
  id: a.id,
  roleTitle: a.analysis?.roleTitle || null,
  company: a.analysis?.company || null,
  url: a.url || null,
  updatedAt: a.updatedAt,
  hasDraft: Boolean(a.draft),
  approved: Boolean(a.approval),
  reviewStatus: a.review?.status || null,
});

// Review errors are plain messages for the person, like every other error here.
const asHttp = (err) =>
  err instanceof ReviewError
    ? new HttpError(err.status, err.message, { reason: err.reason })
    : err;
const locked409 = (app) => {
  if (ACTIVE.has(app.review?.status))
    throw new HttpError(
      409,
      'A reviewer is looking at this draft, so regenerating it or going back to an older draft is paused until they send feedback (or you cancel the request). You can still edit lines by hand. That keeps their comments lined up with what they read.',
      { reason: 'review_active' },
    );
};

const aiError = (err) => {
  console.error('[ai]', err.message);
  const unavailable = err instanceof AIUnavailableError || err?.name === 'TimeoutError';
  return new HttpError(503, AI_DOWN, { reason: unavailable ? 'unavailable' : 'error' });
};

function abortOnClose(req, res) {
  const ac = new AbortController();
  req.on('close', () => {
    if (!res.writableEnded) ac.abort();
  }); // user pressed Cancel
  return ac;
}

// ---------- routes ----------

const routes = [];
const route = (method, pattern, handler) =>
  routes.push({
    method,
    re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`),
    handler,
  });

route('POST', '/api/session', async () => {
  const { token, student } = createStudent();
  return { token, studentId: student.id };
});

route('GET', '/api/me', async (req) => {
  const s = requireStudent(req);
  const office = getOffice();
  return {
    studentId: s.id,
    resume: s.resume,
    consent: s.consent,
    applications: Object.values(s.applications)
      .map(appSummary)
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '')),
    jobs: office.jobs,
    ai: { mock: isMock(), model: MODEL },
    limits: { words: MAX_WORDS, regenerations: MAX_REGENERATIONS },
  };
});

route('GET', '/api/ai-status', async () => aiStatus());

// ----- T4: résumé upload -----

route('POST', '/api/resume/parse', async (req) => {
  requireStudent(req);
  const body = await readJson(req, 15_000_000); // 10 MB file as base64
  let text;
  try {
    text = body.data
      ? await fileToText(body.filename || '', Buffer.from(body.data, 'base64'))
      : String(body.text || '');
  } catch (err) {
    if (err instanceof UploadError) throw new HttpError(422, err.message, { reason: err.reason });
    throw err;
  }
  if (wordCount(text) < 20)
    throw new HttpError(
      422,
      "That's too short to be a résumé. Paste the whole thing, or upload the file.",
      { reason: 'too_short' },
    );
  const { sections, warnings } = sectionize(text);
  return {
    ok: true,
    sections,
    warnings,
    pii: detectPII(text),
    words: wordCount(text),
    limit: MAX_WORDS,
  };
});

// The student confirmed the sections and the list of details to hide. Mask,
// then store. The placeholder map goes back to the browser and is not stored.
route('PUT', '/api/resume', async (req) => {
  requireStudent(req);
  const body = await readJson(req);
  const sections = (body.sections || [])
    .map((s) => ({
      title: String(s.title || '').slice(0, 60),
      kind: s.kind,
      text: String(s.text || ''),
    }))
    .filter((s) => s.text.trim());
  const all = sections.map((s) => s.text).join('\n');
  const words = wordCount(all);
  if (!sections.length || words < 20)
    throw new HttpError(422, 'Add your résumé text before confirming.', { reason: 'too_short' });
  if (words > MAX_WORDS)
    throw new HttpError(
      422,
      `Your résumé is ${words} words. The limit is ${MAX_WORDS}, so the AI can read all of it. Trim older or less relevant entries.`,
      { reason: 'too_long' },
    );

  let hide = (body.hide || []).filter((h) => h && h.value);
  let map = assignPlaceholders(hide);
  // Anything that still looks like an email, phone, link or ID after masking is hidden too.
  const leftover = detectPII(maskWith(all, map)).filter(
    (p) => p.kind !== 'NAME' && !/^\[[A-Z_0-9]+\]$/.test(p.value),
  );
  if (leftover.length) map = assignPlaceholders([...hide, ...leftover]);
  const masked = sections.map((s) => ({ ...s, text: maskWith(s.text, map) }));
  const resume = {
    sections: buildLines(masked),
    words,
    source: String(body.source || 'pasted text').slice(0, 120),
    savedAt: new Date().toISOString(),
  };

  await updateStudent(tokenOf(req), (s) => {
    if (s.resume) pushVersion(s.resumeVersions, s.resume); // keep the previous version
    s.resume = resume;
  });
  return { ok: true, resume, map };
});

// ----- A1, A2, A3 -----

route('POST', '/api/fetch', async (req) => {
  const { url } = await readJson(req);
  return fetchPosting(url);
});

route('POST', '/api/analyze', async (req, res) => {
  const body = await readJson(req);
  const posting = String(body.posting || '');
  const words = wordCount(posting);
  if (words > MAX_WORDS) {
    return {
      ok: false,
      reason: 'too_long',
      message: `That posting text is ${words} words; the limit is ${MAX_WORDS}. Trim the menus, benefits and company boilerplate, and keep the duties and requirements.`,
    };
  }
  const student = getStudent(tokenOf(req));
  const resumeText = student?.resume
    ? sectionsToText(student.resume.sections)
    : String(body.resume || '');
  const ac = abortOnClose(req, res);
  let result;
  try {
    result = matchAll(await extractKeywords(posting, { signal: ac.signal }), resumeText);
  } catch (err) {
    if (ac.signal.aborted) return null;
    console.error('[analyze]', err.message);
    const unavailable = err instanceof AIUnavailableError || err?.name === 'TimeoutError';
    res.statusCode = 503;
    return {
      ok: false,
      reason: unavailable ? 'unavailable' : 'error',
      message:
        "Sorry, the keyword analysis isn't available right now. Nothing was lost: your résumé and posting are saved. Try again in a minute.",
    };
  }
  let applicationId = null;
  if (student) {
    applicationId = await updateStudent(tokenOf(req), (s) => {
      const existing = s.applications[body.applicationId];
      const samePosting = existing && existing.postingText === posting;
      const app = samePosting
        ? existing
        : {
            id: newId(),
            createdAt: new Date().toISOString(),
            overrides: {},
            draft: null,
            draftVersions: [],
            regenerations: 0,
          };
      Object.assign(app, {
        url: body.url || null,
        postingText: posting,
        analysis: result,
        updatedAt: new Date().toISOString(),
      });
      s.applications[app.id] = app;
      return app.id;
    });
  }
  const saved = student && getStudent(tokenOf(req))?.applications[applicationId];
  return {
    ok: true,
    applicationId,
    check: result.isPosting ? needsCheck(result, saved?.overrides || {}) : null,
    ...result,
  };
});

route('GET', '/api/applications/:id', async (req, res, p) => {
  const app = ownApp(requireStudent(req), p.id);
  return {
    ok: true,
    application: {
      ...app,
      draftVersions: undefined,
      reviewHistory: undefined,
      review: studentView(app.review),
    },
    versions: app.draftVersions.map((v) => ({ id: v.id, savedAt: v.savedAt, label: v.label })),
    check: needsCheck(app.analysis, app.overrides),
  };
});

route('PUT', '/api/applications/:id/overrides', async (req, res, p) => {
  ownApp(requireStudent(req), p.id);
  const { overrides } = await readJson(req);
  const clean = Object.fromEntries(
    Object.entries(overrides || {})
      .filter(([, v]) => v === 'have' || v === 'dismissed')
      .slice(0, 200),
  );
  return updateStudent(tokenOf(req), (s) => {
    const app = ownApp(s, p.id);
    app.overrides = clean;
    app.updatedAt = new Date().toISOString();
    return { ok: true, check: needsCheck(app.analysis, app.overrides) };
  });
});

// ----- T1: tailor -----

route('POST', '/api/applications/:id/tailor', async (req, res, p) => {
  const student = requireStudent(req);
  const app = ownApp(student, p.id);
  const body = await readJson(req);
  const part = ['resume', 'cover', 'both'].includes(body.part) ? body.part : 'both';
  if (!student.resume) throw new HttpError(409, 'Add your résumé first.', { reason: 'no_resume' });
  locked409(app);
  if (!app.analysis?.isPosting)
    throw new HttpError(409, 'Analyse a job posting first.', { reason: 'no_posting' });

  const isRegeneration =
    Boolean(app.draft) &&
    !body.manual &&
    (part !== 'cover' || app.draft.cover?.paragraphs?.length > 0);
  if (isRegeneration && app.regenerations >= MAX_REGENERATIONS) {
    throw new HttpError(
      429,
      `You've regenerated this draft ${MAX_REGENERATIONS} times, which is the limit per posting. You can still edit every line by hand, for free.`,
      { reason: 'regeneration_limit' },
    );
  }

  const ac = abortOnClose(req, res);
  const check = needsCheck(app.analysis, app.overrides);
  const pausedCover = (c) => ({ mode: 'paused', paragraphs: [], notices: [], paused: c });
  let resume = app.draft?.resume;
  let cover = app.draft?.cover;
  let coverFailed = false;

  try {
    if (body.manual) {
      resume = manualResume(student.resume);
      cover = {
        mode: 'manual',
        paragraphs: [],
        notices: [
          "The AI wasn't available, so this is your original résumé. You can edit any line by hand and write the letter yourself.",
        ],
        paused: null,
      };
    } else {
      const wantResume = part !== 'cover';
      const wantCover = part !== 'resume';
      const coverMode = body.coverMode === 'conservative' ? 'conservative' : 'normal';
      const coverJob = !wantCover
        ? null
        : check && !body.coverMode
          ? Promise.resolve(pausedCover(check)) // Unsure: wait for the student
          : generateCover({
              resume: student.resume,
              application: app,
              mode: coverMode,
              signal: ac.signal,
            });
      const [r, c] = await Promise.allSettled([
        wantResume
          ? generateResume({ resume: student.resume, application: app, signal: ac.signal })
          : Promise.resolve(resume),
        coverJob || Promise.resolve(cover),
      ]);
      if (ac.signal.aborted) return null;
      if (r.status === 'rejected') throw r.reason;
      resume = r.value;
      if (c.status === 'rejected') {
        if (part === 'cover') throw c.reason;
        console.error('[ai] cover letter failed:', c.reason?.message);
        coverFailed = true; // incomplete draft: résumé is ready, letter is not
        cover = {
          mode: 'failed',
          paragraphs: [],
          notices: [
            "The résumé is ready, but the cover letter couldn't be generated. Nothing was lost. Try the letter again, or write it by hand.",
          ],
          paused: null,
        };
      } else cover = c.value;
    }
  } catch (err) {
    if (ac.signal.aborted) return null;
    throw aiError(err);
  }

  const now = new Date().toISOString();
  const draft = {
    id: newId(),
    createdAt: now,
    generatedAt: now,
    resume,
    cover: cover || pausedCover(null),
  };
  return updateStudent(tokenOf(req), (s) => {
    const a = ownApp(s, p.id);
    if (a.draft)
      pushVersion(a.draftVersions, { ...a.draft, savedAt: now, label: 'Before regenerating' }); // "previous draft" (risk 12)
    if (isRegeneration) a.regenerations++;
    a.draft = draft;
    a.approval = null;
    a.updatedAt = now;
    return {
      ok: true,
      draft,
      coverFailed,
      regenerationsLeft: MAX_REGENERATIONS - a.regenerations,
      counts: countUnresolved(draft),
    };
  });
});

// ----- R1, R4: save, versions, approve -----

function cleanDraft(input, current) {
  // The student's edits and decisions are theirs. The original text and the
  // flags are kept from the server's copy, so they can't be lost by a bad save.
  const cur = new Map(
    (current.resume?.sections || []).flatMap((s) => s.lines.map((l) => [l.id, l])),
  );
  const statuses = new Set([
    'pending',
    'accepted',
    'rejected',
    'edited',
    'confirmed',
    'unchanged',
  ]);
  const sections = (current.resume?.sections || []).map((s) => {
    const inSec = (input.resume?.sections || []).find((x) => x.id === s.id);
    return {
      ...s,
      lines: s.lines.map((l) => {
        const inLine = inSec?.lines?.find((x) => x.id === l.id);
        if (!inLine) return l;
        return {
          ...cur.get(l.id),
          text: String(inLine.text ?? l.text).slice(0, 1000),
          status: statuses.has(inLine.status) ? inLine.status : l.status,
        };
      }),
    };
  });
  const paragraphs = (input.cover?.paragraphs || [])
    .slice(0, 12)
    .map((p, i) => {
      const old = (current.cover?.paragraphs || []).find((x) => x.id === p.id);
      return {
        id: old?.id || `u${i}-${newId(3)}`,
        text: String(p.text || '').slice(0, 3000),
        aiText: old?.aiText || null,
        sources: old?.sources || [],
        reason: old?.reason || '',
        flags: old?.flags || [],
        status: statuses.has(p.status) ? p.status : 'edited',
      };
    })
    .filter((p) => p.text.trim());
  return {
    ...current,
    resume: { ...current.resume, sections },
    cover: { ...current.cover, paragraphs },
  };
}

route('PUT', '/api/applications/:id/draft', async (req, res, p) => {
  ownApp(requireStudent(req), p.id);
  const body = await readJson(req);
  return updateStudent(tokenOf(req), (s) => {
    const app = ownApp(s, p.id);
    if (!app.draft) throw new HttpError(409, 'There is no draft to save yet.');
    const now = new Date().toISOString();
    if (body.keepVersion)
      pushVersion(app.draftVersions, {
        ...app.draft,
        savedAt: now,
        label: String(body.label || 'Saved').slice(0, 60),
      }); // R4: saving keeps the previous version
    app.draft = cleanDraft(body.draft || {}, app.draft);
    app.updatedAt = now;
    return {
      ok: true,
      counts: countUnresolved(app.draft),
      versions: app.draftVersions.map((v) => ({ id: v.id, savedAt: v.savedAt, label: v.label })),
    };
  });
});

route('POST', '/api/applications/:id/restore', async (req, res, p) => {
  ownApp(requireStudent(req), p.id);
  const { versionId } = await readJson(req);
  return updateStudent(tokenOf(req), (s) => {
    const app = ownApp(s, p.id);
    locked409(app);
    const i = app.draftVersions.findIndex((v) => v.id === versionId || versionId === 'previous');
    const idx = versionId === 'previous' ? app.draftVersions.length - 1 : i;
    if (idx < 0 || !app.draftVersions[idx]) throw new HttpError(404, "That version wasn't found.");
    const [version] = app.draftVersions.splice(idx, 1);
    const now = new Date().toISOString();
    if (app.draft)
      pushVersion(app.draftVersions, { ...app.draft, savedAt: now, label: 'Before restoring' });
    const { savedAt, label, ...draft } = version;
    app.draft = draft;
    app.approval = null;
    app.updatedAt = now;
    return {
      ok: true,
      draft,
      counts: countUnresolved(draft),
      versions: app.draftVersions.map((v) => ({ id: v.id, savedAt: v.savedAt, label: v.label })),
    };
  });
});

route('POST', '/api/applications/:id/approve', async (req, res, p) => {
  ownApp(requireStudent(req), p.id);
  return updateStudent(tokenOf(req), (s) => {
    const app = ownApp(s, p.id);
    if (!app.draft) throw new HttpError(409, 'There is no draft to approve yet.');
    const now = new Date();
    const counts = countUnresolved(app.draft);
    // Recorded so the office (and we) can watch for "approved without reading" (risk 2).
    app.approval = {
      at: now.toISOString(),
      ...counts,
      secondsToApprove: Math.round((now - new Date(app.draft.generatedAt)) / 1000),
    };
    pushVersion(app.draftVersions, {
      ...app.draft,
      savedAt: now.toISOString(),
      label: 'Approved',
    });
    app.updatedAt = now.toISOString();
    return { ok: true, approval: app.approval };
  });
});

// ----- Human review, student's side

const reviewOf = (app) => app.review || null;

route('POST', '/api/applications/:id/review', async (req, res, p) => {
  ownApp(requireStudent(req), p.id);
  const body = await readJson(req);
  return updateStudent(tokenOf(req), (s) => {
    const app = ownApp(s, p.id);
    if (!app.draft)
      throw new HttpError(
        409,
        'Generate a tailored draft first. The reviewer needs something to look at.',
        { reason: 'no_draft' },
      );
    if (!app.draft.resume?.sections?.length)
      throw new HttpError(409, 'There is no résumé in this draft to send.', {
        reason: 'no_draft',
      });
    const cur = reviewOf(app);
    if (cur && cur.status !== 'completed' && cur.status !== 'cancelled') {
      throw new HttpError(409, 'You already have a review request open for this application.', {
        reason: 'review_open',
      });
    }
    if (cur) {
      (app.reviewHistory ||= []).push({
        id: cur.id,
        status: cur.status,
        requestedAt: cur.requestedAt,
      });
      app.reviewHistory = app.reviewHistory.slice(-5);
    }
    app.review = createReview(app, { note: body.note, displayName: body.displayName });
    app.updatedAt = new Date().toISOString();
    return { ok: true, review: studentView(app.review) };
  });
});

route('GET', '/api/applications/:id/review', async (req, res, p) => {
  const app = ownApp(requireStudent(req), p.id);
  return { ok: true, review: studentView(reviewOf(app)) };
});

route('POST', '/api/applications/:id/review/cancel', async (req, res, p) => {
  ownApp(requireStudent(req), p.id);
  return updateStudent(tokenOf(req), (s) => {
    const app = ownApp(s, p.id);
    try {
      transition(reviewOf(app), 'cancelled');
    } catch (err) {
      throw asHttp(err);
    }
    return { ok: true, review: studentView(app.review) };
  });
});

// Accept or reject one piece of feedback. Accepting a suggestion writes it into
// the draft (checked like AI output). When the last item is decided, the review is complete.
route('POST', '/api/applications/:id/review/comments/:cid', async (req, res, p) => {
  ownApp(requireStudent(req), p.id);
  const { decision } = await readJson(req);
  if (decision !== 'accepted' && decision !== 'rejected')
    throw new HttpError(400, 'Choose accept or reject.');
  return updateStudent(tokenOf(req), (s) => {
    const app = ownApp(s, p.id);
    const review = reviewOf(app);
    if (review?.status !== 'reviewed')
      throw new HttpError(409, 'There is no feedback waiting for your decision.', {
        reason: 'not_reviewed',
      });
    const comment = review.feedback.comments.find((c) => c.id === p.cid);
    if (!comment) throw new HttpError(404, "That comment wasn't found.");
    if (comment.decision !== 'pending')
      throw new HttpError(409, "You've already decided on that one.", { reason: 'decided' });
    let applied = null;
    if (decision === 'accepted' && comment.suggestion) {
      const now = new Date().toISOString();
      const backup = { ...app.draft, savedAt: now, label: 'Before reviewer edit' };
      applied = applySuggestion(app, comment, s.resume);
      if (!applied.applied)
        throw new HttpError(
          409,
          `${applied.reason} You can reject this one, or copy the wording by hand.`,
          { reason: 'cannot_apply' },
        );
      pushVersion(app.draftVersions, backup);
    }
    comment.decision = decision;
    comment.decidedAt = new Date().toISOString();
    if (!pendingCount(review)) transition(review, 'completed');
    app.approval = applied?.applied ? null : app.approval; // the document changed: it needs approving again
    app.updatedAt = new Date().toISOString();
    return {
      ok: true,
      review: studentView(review),
      draft: applied?.applied ? app.draft : null,
      counts: countUnresolved(app.draft),
      flagged: applied?.flags?.length || 0,
    };
  });
});

// A review with no line-level comments (or everything already decided) can be closed out.
route('POST', '/api/applications/:id/review/finish', async (req, res, p) => {
  ownApp(requireStudent(req), p.id);
  return updateStudent(tokenOf(req), (s) => {
    const app = ownApp(s, p.id);
    const review = reviewOf(app);
    if (review?.status === 'reviewed' && pendingCount(review))
      throw new HttpError(409, 'Some feedback still needs your decision.', { reason: 'pending' });
    try {
      transition(review, 'completed');
    } catch (err) {
      throw asHttp(err);
    }
    return { ok: true, review: studentView(review) };
  });
});

// ----- consent (C1) and "report a problem" -----

route('PUT', '/api/consent', async (req) => {
  requireStudent(req);
  const body = await readJson(req);
  const shared = Boolean(body.shared);
  const name = String(body.name || '')
    .trim()
    .slice(0, 80);
  const email = String(body.email || '')
    .trim()
    .toLowerCase()
    .slice(0, 120);
  if (shared && (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))) {
    throw new HttpError(
      422,
      'To share with your career office, add your name and a valid school email so your advisor knows who you are.',
      { reason: 'missing_identity' },
    );
  }
  return updateStudent(tokenOf(req), (s) => {
    s.consent = shared
      ? { shared: true, name, email, at: new Date().toISOString() }
      : { shared: false };
    return { ok: true, consent: s.consent };
  });
});

route('POST', '/api/report', async (req) => {
  const s = requireStudent(req);
  const body = await readJson(req);
  const detail = String(body.detail || '')
    .trim()
    .slice(0, 600);
  if (!detail) throw new HttpError(422, 'Say what looks wrong, in a few words.');
  await updateOffice((o) => {
    o.reports.push({
      id: newId(4),
      at: new Date().toISOString(),
      from: 'student',
      studentId: s.id,
      area: String(body.area || '').slice(0, 40),
      about: String(body.about || '').slice(0, 200),
      detail,
    });
    if (o.reports.length > 500) o.reports.shift();
  });
  return { ok: true };
});

// ----- career office (C1, C5) -----

route('GET', '/api/office/overview', async (req) => {
  requireOffice(req);
  const office = getOffice();
  const shared = listStudents().filter((s) => s.consent?.shared);
  const students = shared
    .map((s) => ({
      ...studentSummary(s, office.roster),
      talkingPoints: office.talkingPoints[s.id] || null,
    }))
    .sort((a, b) => (b.lastActive || '').localeCompare(a.lastActive || ''));
  const sharedEmails = new Set(students.map((s) => s.email));
  return {
    ok: true,
    students,
    notSharing: office.roster.filter((r) => !sharedEmails.has(r.email)),
    jobs: office.jobs,
    reports: office.reports.slice(-50).reverse(),
    ai: { mock: isMock(), model: MODEL },
  };
});

route('POST', '/api/office/roster', async (req) => {
  requireOffice(req);
  const { csv } = await readJson(req, 2_000_000);
  const { students, skipped } = parseRoster(csv);
  if (!students.length)
    throw new HttpError(
      422,
      'No students were found in that file. It needs a column with email addresses (name, email, program, grad year).',
      { reason: 'empty_roster' },
    );
  await updateOffice((o) => {
    const byEmail = new Map(o.roster.map((r) => [r.email, r]));
    for (const st of students) byEmail.set(st.email, st); // a later upload updates earlier rows
    o.roster = [...byEmail.values()];
  });
  return { ok: true, added: students.length, skipped };
});

route('POST', '/api/office/jobs/import', async (req) => {
  requireOffice(req);
  const { url } = await readJson(req);
  return importJobs(url);
});

route('POST', '/api/office/jobs', async (req) => {
  requireOffice(req);
  const { jobs, company } = await readJson(req, 2_000_000);
  const clean = (jobs || [])
    .map((j) => ({
      id: newId(5),
      title: String(j.title || '')
        .trim()
        .slice(0, 140),
      url: /^https?:\/\//.test(j.url || '') ? String(j.url).slice(0, 500) : null,
      location: String(j.location || '').slice(0, 80),
      company: String(j.company || company || '').slice(0, 80),
      description: String(j.description || '').slice(0, 12_000) || null,
      early: isEarlyCareer(j.title),
      addedAt: new Date().toISOString(),
    }))
    .filter((j) => j.title && (j.url || j.description));
  if (!clean.length)
    throw new HttpError(
      422,
      'Pick at least one job. Each job needs a title and either a link or a description.',
      { reason: 'empty' },
    );
  return updateOffice((o) => {
    const have = new Set(o.jobs.map((j) => `${j.url}|${j.title.toLowerCase()}`));
    const fresh = clean.filter((j) => !have.has(`${j.url}|${j.title.toLowerCase()}`));
    o.jobs.push(...fresh);
    return {
      ok: true,
      added: fresh.length,
      duplicates: clean.length - fresh.length,
      jobs: o.jobs,
    };
  });
});

route('DELETE', '/api/office/jobs/:id', async (req, res, p) => {
  requireOffice(req);
  return updateOffice((o) => {
    o.jobs = o.jobs.filter((j) => j.id !== p.id);
    return { ok: true, jobs: o.jobs };
  });
});

route('POST', '/api/office/students/:id/talking-points', async (req, res, p) => {
  requireOffice(req);
  const student = listStudents().find((s) => s.id === p.id && s.consent?.shared);
  if (!student)
    throw new HttpError(404, "That student isn't sharing activity with the office.", {
      reason: 'not_shared',
    });
  if (!Object.values(student.applications).some((a) => a.analysis?.isPosting)) {
    throw new HttpError(
      409,
      "This student hasn't analysed a posting yet, so there is nothing to base talking points on.",
      { reason: 'no_activity' },
    );
  }
  const ac = abortOnClose(req, res);
  let tp;
  try {
    tp = await talkingPoints(student, ac.signal);
  } catch (err) {
    if (ac.signal.aborted) return null;
    console.error('[ai]', err.message);
    throw new HttpError(
      503,
      "The AI isn't available right now, so talking points can't be generated. The insights below don't use AI and are still correct. Try again, or go ahead with advising on your own.",
      { reason: 'unavailable' },
    );
  }
  await updateOffice((o) => {
    o.talkingPoints[student.id] = tp;
  });
  return { ok: true, talkingPoints: tp };
});

route('POST', '/api/office/reports', async (req) => {
  requireOffice(req);
  const body = await readJson(req);
  const detail = String(body.detail || '')
    .trim()
    .slice(0, 600);
  if (!detail) throw new HttpError(422, 'Say what looks wrong, in a few words.');
  await updateOffice((o) => {
    o.reports.push({
      id: newId(4),
      at: new Date().toISOString(),
      from: 'advisor',
      studentId: String(body.studentId || '').slice(0, 20),
      area: 'insight',
      about: String(body.about || '').slice(0, 300),
      detail,
    });
  });
  return { ok: true };
});

// ----- human review: the reviewer's side (career office) -----

// A review request is an explicit "please read my documents", so the reviewer may
// see that request's frozen snapshot even if the student hasn't turned on activity sharing.
function findReview(key) {
  const [studentId, appId] = String(key).split('.');
  const student = listStudents().find((s) => s.id === studentId);
  const review = student?.applications?.[appId]?.review;
  if (!review)
    throw new HttpError(
      404,
      "That review request wasn't found. The student may have cancelled it.",
      { reason: 'no_review' },
    );
  return { studentId, appId, review };
}
const updateReview = (key, fn) => {
  const { studentId, appId } = findReview(key);
  return updateStudentById(studentId, (s) => {
    const review = s.applications?.[appId]?.review;
    if (!review)
      throw new HttpError(404, "That review request wasn't found.", { reason: 'no_review' });
    try {
      return fn(review, s.applications[appId]);
    } catch (err) {
      throw asHttp(err);
    }
  });
};

route('GET', '/api/office/reviews', async (req) => {
  requireOffice(req);
  const items = [];
  for (const s of listStudents()) {
    for (const a of Object.values(s.applications || {})) {
      if (a.review) items.push(queueItem(`${s.id}.${a.id}`, a.review));
    }
  }
  const order = { submitted: 0, in_review: 1, reviewed: 2, completed: 3, cancelled: 4 };
  items.sort(
    (x, y) =>
      order[x.status] - order[y.status] ||
      (x.status === 'submitted'
        ? x.requestedAt.localeCompare(y.requestedAt)
        : y.requestedAt.localeCompare(x.requestedAt)),
  );
  return { ok: true, items, limits: REVIEW_LIMITS };
});

route('GET', '/api/office/reviews/:key', async (req, res, p) => {
  requireOffice(req);
  return { ok: true, review: reviewerView(findReview(p.key).review), limits: REVIEW_LIMITS };
});

route('POST', '/api/office/reviews/:key/start', async (req, res, p) => {
  requireOffice(req);
  const body = await readJson(req);
  const name =
    String(body.reviewerName || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60) || 'Career advisor';
  return updateReview(p.key, (review) => {
    transition(review, 'in_review', { startedAt: new Date().toISOString(), reviewerName: name });
    return { ok: true, review: reviewerView(review) };
  });
});

route('POST', '/api/office/reviews/:key/return', async (req, res, p) => {
  requireOffice(req);
  const body = await readJson(req, 600_000);
  return updateReview(p.key, (review) => {
    if (review.status !== 'in_review')
      throw new ReviewError(
        409,
        review.status === 'submitted'
          ? 'Start the review before returning feedback.'
          : 'Feedback has already been returned.',
        'bad_transition',
      );
    const feedback = cleanFeedback(body, review.snapshot);
    if (!feedback.overall && !feedback.comments.length)
      throw new HttpError(
        422,
        'Add an overall note or at least one comment before returning the review.',
        { reason: 'empty_feedback' },
      );
    transition(review, 'reviewed', { feedback, returnedAt: new Date().toISOString() });
    return { ok: true, review: reviewerView(review) };
  });
});

// ---------- server ----------

const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  try {
    for (const r of routes) {
      const m = r.method === req.method && r.re.exec(path);
      if (!m) continue;
      const body = await r.handler(req, res, m.groups || {});
      if (body !== null) send(res, res.statusCode === 503 ? 503 : 200, body);
      return;
    }
    if (req.method === 'GET' && !path.startsWith('/api/')) return serveStatic(req, res, path);
    send(res, path.startsWith('/api/') ? 404 : 405, { ok: false, message: 'Not found.' });
  } catch (err) {
    if (err instanceof HttpError)
      return send(res, err.status, { ok: false, message: err.message, ...err.extra });
    console.error('[server]', err);
    send(res, 500, {
      ok: false,
      message: 'Something went wrong on our side. Nothing was lost. Try again.',
    });
  }
});

server.listen(PORT, () => {
  console.log(
    `Career Cart running at http://localhost:${PORT}  (career office: http://localhost:${PORT}/office)`,
  );
  if (isMock()) console.warn('AI_MOCK=1: using canned AI output, not Gemini.');
  else if (!process.env.GEMINI_API_KEY || /^(paste|your-key)/.test(process.env.GEMINI_API_KEY)) {
    console.warn(
      "Warning: GEMINI_API_KEY is not set in .env, so AI steps will show the 'unavailable' state.",
    );
  }
  if (!process.env.OFFICE_CODE)
    console.warn(
      'Career office access code is the default "demo-office". Set OFFICE_CODE in .env to change it.',
    );
});
