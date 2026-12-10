// Tests for the human review feature: the status timeline, what the reviewer
// is shown, what they can send back, and what happens when a student accepts or
// rejects feedback. No real AI is called (the end-to-end test uses AI_MOCK=1).
// Run: npm test
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "career-cart-review-"));
process.env.DATA_DIR = join(tmp, "unit");
after(() => rmSync(tmp, { recursive: true, force: true }));

const { createReview, transition, cleanFeedback, applySuggestion, studentView, reviewerView, ReviewError } = await import("../lib/review.js");

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// A small draft: one fixed employer line, one reworded bullet, one cover paragraph.
function fixture() {
  const line = (id, text, extra = {}) => ({ id, original: text, text, bullet: false, editable: false, changed: false, status: "unchanged", flags: [], ...extra });
  const resume = { sections: [{ id: "s0", kind: "experience", title: "Experience", lines: [{ id: "s0l0", text: "Analyst Intern, Acme Corp", bullet: false }, { id: "s0l1", text: "Built Excel models for the finance team", bullet: true }] }] };
  const app = {
    postingText: "Analyst needed. Excel and SQL.",
    analysis: { roleTitle: "Financial Analyst", company: "Globex", required: [{ id: "k1", keyword: "Excel", status: "found" }, { id: "k2", keyword: "SQL", status: "missing" }], preferred: [] },
    overrides: {},
    draft: {
      resume: { sections: [{ id: "s0", kind: "experience", title: "Experience", lines: [
        line("s0l0", "Analyst Intern, Acme Corp"),
        line("s0l1", "Built financial models in Excel for the finance team", { original: "Built Excel models for the finance team", bullet: true, editable: true, changed: true, status: "pending", aiText: "Built financial models in Excel for the finance team", flags: [{ level: "check", why: "x" }] }),
      ] }] },
      cover: { mode: "normal", notices: [], paragraphs: [{ id: "c0", text: "I would love to join Globex as an analyst.", aiText: "I would love to join Globex as an analyst.", sources: [], flags: [], status: "pending" }] },
    },
  };
  return { app, resume };
}

test("a request freezes what the reviewer sees, with the job and keyword status", () => {
  const { app } = fixture();
  const r = createReview(app, { note: "Is the second bullet too long? Email me at jo@school.edu", displayName: "Jo" });
  assert.equal(r.status, "submitted");
  assert.equal(r.snapshot.job.company, "Globex");
  assert.deepEqual(r.snapshot.keywords.map((k) => `${k.keyword}:${k.status}`), ["Excel:found", "SQL:missing"]);
  assert.ok(!r.note.includes("jo@school.edu"), "contact details typed into the note are hidden");
  app.draft.resume.sections[0].lines[1].text = "changed later";
  assert.match(r.snapshot.resume.sections[0].lines[1].text, /financial models/, "later edits don't change the snapshot");
  const sl = r.snapshot.resume.sections[0].lines;
  assert.equal(sl[0].editable, false);
  assert.equal(sl[1].editable, true);
});

test("a reverted line is shown to the reviewer as the original", () => {
  const { app } = fixture();
  Object.assign(app.draft.resume.sections[0].lines[1], { status: "rejected" });
  const l = createReview(app, {}).snapshot.resume.sections[0].lines[1];
  assert.equal(l.text, "Built Excel models for the finance team");
  assert.equal(l.changed, false);
});

test("the timeline only moves forward, in order", () => {
  const { app } = fixture();
  const r = createReview(app, {});
  assert.throws(() => transition(r, "reviewed"), (e) => e instanceof ReviewError && e.status === 409, "can't skip 'in review'");
  assert.throws(() => transition(r, "completed"), ReviewError);
  transition(r, "in_review");
  assert.throws(() => transition(r, "cancelled"), /already started/, "too late to cancel once a reviewer starts");
  assert.throws(() => transition(r, "in_review"), ReviewError);
  transition(r, "reviewed");
  transition(r, "completed");
  assert.deepEqual(r.events.map((e) => e.status), ["submitted", "in_review", "reviewed", "completed"]);
  const c = createReview(app, {});
  transition(c, "cancelled");
  assert.equal(c.status, "cancelled");
});

test("feedback is cleaned: bad targets, fixed lines and empty comments are dropped", () => {
  const { app } = fixture();
  const { snapshot } = createReview(app, {});
  const fb = cleanFeedback({
    overall: "Nice work. Call me on 312-555-0188.",
    comments: [
      { targetId: "s0l1", text: "Quantify this.", suggestion: "Built financial models in Excel that cut month-end close time" },
      { targetId: "s0l0", text: "Fine.", suggestion: "Analyst Intern, Acme Corporation" }, // fixed line: comment kept, suggestion dropped
      { targetId: "nope", text: "points at nothing" },
      { targetId: "c0", text: "" },
      { targetId: "c0", text: "Name the team.", suggestion: "I would love to join the Globex analyst team." },
      { targetId: "c0", text: "second comment on the same paragraph" },
      { text: "General: tighten the summary." },
    ],
  }, snapshot);
  assert.ok(!fb.overall.includes("312-555-0188"));
  assert.deepEqual(fb.comments.map((c) => c.targetLabel), ["Experience, line 2", "Experience, line 1", "Cover letter, paragraph 1", "General"]);
  assert.equal(fb.comments[1].suggestion, null, "no wording changes to employer/date lines");
  assert.ok(fb.comments.every((c) => c.decision === "pending"));
  assert.equal(fb.comments[0].quote, "Built financial models in Excel for the finance team");
});

