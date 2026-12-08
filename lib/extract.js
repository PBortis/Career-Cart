// A2: AI extracts and ranks keywords from a posting (Gemini).
// The model is asked to quote its evidence; the server then checks every quote
// against the posting text. Keywords whose evidence can't be found are not
// silently dropped: they're kept and tagged "unsure" so the student can check.

import { createHash } from "node:crypto";

const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash"; // flash-lite was ~3x faster but failed the rubric eval (see README)
const API = "https://generativelanguage.googleapis.com/v1beta/models";
const AI_TIMEOUT_MS = 45_000;
const MIN_WORDS = 30;

const cache = new Map(); // key: hash of normalized posting text -> result

const SYSTEM = `You extract screening keywords from job postings for students tailoring a resume.

Return only what the posting itself asks for. Rules:
1. Grounded: every keyword must be traceable to the posting text: verbatim, a standard expansion (JS -> JavaScript), or a direct paraphrase. Never invent a requirement, license, certification, degree, or years of experience.
2. Classify as the posting signals. "Required": stated as must/required/minimum/you have/qualifications without softening. "Preferred": plus/bonus/preferred/nice to have/ideally. If the posting draws no distinction between required and preferred, put everything in required and set preferred_none_listed to true. Never move a stated mandatory credential to preferred.
3. Capture what screens people out: every explicit required degree, license, certification, years of experience, minimum GPA, work authorization or other eligibility condition, and named tool must appear.
3b. "And" lists are separate keywords: "Excel and PowerPoint" -> "Microsoft Excel", "Microsoft PowerPoint". Only "or" lists are merged:
    keep alternatives together. When the posting accepts any of several options ("Finance, Economics or Accounting", "investment banking, private equity or corporate development internship", "Go, Java or Python"), output ONE keyword that names all of them (e.g. "Bachelor's in Finance, Economics or Accounting") and list each option as an alias (["Finance", "Economics", "Accounting"]). Never narrow a list of accepted options to one.
3c. (Only for postings that DO separate required from preferred; otherwise rule 2's "no distinction" case wins and everything, duties included, goes in required.) Tools, methods and skills named only in the job duties ("what you'll do", "what you'll work on", "responsibilities") are screening terms too, but the duties section is NOT a requirements section: put them in preferred. Example: duties say "build APIs in Go and TypeScript", requirements say "experience with at least one of Go, Java, TypeScript, or Python" -> required: "Go, Java, TypeScript or Python"; preferred: none for Go/TypeScript separately (already covered). A tool that only appears in duties, like "Terraform", goes in preferred.
4. Useful as screening terms: hard skills, tools, technologies, credentials, domain knowledge an ATS or recruiter would search for. Exclude boilerplate (e.g. "team player", "fast-paced environment", "communication skills" unless a specific one is named), benefits, and company descriptions.
5. Be consistent: keep the keyword short (1-4 words) and in its canonical form ("Python", "SQL", "CFA Level I", "Bachelor's degree in Finance").
6. If the text is not a job posting (e.g. an article, a resume, a menu, random text), set is_posting to false, give a one-sentence notice, and return empty lists.

For each keyword give:
- keyword: canonical short form
- type: one of degree, certification, license, experience, eligibility, tool, skill, domain ("experience" includes years of experience and GPA minimums)
- evidence: an exact, verbatim substring copied from the posting (5-25 words) that supports it. Copy it character for character.
- aliases: other spellings or forms a resume might use (e.g. ["JS", "ECMAScript"] for JavaScript); may be empty
- unsure: true if you are inferring it or the required/preferred signal is ambiguous

Order each list by importance to screening: credentials and named tools first.`;

const KW = {
  type: "OBJECT",
  properties: {
    keyword: { type: "STRING" },
    type: { type: "STRING", enum: ["degree", "certification", "license", "experience", "eligibility", "tool", "skill", "domain"] },
    evidence: { type: "STRING" },
    aliases: { type: "ARRAY", items: { type: "STRING" } },
    unsure: { type: "BOOLEAN" },
  },
  required: ["keyword", "type", "evidence", "aliases", "unsure"],
};
const SCHEMA = {
  type: "OBJECT",
  properties: {
    is_posting: { type: "BOOLEAN" },
    notice: { type: "STRING" },
    role_title: { type: "STRING" },
    company: { type: "STRING" },
    preferred_none_listed: { type: "BOOLEAN" },
    required: { type: "ARRAY", items: KW },
    preferred: { type: "ARRAY", items: KW },
  },
  required: ["is_posting", "required", "preferred", "preferred_none_listed"],
};

