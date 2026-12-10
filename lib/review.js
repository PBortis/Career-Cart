// Human review (R2, R3): a student asks an advisor to look over their tailored
// résumé and cover letter, watches the request move through a status timeline,
// and then accepts or rejects each piece of feedback.
//
//   submitted  ->  in_review  ->  reviewed  ->  completed
//        \-> cancelled (student, only before a reviewer starts)

import { newId } from './store.js';
import { scrub } from './privacy.js';
import { checkClaims } from './verify.js';
import { sectionsToText } from './resume.js';

export const REVIEW_STATUSES = ['submitted', 'in_review', 'reviewed', 'completed'];
export const ACTIVE = new Set(['submitted', 'in_review']); // a reviewer may be working: the draft is locked
export const LIMITS = {
  note: 600,
  name: 40,
  overall: 2000,
  comment: 1500,
  line: 1000,
  para: 3000,
  comments: 40,
  postingChars: 6000,
};

const clip = (s, n) =>
  scrub(
    String(s ?? '')
      .replace(/\r/g, '')
      .trim(),
  ).slice(0, n);
const oneLine = (s, n) => clip(s, n).replace(/\s+/g, ' ');

const finalText = (item) =>
  item.status === 'rejected' && item.original != null ? item.original : item.text;

// ---------- CREATING A REVIEWER REQUEST

export function buildSnapshot(app) {
  const d = app.draft;
  const a = app.analysis || {};
  const overrides = app.overrides || {};
  const keywords = [
    ...(a.required || []).map((k) => ({ ...k, group: 'required' })),
    ...(a.preferred || []).map((k) => ({ ...k, group: 'preferred' })),
  ]
    .filter((k) => overrides[k.id] !== 'dismissed')
    .map((k) => ({
      keyword: k.keyword,
      group: k.group,
      status: overrides[k.id] === 'have' ? 'have' : k.status,
    }));
  return {
    takenAt: new Date().toISOString(),
    job: { roleTitle: a.roleTitle || null, company: a.company || null },
    keywords,
    postingText: String(app.postingText || '').slice(0, LIMITS.postingChars),
    resume: {
      sections: (d.resume?.sections || []).map((s) => ({
        id: s.id,
        title: s.title,
        kind: s.kind,
        lines: s.lines.map((l) => ({
          id: l.id,
          bullet: Boolean(l.bullet),
          editable: Boolean(l.editable),
          original: l.original ?? l.text,
          text: finalText(l),
          changed: Boolean(l.changed) && l.status !== 'rejected',
          flags: (l.flags || []).map((f) => ({ level: f.level, why: f.why })),
        })),
      })),
    },
    cover: {
      paragraphs: (d.cover?.paragraphs || []).map((p) => ({
        id: p.id,
        text: p.text,
        flags: (p.flags || []).map((f) => ({ level: f.level, why: f.why })),
      })),
    },
  };
}

export function createReview(app, { note, displayName }) {
  const now = new Date().toISOString();
  return {
    id: newId(5),
    status: 'submitted',
    note: clip(note, LIMITS.note),
    displayName: oneLine(displayName, LIMITS.name) || null,
    requestedAt: now,
    events: [{ status: 'submitted', at: now }],
    reviewerName: null,
    snapshot: buildSnapshot(app),
    feedback: null,
  };
}

// ---------- TIMELINE STATUS UPDATE

const NEXT = {
  submitted: ['in_review', 'cancelled'],
  in_review: ['reviewed'],
  reviewed: ['completed'],
};