test("accepting a suggestion edits the draft and checks it like AI output", () => {
  const { app, resume } = fixture();
  const safe = { targetId: "s0l1", targetType: "line", suggestion: "Built Excel models that the finance team used each month" };
  assert.equal(applySuggestion(app, safe, resume).applied, true);
  let l = app.draft.resume.sections[0].lines[1];
  assert.equal(l.text, safe.suggestion);
  assert.equal(l.status, "accepted", "nothing new claimed: accepted");
  assert.equal(l.changed, true);

  const invented = { targetId: "s0l1", targetType: "line", suggestion: "Built Excel models that cut close time by 40%" };
  const res = applySuggestion(app, invented, resume);
  l = app.draft.resume.sections[0].lines[1];
  assert.ok(res.flags.some((f) => f.level === "verify" && f.term === "40"), "a number that isn't on the résumé is flagged");
  assert.equal(l.status, "pending", "a flagged line waits for the student to confirm it");

  const para = applySuggestion(app, { targetId: "c0", targetType: "paragraph", suggestion: "I am excited to join Globex." }, resume);
  assert.equal(para.applied, true);
  assert.equal(app.draft.cover.paragraphs[0].text, "I am excited to join Globex.");

  assert.equal(applySuggestion(app, { targetId: "gone", targetType: "line", suggestion: "x" }, resume).applied, false);
  assert.equal(applySuggestion(app, { targetId: "s0l0", targetType: "line", suggestion: "Analyst Intern, Other Co" }, resume).applied, false, "fixed lines can't be reworded");
});

test("the student's view has no snapshot; the reviewer's view has no student identity beyond the chosen name", () => {
  const { app } = fixture();
  const r = createReview(app, { displayName: "Jo" });
  assert.equal(studentView(r).snapshot, undefined);
  assert.equal(studentView(r).company, "Globex");
  const rv = reviewerView(r);
  assert.equal(rv.student, "Jo");
  assert.ok(!JSON.stringify(rv).match(/studentId|token|email/i));
});

// ---------- end to end, with canned AI ----------

