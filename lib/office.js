// Area C: career office tools.
//   C1  an advisor sees, for every student who agreed to share, insights drawn
//       from how the student used the tool, so they can counsel them one by one.
//   C5  a jobs coordinator pastes a company careers link and the entry-level
//       jobs found there are listed for students.
// Advisors never see résumé or cover letter text (R4: only the student can open
// their documents). They see activity: postings analysed, gaps, flags.

import { generateJSON } from "./ai.js";
import { validateUrl, htmlToText, isPrivateHost } from "./fetchPosting.js";

// ---------- C1: roster ----------

// "name,email,program,grad_year" with or without a header row.
export function parseRoster(csv) {
  const rows = (csv || "").replace(/\r/g, "").split("\n").map((l) => l.trim()).filter(Boolean)
    .map((l) => (l.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).map((c) => c.replace(/,$/, "").trim().replace(/^"|"$/g, "").replace(/""/g, '"')));
  if (!rows.length) return { students: [], skipped: 0 };
  const header = rows[0].map((h) => h.toLowerCase());
  const hasHeader = header.some((h) => /^(name|email|e-mail|program|major)/.test(h));
  const col = (re, fallback) => { const i = header.findIndex((h) => re.test(h)); return hasHeader && i >= 0 ? i : fallback; };
  const iName = col(/name/, 0), iEmail = col(/e-?mail/, 1), iProgram = col(/program|major|degree/, 2), iYear = col(/grad|year|class/, 3);
  const students = [];
  let skipped = 0;
  for (const r of rows.slice(hasHeader ? 1 : 0)) {
    const email = (r[iEmail] || "").toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { skipped++; continue; }
    students.push({ name: r[iName] || email, email, program: r[iProgram] || "", gradYear: r[iYear] || "" });
  }
  return { students, skipped };
}

