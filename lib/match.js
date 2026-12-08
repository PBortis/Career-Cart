// A3: mark each keyword Found or Missing against the resume.
// Matching is deterministic (no AI): variant forms from the model's aliases count
// as found, and a multi-word keyword is found if all its significant words appear
// on the same resume line.

import { normalize } from "./extract.js";

const STOP = new Set(["a", "an", "and", "or", "of", "in", "on", "for", "to", "the", "with", "degree", "experience", "knowledge", "skills", "years", "year", "proficiency"]);

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsPhrase(haystack, phrase) {
  if (!phrase) return false;
  const re = new RegExp(`(^|[^a-z0-9])${escapeRe(phrase)}($|[^a-z0-9+#])`);
  return re.test(haystack);
}

function variants(term) {
  const n = normalize(term);
  const out = new Set([n]);
  out.add(n.replace(/\./g, "")); // Node.js -> nodejs
  out.add(n.replace(/\./g, " ").replace(/\s+/g, " ").trim());
  if (n.endsWith("s") && n.length > 3) out.add(n.slice(0, -1)); // plural -> singular
  else out.add(`${n}s`);
  return [...out].filter(Boolean);
}

// Numeric GPA minimums: compare the number instead of matching text.
function gpaCheck(kw, resumeText) {
  const text = `${kw.keyword} ${kw.evidence || ""}`;
  if (!/gpa/i.test(text)) return null;
  const min = parseFloat((text.match(/(\d\.\d{1,2})/) || [])[1]);
  const have = parseFloat((resumeText.match(/GPA[^0-9]{0,10}(\d\.\d{1,2})/i) || [])[1]);
  if (!min) return null;
  if (!have) return { status: "check", matchedOn: null, note: "No GPA found on your resume. Add it if it meets the minimum." };
  return have >= min
    ? { status: "found", matchedOn: `GPA ${have}`, note: `Your GPA ${have} meets the ${min} minimum.` }
    : { status: "missing", matchedOn: `GPA ${have}`, note: `Your GPA ${have} is below the ${min} minimum.` };
}

export function matchKeyword(kw, resumeText) {
  const gpa = gpaCheck(kw, resumeText);
  if (gpa) return gpa;
  const resume = normalize(resumeText);
  const lines = resumeText.split(/\n+/).map(normalize).filter(Boolean);
  const terms = [kw.keyword, ...(kw.aliases || [])];

  for (const t of terms) {
    for (const v of variants(t)) {
      if (containsPhrase(resume, v)) return { status: "found", matchedOn: t };
    }
  }
  // Multi-word fallback: all significant tokens on one line.
  const tokens = normalize(kw.keyword).split(" ").filter((w) => w.length > 1 && !STOP.has(w));
  if (tokens.length >= 2) {
    const line = lines.find((l) => tokens.every((w) => containsPhrase(l, w)));
    if (line) return { status: "found", matchedOn: kw.keyword, partial: true };
  }
  // Text matching can't verify eligibility or years of experience; don't call them Missing.
  if (kw.type === "eligibility" || (kw.type === "experience" && /\d/.test(kw.keyword))) {
    return { status: "check", matchedOn: null, note: "We can't verify this from resume text. Confirm it yourself." };
  }
  return { status: "missing", matchedOn: null };
}

export function matchAll(result, resumeText) {
  const tag = (list) => list.map((kw) => ({ ...kw, ...(resumeText?.trim() ? matchKeyword(kw, resumeText) : { status: "missing", matchedOn: null }) }));
  return { ...result, required: tag(result.required), preferred: tag(result.preferred) };
}
