// The no-fabrication check (T1, R1). Deterministic: no AI.
//
// Every line the AI writes is compared with the student's original résumé.
// Only real claims are flagged, not wording edits:
//   - a number that the original doesn't have
//   - a named thing (tool, employer, credential: any capitalised or
//     symbol-bearing term such as "Python", "AWS", "C++") that the original doesn't have
//   - a posting keyword that the résumé doesn't support
//
// Two levels:
//   "verify"  the claim is not in the original résumé at all  -> "Verify accuracy" badge
//   "check"   the AI isn't making it up, but can't be sure it's right here:
//             the term is elsewhere on the résumé but not in this line, or it
//             paraphrases a posting keyword                    -> "Check" (unsure)

import { normalize } from "./extract.js";
import { matchKeyword } from "./match.js";

const PLACEHOLDER = /\[[A-Z_]+(?:_\d+)?\]/g;
const NUMBER = /\$?\d[\d,]*(?:\.\d+)?(?:[KMB]\b|k\b)?/g; // 12,000  3.7  $150K  $2M
const TOKEN = /[A-Za-z][A-Za-z0-9+#.'’&/-]*[A-Za-z0-9+#]|[A-Za-z]/g;

// Capitalised words that are not claims.
const COMMON = new Set(("i i'm i've i'd i'll my me we our the a an and or but as at in on of for to with from by this that these those it its " +
  "january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec " +
  "monday tuesday wednesday thursday friday saturday sunday dear hiring manager team sincerely regards mr ms mrs dr").split(" "));

const stripPossessive = (t) => t.replace(/['’]s$/i, "");
const normTerm = (t) => normalize(stripPossessive(t)).replace(/^[.'-]+|[.'-]+$/g, "");

function numbersIn(text) {
  const out = new Set();
  for (const m of (text || "").replace(PLACEHOLDER, " ").matchAll(NUMBER)) {
    const n = m[0].replace(/[$,]/g, "").replace(/\.0+(?=[KMBk]?$)/, "").toUpperCase();
    if (n) out.add(n);
  }
  return out;
}

// Every word of a text, normalised, including the parts of "Node.js" or "CI/CD".
export function vocabOf(text) {
  const out = new Set();
  for (const m of (text || "").replace(PLACEHOLDER, " ").matchAll(TOKEN)) {
    const n = normTerm(m[0]);
    if (!n) continue;
    out.add(n);
    out.add(n.replace(/\./g, ""));
    if (n.endsWith("s")) out.add(n.slice(0, -1)); else out.add(`${n}s`);
    for (const part of n.split(/[/&.-]+/)) if (part) out.add(part);
  }
  return out;
}

// Named things: any token with a capital letter or a symbol that isn't just
// the first word of a sentence ("Built", "Led").
function namedTerms(text) {
  const clean = (text || "").replace(PLACEHOLDER, (m) => " ".repeat(m.length));
  const out = [];
  for (const m of clean.matchAll(TOKEN)) {
    const tok = stripPossessive(m[0]);
    if (!/[A-Z+#]/.test(tok) && !/\d/.test(tok)) continue;
    const before = clean.slice(0, m.index);
    if (/\d$/.test(before) && tok.length <= 2) continue; // the K in "$150K" belongs to the number
    const sentenceStart = /^\s*$/.test(before) || /[.!?:;]\s+$/.test(before) || /\n\s*$/.test(before);
    if (sentenceStart && /^[A-Z][a-z'’-]*$/.test(tok)) continue;
    out.push(tok);
  }
  return out;
}

function known(term, vocab) {
  const n = normTerm(term);
  if (!n || COMMON.has(n) || vocab.has(n) || vocab.has(n.replace(/\./g, ""))) return true;
  const parts = n.split(/[/&.-]+/).filter(Boolean);
  return parts.length > 1 && parts.every((p) => COMMON.has(p) || vocab.has(p) || !/[a-z]{2}/.test(p));
}

const HARD = new Set(["tool", "certification", "license", "degree", "experience", "eligibility"]);

/**
 * Compare one AI-written line (or cover letter paragraph) with the original.
 * @param text        what the AI wrote
 * @param sourceText  the original line(s) this text was written from
 * @param resumeText  the whole original résumé
 * @param keywords    A2 keywords with their A3 status against the original résumé
 * @param overrides   { keywordId: "have" | "dismissed" } from the student
 * @param allow       extra text whose words are fine to use (company name, role title)
 * @returns [{ level: "verify" | "check", term, why }]
 */
export function checkClaims({ text, sourceText, resumeText, keywords = [], overrides = {}, allow = "" }) {
  const flags = [];
  const seen = new Set();
  const add = (level, term, why) => {
    const k = normTerm(term);
    if (seen.has(k)) return;
    seen.add(k);
    flags.push({ level, term, why });
  };

  // 1. Posting keywords the résumé doesn't support.
  const covered = []; // normalised keyword text, so the same term isn't flagged twice below
  for (const kw of keywords) {
    if (overrides[kw.id] === "dismissed") continue;
    if (matchKeyword(kw, text).status !== "found") continue;
    if (matchKeyword(kw, sourceText).status === "found") continue;
    covered.push(normalize([kw.keyword, ...(kw.aliases || [])].join(" ")));
    const inResume = matchKeyword(kw, resumeText).status === "found";
    if (inResume) add("check", kw.keyword, `"${kw.keyword}" is on your résumé, but this line didn't mention it. Keep it only if it's true here.`);
    else if (overrides[kw.id] === "have") add("check", kw.keyword, `You marked "${kw.keyword}" as "I have this", but it isn't in your original résumé. Confirm the wording is accurate.`);
    else if (HARD.has(kw.type)) add("verify", kw.keyword, `"${kw.keyword}" is a posting requirement that isn't in your original résumé.`);
    else add("check", kw.keyword, `"${kw.keyword}" paraphrases a posting keyword. Keep it only if it describes what you did.`);
  }

  // 2. Numbers.
  const sourceNums = numbersIn(sourceText);
  const resumeNums = numbersIn(resumeText);
  const allowNums = numbersIn(allow);
  for (const n of numbersIn(text)) {
    if (sourceNums.has(n) || allowNums.has(n)) continue;
    if (resumeNums.has(n)) add("check", n, `"${n}" comes from a different line of your résumé.`);
    else add("verify", n, `The number "${n}" isn't in your original résumé.`);
  }

  // 3. Named things.
  const sourceVocab = vocabOf(`${sourceText} ${allow}`);
  const resumeVocab = vocabOf(`${resumeText} ${allow}`);
  for (const term of namedTerms(text)) {
    if (/^\d/.test(term) && !/[a-z]/i.test(term)) continue; // plain numbers are handled above
    if (known(term, sourceVocab)) continue;
    const n = normTerm(term);
    if (covered.some((c) => c.split(" ").includes(n) || c.includes(n))) continue;
    if (known(term, resumeVocab)) add("check", term, `"${term}" is on your résumé, but not in this line.`);
    else add("verify", term, `"${term}" isn't in your original résumé.`);
  }

  return flags.sort((a, b) => (a.level === b.level ? 0 : a.level === "verify" ? -1 : 1));
}