// ---------- C1: insights ----------

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Each insight carries the data it came from, so an advisor can judge it before
// a meeting ("wrong without knowing it" for the advisor view).
export function insightsFor(student) {
  const apps = Object.values(student.applications || {}).filter((a) => a.analysis?.isPosting);
  const out = [];
  if (!student.resume) out.push({ text: "Hasn't uploaded a résumé yet.", source: "Profile: no saved résumé", unsure: false });
  if (!apps.length) {
    out.push({ text: "Hasn't analysed a job posting yet. A good first step for the meeting.", source: "Activity: 0 postings analysed", unsure: false });
    return out;
  }
  const lowData = apps.length < 2;
  const basis = `Found/Missing lists from ${plural(apps.length, "analysed posting")}`;

  const missing = new Map();
  let haveCount = 0;
  for (const a of apps) {
    const ov = a.overrides || {};
    for (const k of a.analysis.required || []) {
      if (ov[k.id] === "dismissed") continue;
      if (ov[k.id] === "have") { haveCount++; continue; }
      if (k.status === "missing") missing.set(k.keyword, (missing.get(k.keyword) || 0) + 1);
    }
  }
  const top = [...missing.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  if (top.length) {
    out.push({ text: `Most common gaps in required keywords: ${top.map(([k, n]) => `${k} (${n} of ${apps.length})`).join(", ")}.`, source: basis, unsure: lowData });
  } else {
    out.push({ text: "Résumé covers the required keywords of every posting analysed so far.", source: basis, unsure: lowData });
  }
  if (haveCount) {
    out.push({ text: `Marked "I have this" ${plural(haveCount, "time")}: the résumé may undersell skills the student says they have.`, source: "Student's own marks on the Found/Missing lists", unsure: false });
  }

  const tailored = apps.filter((a) => a.draft);
  const approved = apps.filter((a) => a.approval);
  const withFlags = approved.filter((a) => (a.approval.flags || 0) > 0);
  const fast = approved.filter((a) => a.approval.secondsToApprove != null && a.approval.secondsToApprove < 30);
  out.push({ text: `Analysed ${plural(apps.length, "posting")}, tailored ${tailored.length}, approved ${approved.length}.`, source: "Activity counts", unsure: false });
  if (withFlags.length) {
    out.push({ text: `Approved ${plural(withFlags.length, "draft")} with unresolved "Verify accuracy" flags. Worth reviewing those claims together.`, source: "Flag counts recorded at approval", unsure: false });
  }
  if (fast.length) {
    out.push({ text: `Approved ${plural(fast.length, "draft")} less than 30 seconds after it was generated. May be approving without reading.`, source: "Time between generation and approval", unsure: false });
  }
  const roles = [...new Set(apps.map((a) => [a.analysis.roleTitle, a.analysis.company].filter(Boolean).join(" at ")).filter(Boolean))].slice(0, 6);
  if (roles.length) out.push({ text: `Applying to: ${roles.join("; ")}.`, source: "Role and company read from each posting", unsure: lowData });
  return out;
}

export function studentSummary(student, roster = []) {
  const email = (student.consent?.email || "").toLowerCase();
  const row = roster.find((r) => r.email === email) || {};
  const apps = Object.values(student.applications || {});
  const last = [student.updatedAt, ...apps.map((a) => a.updatedAt)].filter(Boolean).sort().at(-1) || student.createdAt;
  return {
    id: student.id,
    name: student.consent?.name || row.name || "Student",
    email,
    program: row.program || "",
    gradYear: row.gradYear || "",
    lastActive: last,
    applications: apps.filter((a) => a.analysis?.isPosting).length,
    insights: insightsFor(student),
  };
}

// ---------- C1: AI talking points ----------

const TALK_SYSTEM = `You help a university career advisor prepare for a one-to-one meeting with a student. You are given facts about how the student used a résumé tailoring tool. Write up to 5 talking points the advisor can raise.

Rules:
1. Use only the facts given. Never invent a fact about the student, their grades, their background or the job market.
2. Each point is one sentence, practical and specific, and names the fact it is based on in based_on (copy the fact's wording).
3. If the facts are too thin to say anything useful, return fewer points and set unsure to true with a one-sentence reason.`;

const TALK_SCHEMA = {
  type: "OBJECT",
  properties: {
    points: { type: "ARRAY", items: { type: "OBJECT", properties: { point: { type: "STRING" }, based_on: { type: "STRING" } }, required: ["point", "based_on"] } },
    unsure: { type: "BOOLEAN" },
    reason: { type: "STRING" },
  },
  required: ["points", "unsure"],
};

export async function talkingPoints(student, signal) {
  const insights = insightsFor(student); // activity facts only: no name, no document text
  const facts = insights.map((i) => `- ${i.text} (from: ${i.source})`).join("\n");
  const raw = await generateJSON({ kind: "talking", system: TALK_SYSTEM, user: `Facts about the student's activity:\n${facts}`, schema: TALK_SCHEMA, signal, payload: { insights } });
  const known = insights.map((i) => i.text);
  const lowData = insights.some((i) => i.unsure);
  return {
    points: (raw.points || []).slice(0, 5).map((p) => ({ point: p.point, basedOn: p.based_on, grounded: known.some((k) => k.includes((p.based_on || "").slice(0, 40)) || (p.based_on || "").includes(k.slice(0, 40))) })),
    unsure: Boolean(raw.unsure) || lowData,
    reason: raw.reason || (lowData ? "Based on a single posting, so treat these as a starting point." : null),
    generatedAt: new Date().toISOString(),
  };
}

// ---------- C5: import jobs from a company careers page ----------

const SENIOR = /\b(senior|sr\.?|staff|principal|director|head of|vp|vice president|chief|manager|lead|architect|iii|iv|executive|partner|counsel)\b/i;
const EARLY = /\b(intern(ship)?|new grad(uate)?|graduate|entry[- ]level|junior|jr\.?|associate|analyst|assistant|trainee|apprentice|early career|university|campus|rotational|fellow|coordinator|i)\b/i;
const NAV_TEXT = /^(careers?|jobs?|all jobs|view all( jobs)?|see all( jobs)?|open (roles|positions)|search( jobs)?|apply( now)?|learn more|read more|sign in|log in|privacy.*|terms.*|cookie.*|home|about.*|contact.*|benefits|our (team|culture|values)|students|internships|locations?|departments?|next|previous|back)$/i;
const JOB_HREF = /(\/jobs?\/|\/careers?\/.+|\/positions?\/|\/openings?\/|\/vacanc|\/requisition|\/role\/|\/posting|gh_jid=|\/job-|jobid=|\/opportunit)/i;

export const isEarlyCareer = (title) => !SENIOR.test(title || "");

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { Accept: "application/json" } });
  if (!res.ok) throw Object.assign(new Error("http"), { status: res.status });
  return res.json();
}