test("end to end (AI_MOCK): request -> timeline -> reviewer starts and returns -> student accepts and rejects", async (t) => {
  const port = 3800 + Math.floor(Math.random() * 90);
  const server = spawn(process.execPath, ["server.js"], { cwd: ROOT, env: { ...process.env, PORT: String(port), AI_MOCK: "1", DATA_DIR: join(tmp, "e2e"), OFFICE_CODE: "test-code" }, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => server.kill());
  await new Promise((resolve, reject) => { server.stdout.on("data", (d) => /running at/.test(d) && resolve()); server.on("exit", reject); setTimeout(reject, 8000); });
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(`http://localhost:${port}${path}`, { method, headers: { "Content-Type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, ...(await res.json()) };
  };
  const SAMPLE = readFileSync(join(ROOT, "samples/resume-sample.txt"), "utf8");
  const posting = readFileSync(join(ROOT, "samples/posting-finance-analyst.txt"), "utf8");
  const office = { "x-office-code": "test-code" };

  const { token } = await call("POST", "/api/session");
  const me = { "x-cc-token": token };
  const parsed = await call("POST", "/api/resume/parse", { text: SAMPLE }, me);
  await call("PUT", "/api/resume", { sections: parsed.sections, hide: parsed.pii }, me);
  const an = await call("POST", "/api/analyze", { posting }, me);
  const app = `/api/applications/${an.applicationId}`;

  // Nothing to send until there is a draft.
  assert.equal((await call("POST", `${app}/review`, {}, me)).reason, "no_draft");
  const t1 = await call("POST", `${app}/tailor`, { part: "both" }, me);
  assert.equal(t1.status, 200);

  // 1. Submit the request: the tailored materials are attached.
  const sub = await call("POST", `${app}/review`, { note: "Please check the bullets", displayName: "Alex" }, me);
  assert.equal(sub.status, 200);
  assert.equal(sub.review.status, "submitted");
  assert.equal((await call("POST", `${app}/review`, {}, me)).reason, "review_open", "one open request at a time");

  // The draft can't be regenerated under the reviewer's feet.
  assert.equal((await call("POST", `${app}/tailor`, { part: "resume" }, me)).reason, "review_active");
  assert.equal((await call("POST", `${app}/restore`, { versionId: "previous" }, me)).reason, "review_active");

  // Access control: wrong office code, other student's token.
  assert.equal((await call("GET", "/api/office/reviews", null, { "x-office-code": "wrong" })).status, 403);
  const other = await call("POST", "/api/session");
  assert.equal((await call("POST", `${app}/review/cancel`, {}, { "x-cc-token": other.token })).status, 403);

  // 2. The reviewer's queue shows it, with the materials but no contact details.
  const queue = await call("GET", "/api/office/reviews", null, office);
  assert.equal(queue.items.length, 1);
  const item = queue.items[0];
  assert.equal(item.status, "submitted");
  const full = await call("GET", `/api/office/reviews/${item.key}`, null, office);
  const text = JSON.stringify(full.review);
  assert.ok(text.includes("[NAME]") && !text.includes("alex.rivera@example.edu"), "the reviewer sees placeholders, not contact details");
  assert.equal(full.review.student, "Alex");

  // Returning before starting is refused.
  assert.equal((await call("POST", `/api/office/reviews/${item.key}/return`, { overall: "hi" }, office)).status, 409);

  // 3. The reviewer starts: the student's timeline moves.
  const started = await call("POST", `/api/office/reviews/${item.key}/start`, { reviewerName: "Dana (Career Office)" }, office);
  assert.equal(started.review.status, "in_review");
  const mid = await call("GET", `${app}/review`, null, me);
  assert.equal(mid.review.status, "in_review");
  assert.equal(mid.review.reviewerName, "Dana (Career Office)");
  assert.equal((await call("POST", `${app}/review/cancel`, {}, me)).status, 409, "can't cancel once started");
  assert.equal((await call("POST", `/api/office/reviews/${item.key}/return`, {}, office)).status, 422, "feedback can't be empty");

  // The reviewer comments on a reworded bullet (suggesting a number that isn't on the résumé), a cover paragraph, and in general.
  const lines = full.review.snapshot.resume.sections.flatMap((s) => s.lines);
  const bullet = lines.find((l) => l.editable && l.changed) || lines.find((l) => l.editable);
  const para = full.review.snapshot.cover.paragraphs[0];
  const returned = await call("POST", `/api/office/reviews/${item.key}/return`, {
    overall: "Solid. Two things to fix.",
    comments: [
      { targetId: bullet.id, text: "Add a result.", suggestion: `${bullet.text} and cut turnaround by 73%` },
      { targetId: para.id, text: "Strong opening, but cut the last sentence.", suggestion: "I am excited to apply for this role." },
      { text: "Move Skills below Experience." },
    ],
  }, office);
  assert.equal(returned.review.status, "reviewed");

  // 4. The student sees the feedback and decides on each piece.
  const got = (await call("GET", app, null, me));
  assert.equal(got.application.review.status, "reviewed");
  assert.equal(got.application.review.snapshot, undefined, "the student's copy omits the frozen snapshot");
  const [c1, c2, c3] = got.application.review.feedback.comments;
  assert.equal(got.application.review.pending, 3);

  const acc = await call("POST", `${app}/review/comments/${c1.id}`, { decision: "accepted" }, me);
  assert.equal(acc.status, 200);
  assert.equal(acc.flagged, 1, "the reviewer's invented number is flagged for the student, same as AI output");
  const edited = acc.draft.resume.sections.flatMap((s) => s.lines).find((l) => l.id === bullet.id);
  assert.match(edited.text, /73%/);
  assert.equal(edited.status, "pending");
  assert.ok(edited.flags.some((f) => f.level === "verify"));
  assert.equal(acc.review.status, "reviewed");

  assert.equal((await call("POST", `${app}/review/comments/${c1.id}`, { decision: "rejected" }, me)).reason, "decided", "a decision is final");
  assert.equal((await call("POST", `${app}/review/finish`, {}, me)).reason, "pending");

  const rej = await call("POST", `${app}/review/comments/${c2.id}`, { decision: "rejected" }, me);
  assert.equal(rej.draft, null, "rejecting changes nothing in the draft");
  const last = await call("POST", `${app}/review/comments/${c3.id}`, { decision: "accepted" }, me);
  assert.equal(last.review.status, "completed", "the last decision completes the review");
  assert.deepEqual(last.review.events.map((e) => e.status), ["submitted", "in_review", "reviewed", "completed"]);

  // The version before the reviewer's edit is kept.
  const versions = (await call("GET", app, null, me)).versions;
  assert.ok(versions.some((v) => v.label === "Before reviewer edit"));

  // A new request is allowed once the last one is done, and the lock is gone.
  assert.equal((await call("POST", `${app}/tailor`, { part: "resume" }, me)).status, 200);
  const again = await call("POST", `${app}/review`, {}, me);
  assert.equal(again.review.status, "submitted");
  assert.equal((await call("POST", `${app}/review/cancel`, {}, me)).review.status, "cancelled", "a request can be cancelled before a reviewer starts");
});
