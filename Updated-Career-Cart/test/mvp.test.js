// Tests for the parts added for the full MVP: privacy (T3), résumé upload (T4),
// the no-fabrication check (T1/R1), storage (R4), career office tools (C1, C5)
// and export. No real AI is called: the end-to-end test uses AI_MOCK=1.
// Run: npm test
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "career-cart-test-"));
process.env.DATA_DIR = join(tmp, "unit");
after(() => rmSync(tmp, { recursive: true, force: true }));

const { detectPII, assignPlaceholders, maskWith, unmask, scrub, findLeaks } = await import("../lib/privacy.js");
const { sectionize, buildLines, isEditable, fileToText, sectionsToText, UploadError } = await import("../lib/resume.js");
const { checkClaims } = await import("../lib/verify.js");
const { assembleResume, assembleCover, needsCheck, countUnresolved } = await import("../lib/tailor.js");
const { createStudent, getStudent, updateStudent, pushVersion } = await import("../lib/store.js");
const { parseRoster, jobsFromHtml, isEarlyCareer, insightsFor } = await import("../lib/office.js");
const { listZip, readZipEntry } = await import("../lib/zip.js");
const { buildDocx, buildPdf, diffWords } = await import("../public/lib/files.js");

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SAMPLE = readFileSync(join(ROOT, "samples/resume-sample.txt"), "utf8");

function sampleResume() {
  const { sections } = sectionize(SAMPLE);
  const map = assignPlaceholders(detectPII(SAMPLE));
  return { resume: { sections: buildLines(sections.map((s) => ({ ...s, text: maskWith(s.text, map) }))) }, map };
}
const kw = (keyword, type, status, group = "required", id = keyword) => ({ id, keyword, type, status, group, aliases: [] });

// ---------- T3: privacy ----------

test("T3: name, email, phone, link, address and student ID are found and replaced", () => {
  const text = "Jordan Lee\n12 Oak Street, Apt 4, Evanston, IL 60201 | jordan.lee@school.edu | 312-555-0188\nlinkedin.com/in/jordanlee | Student ID: 20481234\n\nEDUCATION\nState University";
  const pii = detectPII(text);
  const kinds = pii.map((p) => p.kind);
  for (const k of ["NAME", "EMAIL", "PHONE", "LINK", "ADDRESS", "STUDENT_ID"]) assert.ok(kinds.includes(k), `${k} detected`);
  const map = assignPlaceholders(pii);
  const masked = maskWith(text, map);
  assert.deepEqual(findLeaks(masked), [], "no email or phone left in the text that goes to the AI");
  assert.ok(!masked.includes("Jordan Lee") && !masked.includes("20481234") && !masked.includes("Oak Street"));
  assert.ok(masked.includes("[NAME]") && masked.includes("State University"));
  assert.equal(unmask(masked, map), text, "the browser can put every detail back");
});

test("T3: a second email gets its own placeholder, and scrub catches anything missed", () => {
  const map = assignPlaceholders([{ kind: "EMAIL", value: "a@x.edu" }, { kind: "EMAIL", value: "b@y.com" }]);
  assert.deepEqual(Object.keys(map), ["[EMAIL]", "[EMAIL_2]"]);
  assert.equal(scrub("write to me at late@add.org or 773-555-0101"), "write to me at [EMAIL] or [PHONE]");
});

test("T3: GPA, dates and dollar amounts are not mistaken for personal details", () => {
  const pii = detectPII("Alex Rivera\n\nEDUCATION\nGPA: 3.85/4.0, June 2024 - Aug 2025, managed a $150,000 budget for 2024-2025");
  assert.deepEqual(pii.map((p) => p.kind), ["NAME"]);
});

// ---------- T4: résumé upload ----------

test("T4: text is split into Contact, Education, Experience, Projects, Skills", () => {
  const { sections, warnings } = sectionize(SAMPLE);
  assert.deepEqual(sections.map((s) => s.kind), ["header", "education", "experience", "projects", "skills"]);
  assert.equal(warnings.length, 0);
});