export const normalize = (s) =>
  (s || "")
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/[^a-z0-9+#.%' -]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export function isGrounded(evidence, posting) {
  const e = normalize(evidence);
  if (!e) return false;
  const p = normalize(posting);
  if (p.includes(e)) return true;
  // Tolerate small copy differences: accept if a 6-word window of the quote appears.
  const words = e.split(" ");
  if (words.length < 6) return false;
  for (let i = 0; i + 6 <= words.length; i++) {
    if (p.includes(words.slice(i, i + 6).join(" "))) return true;
  }
  return false;
}

export function looksTooShort(text) {
  return (text || "").split(/\s+/).filter(Boolean).length < MIN_WORDS;
}

export class AIUnavailableError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Free-tier Gemini returns 503 ("high demand") and 429 (rate limit) at times.
// Retry once after a short pause; after that, show the Unavailable state.
async function callGemini(posting, signal) {
  try {
    return await callGeminiOnce(posting, signal);
  } catch (err) {
    if (!(err instanceof AIUnavailableError) || !/^Gemini (503|429|500)/.test(err.message) || signal?.aborted) throw err;
    await sleep(2000);
    return callGeminiOnce(posting, signal);
  }
}

async function callGeminiOnce(posting, signal) {
  const key = process.env.GEMINI_API_KEY;
  if (!key || key.startsWith("paste")) throw new AIUnavailableError("GEMINI_API_KEY is not set in .env");

  const res = await fetch(`${API}/${MODEL}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(AI_TIMEOUT_MS)]) : AbortSignal.timeout(AI_TIMEOUT_MS),
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: "user", parts: [{ text: `Job posting:\n"""\n${posting}\n"""` }] }],
      generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: SCHEMA },
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new AIUnavailableError(`Gemini ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  const text = (data.candidates?.[0]?.content?.parts || [])
    .filter((p) => !p.thought)
    .map((p) => p.text || "")
    .join("");
  try {
    return JSON.parse(text);
  } catch {
    throw new AIUnavailableError("Gemini returned a response that wasn't valid JSON");
  }
}

// "Docker and Kubernetes" means both are needed. If the model merged an "and"
// list into one keyword, split it so having only one doesn't count as Found.
// ("or" lists stay merged: any one option satisfies them.)
export function splitAndLists(list) {
  return list.flatMap((k) => {
    // Only an explicit "and"/"&" means "all of". A bare comma list is ambiguous
    // (it may be a list of accepted alternatives), so it stays merged.
    const isAnd = /\band\b|&/i.test(k.keyword) && !/\bor\b/i.test(k.keyword) && !["degree", "experience"].includes(k.type);
    const parts = (k.aliases || []).filter((a) => normalize(k.keyword).includes(normalize(a)));
    if (!isAnd || parts.length < 2) return [k];
    return parts.map((p) => ({ ...k, keyword: p, aliases: [] }));
  });
}

function postProcess(raw, posting) {
  const seen = new Set();
  const clean = (list, group) =>
    splitAndLists((list || []).filter((k) => k && k.keyword && k.keyword.trim()))
      .filter((k) => {
        const id = normalize(k.keyword);
        if (seen.has(id)) return false; // keep first (Required wins over Preferred)
        seen.add(id);
        return true;
      })
      .map((k, i) => {
        const grounded = isGrounded(k.evidence, posting);
        return {
          id: `${group}-${i}`,
          keyword: k.keyword.trim(),
          type: k.type,
          group,
          evidence: k.evidence,
          aliases: (k.aliases || []).filter(Boolean),
          grounded,
          unsure: Boolean(k.unsure) || !grounded,
          unsureReason: !grounded
            ? "We couldn't find the AI's quoted source in the posting. Check that this is really asked for."
            : k.unsure
              ? "The AI wasn't sure about this one (inferred, or the required/preferred signal is unclear)."
              : null,
        };
      });

  return {
    isPosting: raw.is_posting !== false,
    notice: raw.notice || null,
    roleTitle: raw.role_title || null,
    company: raw.company || null,
    preferredNoneListed: Boolean(raw.preferred_none_listed) && !(raw.preferred || []).length,
    required: raw.is_posting === false ? [] : clean(raw.required, "required"),
    preferred: raw.is_posting === false ? [] : clean(raw.preferred, "preferred"),
  };
}

export async function extractKeywords(posting, { signal, useCache = true } = {}) {
  if (looksTooShort(posting)) {
    // Cheap check before spending an AI call.
    return {
      isPosting: false,
      notice: "That text is too short to be a job posting. Paste the full description, including the requirements.",
      required: [],
      preferred: [],
      cached: false,
      skippedAI: true,
    };
  }
  const key = createHash("sha256").update(normalize(posting)).digest("hex");
  if (useCache && cache.has(key)) return { ...cache.get(key), cached: true };

  const started = Date.now();
  const raw = await callGemini(posting, signal);
  const result = { ...postProcess(raw, posting), model: MODEL, ms: Date.now() - started };
  cache.set(key, result);
  return { ...result, cached: false };
}