export class ReviewError extends Error {
  constructor(status, message, reason) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

export function transition(review, to, extra = {}) {
  if (!review) throw new ReviewError(404, 'There is no review request here.', 'no_review');
  if (!(NEXT[review.status] || []).includes(to)) {
    const why =
      {
        cancelled: "A reviewer has already started on this request, so it can't be cancelled now.",
        in_review:
          review.status === 'in_review'
            ? 'This review has already been started.'
            : "This request isn't waiting for a reviewer.",
        reviewed:
          review.status === 'reviewed'
            ? 'Feedback has already been returned.'
            : 'Start the review before returning feedback.',
        completed: 'There is no returned feedback to close out.',
      }[to] || "That isn't possible in this state.";
    throw new ReviewError(409, why, 'bad_transition');
  }
  const at = new Date().toISOString();
  review.status = to;
  review.events.push({ status: to, at });
  Object.assign(review, extra);
  return review;
}

// ---------- REVIEWER FEEDBACK

function labelOf(snapshot, id) {
  for (const s of snapshot.resume.sections) {
    const i = s.lines.findIndex((l) => l.id === id);
    if (i >= 0)
      return {
        type: 'line',
        label: `${s.title}, line ${i + 1}`,
        quote: s.lines[i].text,
        editable: s.lines[i].editable && s.kind !== 'header',
      };
  }
  const j = snapshot.cover.paragraphs.findIndex((p) => p.id === id);
  if (j >= 0)
    return {
      type: 'paragraph',
      label: `Cover letter, paragraph ${j + 1}`,
      quote: snapshot.cover.paragraphs[j].text,
      editable: true,
    };
  return null;
}

// Reviewer input is untrusted: keep only comments that point at something in
// the snapshot, trim lengths, hide anything that looks like contact details.
export function cleanFeedback(input, snapshot) {
  const overall = clip(input?.overall, LIMITS.overall);
  const seen = new Set();
  const comments = [];
  for (const c of (input?.comments || []).slice(0, LIMITS.comments)) {
    const text = clip(c?.text, LIMITS.comment);
    const target = c?.targetId ? labelOf(snapshot, String(c.targetId)) : null;
    if (c?.targetId && !target) continue; // points at nothing in what the reviewer was shown
    if (!text && !c?.suggestion) continue;
    if (target && seen.has(c.targetId)) continue; // allows only one comment per line
    if (target) seen.add(c.targetId);
    const max = target?.type === 'paragraph' ? LIMITS.para : LIMITS.line;
    let suggestion = target?.editable
      ? clip(c.suggestion, max)
          .replace(/^\s*[•*-]\s+/, '')
          .replace(/\s+/g, ' ')
          .trim()
      : '';
    if (suggestion && suggestion === target.quote.trim()) suggestion = ''; // identical to what is there
    if (!text && !suggestion) continue;
    comments.push({
      id: newId(3),
      targetId: target ? String(c.targetId) : null,
      targetType: target?.type || 'general',
      targetLabel: target?.label || 'General',
      quote: target ? target.quote.slice(0, 400) : null,
      text,
      suggestion: suggestion || null,
      decision: 'pending', // pending | accepted | rejected
    });
  }
  return { overall, comments };
}

export const pendingCount = (review) =>
  (review?.feedback?.comments || []).filter((c) => c.decision === 'pending').length;

// ---------- STUDENT ACCEPTS SUGGESTION

// Writes the reviewer's wording into the student's draft. It is checked like AI
// output: a number, tool or employer that isn't in the original résumé is
// flagged and the line is left for the student to confirm.
export function applySuggestion(app, comment, resume) {
  const draft = app.draft;
  if (!draft) return { applied: false, reason: 'There is no draft to change.' };
  const resumeText = sectionsToText(resume?.sections || []);
  const a = app.analysis || {};
  const overrides = app.overrides || {};
  const keywords = [...(a.required || []), ...(a.preferred || [])];
  const allow = `${a.company || ''} ${a.roleTitle || ''}`;
  const reason = 'Suggested by your human reviewer.';

  if (comment.targetType === 'paragraph') {
    const p = (draft.cover?.paragraphs || []).find((x) => x.id === comment.targetId);
    if (!p)
      return {
        applied: false,
        reason: 'That paragraph has been removed or rewritten since the review started.',
      };
    const flags = checkClaims({
      text: comment.suggestion,
      sourceText: resumeText,
      resumeText,
      keywords,
      overrides,
      allow,
    });
    Object.assign(p, {
      text: comment.suggestion,
      aiText: comment.suggestion,
      reason,
      flags,
      status: flags.length ? 'pending' : 'accepted',
    });
    return { applied: true, flags };
  }

  for (const s of draft.resume?.sections || []) {
    const l = s.lines.find((x) => x.id === comment.targetId);
    if (!l) continue;
    if (!l.editable || s.kind === 'header')
      return {
        applied: false,
        reason:
          "That line is fixed (contact, education, employer, title or dates), so wording can't be changed by suggestion.",
      };
    const flags = checkClaims({
      text: comment.suggestion,
      sourceText: l.original,
      resumeText,
      keywords,
      overrides,
    });
    Object.assign(l, {
      text: comment.suggestion,
      aiText: comment.suggestion,
      changed: true,
      reason,
      flags,
      status: flags.length ? 'pending' : 'accepted',
    });
    return { applied: true, flags };
  }
  return { applied: false, reason: 'That line is no longer in your draft.' };
}

// ---------- WHAT EACH SIDE SEES

// Student: everything except the frozen copy
export function studentView(review) {
  if (!review) return null;
  const { snapshot, ...rest } = review;
  return {
    ...rest,
    pending: pendingCount(review),
    jobTitle: snapshot?.job?.roleTitle || null,
    company: snapshot?.job?.company || null,
  };
}

// Reviewer: the frozen copy and the request, but nothing that identifies the student beyond the name they chose to give.
export function reviewerView(review) {
  const { snapshot, ...rest } = review;
  return { ...rest, snapshot, student: review.displayName || 'Student' };
}

export function queueItem(key, review) {
  const flags = [
    ...review.snapshot.resume.sections.flatMap((s) => s.lines),
    ...review.snapshot.cover.paragraphs,
  ].filter((x) => x.flags?.some((f) => f.level === 'verify')).length;
  return {
    key,
    id: review.id,
    status: review.status,
    student: review.displayName || 'Student',
    role: review.snapshot.job.roleTitle,
    company: review.snapshot.job.company,
    requestedAt: review.requestedAt,
    events: review.events,
    reviewerName: review.reviewerName,
    verifyFlags: flags,
    comments: review.feedback?.comments?.length ?? null,
    hasNote: Boolean(review.note),
  };
}