test("T4: text with no headings lands in one block with a warning", () => {
  const { sections, warnings } = sectionize("I worked at a cafe for two years.\nI also built a website for my club.");
  assert.equal(sections.length, 1);
  assert.match(warnings[0], /couldn't find section headings/);
});

test("T4: a bullet wrapped across lines (as PDFs do) is joined back together", () => {
  const [exp] = buildLines([{ title: "Experience", text: "Analyst, Acme (2025)\n• Built three-statement models for two\nsoftware targets\n• Ran comps" }]);
  assert.deepEqual(exp.lines.map((l) => l.text), ["Analyst, Acme (2025)", "Built three-statement models for two software targets", "Ran comps"]);
  assert.deepEqual(exp.lines.map((l) => l.bullet), [false, true, true]);
});

test("T4: only bullets (not employer lines, education or contact) may be reworded", () => {
  const { resume } = sampleResume();
  const exp = resume.sections.find((s) => s.kind === "experience");
  const edu = resume.sections.find((s) => s.kind === "education");
  assert.equal(isEditable(exp, exp.lines[0]), false, "employer/title/date line is fixed");
  assert.equal(isEditable(exp, exp.lines[1]), true);
  assert.ok(edu.lines.every((l) => !isEditable(edu, l)));
});

const BLOCKS = [{ type: "name", text: "Alex Rivera" }, { type: "heading", text: "Education" }, { type: "line", text: "University of Chicago, B.A. in Economics, expected June 2027" },
  { type: "heading", text: "Experience" }, { type: "line", text: "Summer Analyst, Lakeview Growth Partners" }, { type: "bullet", text: "Built three-statement financial models and LBO analyses for two targets" },
  { type: "heading", text: "Skills" }, { type: "line", text: "Excel, Python, SQL — “advanced” café" }];

test("T4 + export: a DOCX we write can be uploaded and read back", async () => {
  const bytes = Buffer.from(buildDocx(BLOCKS));
  const entries = listZip(bytes);
  assert.ok(entries.some((e) => e.name === "word/document.xml"));
  assert.match(readZipEntry(bytes, entries.find((e) => e.name === "[Content_Types].xml")).toString(), /wordprocessingml/);
  const text = await fileToText("resume.docx", bytes);
  assert.match(text, /Built three-statement financial models/);
  assert.deepEqual(sectionize(text).sections.map((s) => s.kind), ["header", "education", "experience", "skills"]);
});

test("T4 + export: a PDF we write can be uploaded and read back", async () => {
  const bytes = Buffer.from(buildPdf(BLOCKS));
  assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
  const text = await fileToText("resume.pdf", bytes);
  assert.match(text, /Summer Analyst, Lakeview Growth Partners/);
  assert.match(text, /café/, "accented letters survive");
});

test("T4: wrong file types and oversized files get a plain message", async () => {
  await assert.rejects(fileToText("photo.png", Buffer.from("\x89PNG....")), (e) => e instanceof UploadError && e.reason === "bad_type");
  await assert.rejects(fileToText("old.doc", Buffer.from("\xd0\xcf\x11\xe0....")), (e) => e.reason === "old_doc");
  await assert.rejects(fileToText("big.pdf", Buffer.alloc(10 * 1024 * 1024 + 1)), (e) => e.reason === "too_large");
});

// ---------- T1 / R1: the no-fabrication check ----------

const RESUME_TEXT = "Experience\nAnalyst, Acme\n• Cleaned survey data in Excel for 3 clients\n• Made charts of club spending in Tableau\nSkills\nExcel, Tableau, Python";

test("T1: a pure rewording raises no flag", () => {
  const flags = checkClaims({ text: "Prepared and cleaned survey data in Excel for 3 clients", sourceText: "Cleaned survey data in Excel for 3 clients", resumeText: RESUME_TEXT });
  assert.deepEqual(flags, []);
});

test("T1: an invented number is flagged 'verify'", () => {
  const flags = checkClaims({ text: "Cleaned survey data in Excel for 3 clients, cutting errors by 40%", sourceText: "Cleaned survey data in Excel for 3 clients", resumeText: RESUME_TEXT });
  assert.equal(flags.length, 1);
  assert.equal(flags[0].level, "verify");
  assert.equal(flags[0].term, "40");
  const k = checkClaims({ text: "Pitched two stocks; one was added to the $150K portfolio", sourceText: "Pitched two technology stocks using DCF valuation; one was added to the $150K portfolio", resumeText: RESUME_TEXT });
  assert.deepEqual(k, [], "$150K carried over from the source is not a new number");
});

test("T1: an invented tool is flagged 'verify', with or without a matching keyword", () => {
  const source = "Cleaned survey data in Excel for 3 clients";
  const a = checkClaims({ text: "Cleaned survey data in Excel and Snowflake for 3 clients", sourceText: source, resumeText: RESUME_TEXT });
  assert.deepEqual(a.map((f) => [f.level, f.term]), [["verify", "Snowflake"]]);
  const b = checkClaims({ text: "Cleaned survey data in Excel and SQL for 3 clients", sourceText: source, resumeText: RESUME_TEXT, keywords: [kw("SQL", "tool", "missing")] });
  assert.deepEqual(b.map((f) => [f.level, f.term]), [["verify", "SQL"]], "flagged once, not twice");
});

test("T1: a tool moved from the skills list into a bullet is flagged 'check'", () => {
  const flags = checkClaims({ text: "Cleaned survey data in Excel and Python for 3 clients", sourceText: "Cleaned survey data in Excel for 3 clients", resumeText: RESUME_TEXT, keywords: [kw("Python", "tool", "found")] });
  assert.deepEqual(flags.map((f) => [f.level, f.term]), [["check", "Python"]]);
});

test("T1: a paraphrased skill keyword is 'check'; an 'I have this' keyword is 'check'; a dismissed one is ignored", () => {
  const source = "Made charts of club spending in Tableau";
  const text = "Built Tableau data visualization dashboards of club spending";
  const k = kw("Data visualization", "skill", "missing");
  assert.deepEqual(checkClaims({ text, sourceText: source, resumeText: RESUME_TEXT, keywords: [k] }).map((f) => f.level), ["check"]);
  const have = checkClaims({ text: "Excel, Tableau, Python, SQL", sourceText: "Excel, Tableau, Python", resumeText: RESUME_TEXT, keywords: [kw("SQL", "tool", "missing")], overrides: { SQL: "have" } });
  assert.deepEqual(have.map((f) => [f.level, f.term]), [["check", "SQL"]]);
  assert.match(have[0].why, /I have this/);
});

test("T1: placeholders and the company name are not treated as invented claims", () => {
  const flags = checkClaims({ text: "I am applying for the Data Analyst role at Acme Health. Contact [EMAIL_2].", sourceText: RESUME_TEXT, resumeText: RESUME_TEXT, allow: "Acme Health Data Analyst" });
  assert.deepEqual(flags, []);
});

test("T1: AI output is not trusted: fixed lines stay fixed and bullets can't move to another job", () => {
  const { resume } = sampleResume();
  const exp = resume.sections.find((s) => s.kind === "experience");
  const [head1, b1, b2, b3, head2, b4] = exp.lines;
  const raw = {
    section_order: [], unmet: [],
    edits: [{ id: head1.id, text: "Vice President, Goldman Sachs (2020-2026)", reason: "", keywords: [] }, { id: b1.id, text: `${b1.text} worth $900M`, reason: "x", keywords: [] }],
    bullet_order: [b4.id, b3.id, b2.id, b1.id], // tries to pull a bullet from job 2 into job 1
  };
  const out = assembleResume(resume, raw, { required: [], preferred: [] });
  const lines = out.sections.find((s) => s.kind === "experience").lines;
  assert.equal(lines[0].text, head1.text, "employer line was not changed");
  assert.equal(lines[0].changed, false);
  assert.deepEqual(lines.slice(0, 5).map((l) => l.id), [head1.id, b3.id, b2.id, b1.id, head2.id], "bullets reordered only under their own job");
  const edited = lines.find((l) => l.id === b1.id);
  assert.equal(edited.status, "pending");
  assert.ok(edited.flags.some((f) => f.level === "verify" && f.term === "900M" && /isn't in your original/.test(f.why)));
  assert.equal(out.sections[0].kind, "header", "contact stays first");
});

test("T1: every original line is still present after tailoring", () => {
  const { resume } = sampleResume();
  const out = assembleResume(resume, { edits: [], bullet_order: [], section_order: ["s4", "s3"], unmet: [] }, null);
  const ids = (r) => r.sections.flatMap((s) => s.lines.map((l) => l.id)).sort();
  assert.deepEqual(ids(out), ids(resume));
  assert.deepEqual(out.sections.map((s) => s.kind).slice(0, 3), ["header", "skills", "projects"]);
});

test("T1 unsure: a big gap or a vague posting pauses the cover letter", () => {
  const req = (n, status) => Array.from({ length: n }, (_, i) => kw(`K${status}${i}`, "tool", status));
  const gap = needsCheck({ required: [...req(3, "missing"), ...req(1, "found")], preferred: [] });
  assert.equal(gap.kind, "gap");
  assert.equal(gap.missing.length, 3);
  assert.equal(needsCheck({ required: [...req(1, "missing"), ...req(3, "found")], preferred: [] }), null);
  assert.equal(needsCheck({ required: req(2, "found"), preferred: [] }).kind, "vague");
  const marked = Object.fromEntries(req(3, "missing").map((k) => [k.id, "have"]));
  assert.equal(needsCheck({ required: [...req(3, "missing"), ...req(1, "found")], preferred: [] }, marked), null, "'I have this' clears it");
});

test("T1: a cover letter that names the wrong or no company gets a notice, and invented claims are flagged", () => {
  const { resume } = sampleResume();
  const analysis = { company: "Acme Health", roleTitle: "Data Analyst", required: [kw("Snowflake", "tool", "missing")], preferred: [] };
  const cover = assembleCover(resume, { paragraphs: [{ text: "I am excited to apply to Globex. I am proficient in Snowflake.", sources: ["s2l1", "nope"], reason: "" }], unsure: false }, analysis);
  assert.match(cover.notices[0], /doesn't name the company \(Acme Health\)/);
  assert.deepEqual(cover.paragraphs[0].sources, ["s2l1"], "unknown source ids are dropped");
  const terms = cover.paragraphs[0].flags.filter((f) => f.level === "verify").map((f) => f.term);
  assert.ok(terms.includes("Snowflake") && terms.includes("Globex"));
});

test("R1: the unresolved counter counts flags, checks and unreviewed edits separately", () => {
  const line = (status, flags, changed = true) => ({ status, flags, changed });
  const draft = { resume: { sections: [{ lines: [line("pending", [{ level: "verify" }]), line("pending", [{ level: "check" }]), line("pending", []), line("confirmed", [{ level: "verify" }]), line("rejected", [{ level: "verify" }]), line("unchanged", [], false)] }] }, cover: { paragraphs: [{ status: "pending", flags: [] }] } };
  assert.deepEqual(countUnresolved(draft), { flags: 1, checks: 1, unreviewed: 2 });
});

// ---------- R4: storage ----------

test("R4: records are encrypted on disk, tied to one token, and saving keeps versions", async () => {
  const { token, student } = createStudent();
  await updateStudent(token, (s) => { s.resume = { note: "SECRET-RESUME-TEXT" }; });
  const dir = join(process.env.DATA_DIR, "students");
  const raw = readdirSync(dir).map((f) => readFileSync(join(dir, f)).toString("latin1")).join("");
  assert.ok(!raw.includes("SECRET-RESUME-TEXT"), "not readable on disk");
  assert.equal(getStudent(token).resume.note, "SECRET-RESUME-TEXT");
  assert.equal(getStudent(token).id, student.id);
  assert.equal(getStudent("someone-elses-token"), null, "another token opens nothing");
  const versions = [];
  for (let i = 0; i < 25; i++) pushVersion(versions, { i });
  assert.equal(versions.length, 20);
  assert.equal(versions.at(-1).i, 24);
});

// ---------- C1, C5: career office ----------

test("C1: a student list CSV is read with or without a header row", () => {
  const a = parseRoster('name,email,program,grad_year\n"Lee, Sam",sam@u.edu,BS CS,2027\nno email here,,,\n');
  assert.deepEqual(a.students, [{ name: "Lee, Sam", email: "sam@u.edu", program: "BS CS", gradYear: "2027" }]);
  assert.equal(a.skipped, 1);
  assert.equal(parseRoster("Ana Ruiz,ANA@u.edu,BA Econ,2026").students[0].email, "ana@u.edu");
});

test("C1: insights say where they come from and mark thin data as unsure", () => {
  const app = (missing) => ({ analysis: { isPosting: true, roleTitle: "Analyst", company: "Acme", required: [kw("SQL", "tool", missing ? "missing" : "found"), kw("Excel", "tool", "found")], preferred: [] }, overrides: {}, draft: {}, approval: { flags: 2, secondsToApprove: 12 } });
  const one = insightsFor({ resume: {}, applications: { a: app(true) } });
  assert.match(one[0].text, /SQL \(1 of 1\)/);
  assert.ok(one[0].unsure && one.every((i) => i.source));
  const two = insightsFor({ resume: {}, applications: { a: app(true), b: app(true) } });
  assert.equal(two[0].unsure, false);
  assert.ok(two.some((i) => /unresolved "Verify accuracy" flags/.test(i.text)));
  assert.ok(two.some((i) => /less than 30 seconds/.test(i.text)));
  assert.match(insightsFor({ applications: {} })[1].text, /Hasn't analysed a job posting/);
});

test("C5: job links are pulled from a careers page; navigation links and senior roles are separated out", () => {
  const html = `<nav><a href="/careers">Careers</a><a href="/about">About us</a></nav>
    <a href="/jobs/1">Software Engineer, New Grad</a><a href="/jobs/2"><span>Senior Staff Engineer</span></a><a href="/jobs/1">Software Engineer, New Grad</a>
    <a href="/privacy">Privacy policy</a><script type="application/ld+json">{"@type":"JobPosting","title":"Data Analyst Intern","url":"https://x.com/jobs/9"}</script>`;
  const jobs = jobsFromHtml(html, "https://x.com/careers");
  assert.deepEqual(jobs.map((j) => j.title).sort(), ["Data Analyst Intern", "Senior Staff Engineer", "Software Engineer, New Grad"]);
  assert.equal(jobs.find((j) => j.title.startsWith("Software")).url, "https://x.com/jobs/1");
  assert.equal(isEarlyCareer("Senior Staff Engineer"), false);
  assert.equal(isEarlyCareer("Financial Analyst Intern"), true);
});

// ---------- export helpers ----------

test("export: the word diff marks only what changed", () => {
  const d = diffWords("Made charts in Tableau", "Built Tableau data visualizations");
  assert.deepEqual(d.filter((w) => !w.added).map((w) => w.text), ["Tableau"]);
});

// ---------- end to end, with canned AI ----------

test("end to end (AI_MOCK): résumé -> keywords -> tailored draft -> review -> approve, with access control and limits", async (t) => {
  const port = 3900 + Math.floor(Math.random() * 90);
  const server = spawn(process.execPath, ["server.js"], { cwd: ROOT, env: { ...process.env, PORT: String(port), AI_MOCK: "1", DATA_DIR: join(tmp, "e2e"), OFFICE_CODE: "test-code" }, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => server.kill());
  await new Promise((resolve, reject) => { server.stdout.on("data", (d) => /running at/.test(d) && resolve()); server.on("exit", reject); setTimeout(reject, 8000); });
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(`http://localhost:${port}${path}`, { method, headers: { "Content-Type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, ...(await res.json()) };
  };
  const posting = readFileSync(join(ROOT, "samples/posting-finance-analyst.txt"), "utf8");

  const { token } = await call("POST", "/api/session");
  const me = { "x-cc-token": token };
  const parsed = await call("POST", "/api/resume/parse", { text: SAMPLE }, me);
  assert.equal(parsed.status, 200);
  const saved = await call("PUT", "/api/resume", { sections: parsed.sections, hide: parsed.pii }, me);
  assert.equal(saved.map["[EMAIL]"], "alex.rivera@example.edu");
  assert.deepEqual(findLeaks(sectionsToText(saved.resume.sections)), [], "stored résumé has no email or phone");

  const long = await call("POST", "/api/analyze", { posting: "word ".repeat(1501) }, me);
  assert.equal(long.reason, "too_long");
  const an = await call("POST", "/api/analyze", { posting }, me);
  assert.ok(an.ok && an.applicationId && an.required.length > 0);
  const app = `/api/applications/${an.applicationId}`;

  const t1 = await call("POST", `${app}/tailor`, { part: "both" }, me);
  assert.equal(t1.status, 200);
  assert.ok(t1.counts.flags >= 1, "the mock's invented number is flagged");
  assert.ok(JSON.stringify(t1.draft).includes("[NAME]") && !JSON.stringify(t1.draft).includes("alex.rivera@example.edu"), "draft holds placeholders, not details");

  // R4: another student's token can't open it.
  const other = await call("POST", "/api/session");
  assert.equal((await call("GET", app, null, { "x-cc-token": other.token })).status, 403);
  assert.equal((await call("POST", `${app}/tailor`, {}, { "x-cc-token": other.token })).status, 403);
  assert.equal((await call("GET", app, null, {})).status, 401);

  // R1: revert the flagged line, save a version, approve.
  const draft = t1.draft;
  const flagged = draft.resume.sections.flatMap((s) => s.lines).find((l) => l.flags.some((f) => f.level === "verify"));
  flagged.status = "rejected";
  flagged.original = "TAMPERED"; // the server keeps its own copy of the original
  const put = await call("PUT", `${app}/draft`, { draft, keepVersion: true, label: "mine" }, me);
  assert.equal(put.counts.flags, t1.counts.flags - 1);
  assert.equal(put.versions.at(-1).label, "mine");
  const got = await call("GET", app, null, me);
  assert.notEqual(got.application.draft.resume.sections.flatMap((s) => s.lines).find((l) => l.id === flagged.id).original, "TAMPERED");
  const approved = await call("POST", `${app}/approve`, null, me);
  assert.equal(approved.approval.flags, put.counts.flags);

  // Regeneration limit: 3 per posting, then a plain message.
  for (let i = 0; i < 3; i++) assert.equal((await call("POST", `${app}/tailor`, { part: "resume" }, me)).status, 200);
  const limit = await call("POST", `${app}/tailor`, { part: "resume" }, me);
  assert.equal(limit.status, 429);
  assert.equal(limit.reason, "regeneration_limit");
  assert.equal((await call("POST", `${app}/restore`, { versionId: "previous" }, me)).status, 200, "the previous draft can be brought back");

  // C1: nothing is visible to the office until the student agrees to share.
  const office = { "x-office-code": "test-code" };
  assert.equal((await call("GET", "/api/office/overview", null, { "x-office-code": "wrong" })).status, 403);
  assert.equal((await call("GET", "/api/office/overview", null, office)).students.length, 0);
  assert.equal((await call("PUT", "/api/consent", { shared: true }, me)).status, 422);
  await call("PUT", "/api/consent", { shared: true, name: "Alex Rivera", email: "alex.rivera@example.edu" }, me);
  const overview = await call("GET", "/api/office/overview", null, office);
  assert.equal(overview.students.length, 1);
  assert.ok(overview.students[0].insights.length >= 2);
  assert.ok(!JSON.stringify(overview).includes("three-statement"), "the office never receives résumé text");
  const tp = await call("POST", `/api/office/students/${overview.students[0].id}/talking-points`, {}, office);
  assert.ok(tp.talkingPoints.points.length > 0 && tp.talkingPoints.unsure, "one posting only: marked unsure");

  // C5: a job listed by the office shows up for students.
  await call("POST", "/api/office/jobs", { jobs: [{ title: "Analyst Intern", company: "Acme", url: "https://acme.example/jobs/1" }] }, office);
  assert.equal((await call("GET", "/api/me", null, me)).jobs[0].title, "Analyst Intern");
});