export function jobsFromHtml(html, baseUrl) {
  const jobs = [];
  // 1. Structured data, when the site provides it.
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(m[1]);
      const walk = (node) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) return node.forEach(walk);
        if (node["@type"] === "JobPosting" && node.title) {
          jobs.push({ title: String(node.title).trim(), url: node.url || baseUrl, location: node.jobLocation?.address?.addressLocality || "" });
        }
        Object.values(node).forEach(walk);
      };
      walk(data);
    } catch { /* not JSON */ }
  }
  // 2. Links that look like job postings.
  for (const m of html.matchAll(/<a\s[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const title = htmlToText(m[2]).replace(/\s+/g, " ").trim();
    const words = title.split(" ").length;
    if (!title || words < 2 || words > 14 || title.length > 110 || NAV_TEXT.test(title)) continue;
    let url;
    try { url = new URL(m[1], baseUrl).toString(); } catch { continue; }
    if (!/^https?:/.test(url) || !JOB_HREF.test(url)) continue;
    jobs.push({ title, url, location: "" });
  }
  const seen = new Set();
  return jobs.filter((j) => { const k = j.url + "|" + j.title.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 200);
}

export async function importJobs(input) {
  const v = validateUrl(input);
  if (!v.ok) return { ok: false, reason: v.reason, message: v.reason === "empty" ? "Paste a company careers link, or add a job by hand below." : v.message };
  const url = new URL(v.url);
  if (isPrivateHost(url.hostname)) return { ok: false, reason: "not_url", message: "That link points to a private address. Paste a public careers page." };
  const company = url.hostname.replace(/^www\./, "");
  const slug = url.pathname.split("/").filter(Boolean)[0];
  const tag = (jobs, source) => ({ ok: true, source, company, jobs: jobs.map((j) => ({ ...j, relevant: isEarlyCareer(j.title), early: EARLY.test(j.title) })) });

  try {
    // Greenhouse and Lever publish their job boards as public JSON.
    if (/(^|\.)greenhouse\.io$/.test(url.hostname) && slug) {
      const data = await getJson(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs`);
      return tag((data.jobs || []).map((j) => ({ title: j.title, url: j.absolute_url, location: j.location?.name || "" })), "greenhouse");
    }
    if (/(^|\.)lever\.co$/.test(url.hostname) && slug) {
      const data = await getJson(`https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`);
      return tag((data || []).map((j) => ({ title: j.text, url: j.hostedUrl, location: j.categories?.location || "" })), "lever");
    }
    const res = await fetch(v.url, { signal: AbortSignal.timeout(10_000), headers: { "User-Agent": "Mozilla/5.0 (career-cart student project)", Accept: "text/html" }, redirect: "follow" });
    if (res.status === 401 || res.status === 403 || res.status === 429) {
      return { ok: false, reason: "blocked", message: "That site blocked automated access. Add the jobs by hand below." };
    }
    if (!res.ok) return { ok: false, reason: "http_error", message: `The site returned an error (${res.status}). Check the link, or add the jobs by hand below.` };
    const jobs = jobsFromHtml(await res.text(), v.url);
    if (!jobs.length) {
      return { ok: false, reason: "no_jobs", message: "We loaded the page but found no job links on it (the site may build its list with JavaScript). Try the company's Greenhouse or Lever board link, or add the jobs by hand below." };
    }
    return tag(jobs, "page");
  } catch (err) {
    if (err?.status === 404) return { ok: false, reason: "not_found", message: "No job board was found at that link. Check it, or add the jobs by hand below." };
    const timedOut = err?.name === "TimeoutError";
    return { ok: false, reason: timedOut ? "timeout" : "network", message: timedOut ? "The site took more than 10 seconds to respond. Try again, or add the jobs by hand below." : "We couldn't reach that site. Check the link, or add the jobs by hand below." };
  }
}
