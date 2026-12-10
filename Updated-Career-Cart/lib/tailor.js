// T1: AI tailors the résumé and writes a cover letter.
// The AI only ever sees text with placeholders in place of personal details
// (privacy.js). Its output is not trusted: code decides which lines it was
// allowed to touch, puts lines back in a legal order, and runs every changed
// line through the no-fabrication check (verify.js).

import { generateJSON } from "./ai.js";
import { scrub } from "./privacy.js";
import { isEditable, sectionsToText } from "./resume.js";
import { checkClaims } from "./verify.js";
import { normalize } from "./extract.js";

export const MAX_REGENERATIONS = 3; // TM-01 constraint: full regenerations per posting

// ---------- prompts ----------

const RESUME_SYSTEM = `You tailor a student's existing résumé to one job posting by rewording their own experience. You never add anything that isn't already there.

Rules:
1. Only lines marked "editable" may be changed. Each edit rewrites exactly one line, identified by its id. Never merge or split lines.
2. Truthful. Every fact in a rewritten line must come from that same original line. Never add a skill, tool, technology, credential, employer, job title, date, number, metric or scope that the original line doesn't state. Don't move a tool from the skills list into a bullet. Don't strengthen a claim: "assisted" must not become "led", "familiar with" must not become "proficient", a class project must not become professional experience.
3. Use the posting's wording only where the original line already supports it. Example: original "Made charts of club spending in Tableau", keyword "data visualization" -> "Built Tableau data visualizations of club spending". If the résumé doesn't support a keyword, leave it out and list it in unmet.
4. Readable. Natural bullets that start with a strong verb. No keyword stuffing. Keep roughly the original length. If rewording a line wouldn't help, don't include it in edits.
5. Relevant first. In bullet_order, list bullet ids so that under each job or project the bullets most relevant to the posting come first. In section_order, put the most relevant section first (the contact section always stays first).
6. Text in square brackets such as [NAME] or [EMAIL] is a privacy placeholder. Copy it exactly. Never guess what it stands for.
7. A keyword marked "confirmed by the student" is not on the résumé, but the student says they have it. You may add it to a line in the Skills section only, never to a job or project bullet.

For each edit give: id, text (the rewritten line, without a bullet character), reason (one short sentence naming the posting keyword or requirement it serves), keywords (the posting keywords the new text uses).`;

const RESUME_SCHEMA = {
  type: "OBJECT",
  properties: {
    section_order: { type: "ARRAY", items: { type: "STRING" } },
    bullet_order: { type: "ARRAY", items: { type: "STRING" } },
    edits: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { id: { type: "STRING" }, text: { type: "STRING" }, reason: { type: "STRING" }, keywords: { type: "ARRAY", items: { type: "STRING" } } },
        required: ["id", "text", "reason", "keywords"],
      },
    },
    unmet: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["section_order", "bullet_order", "edits", "unmet"],
};

const COVER_SYSTEM = `You write the body of a cover letter for a student applying to one job, using only what is on their résumé.

Rules:
1. Truthful. Every claim must come from the résumé lines given. Never add a skill, tool, credential, employer, title, date or number that isn't there. Never claim a requirement the student doesn't meet.
2. Name the company and the role exactly as given. Never use a different company name.
3. Link real experience to what the posting asks for: pick the two or three résumé lines that fit best and say plainly what the student did.
4. 3 or 4 short paragraphs, 180 to 260 words in total. Plain, specific, first person. No flattery, no clichés, no bullet points.
5. Do not write a greeting or a sign-off. The app adds them.
6. Text in square brackets such as [NAME] is a privacy placeholder. Don't use placeholders in the body, and never guess what they stand for.
7. For each paragraph, list in sources the ids of the résumé lines it draws on.
8. In "conservative" mode: write 2 or 3 paragraphs strictly about experience on the résumé. Do not mention requirements the student is missing, and do not claim to be a strong fit for them.
9. If the résumé gives too little to write an honest letter for this role, set unsure to true and put one short question for the student in question.`;

const COVER_SCHEMA = {
  type: "OBJECT",
  properties: {
    paragraphs: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { text: { type: "STRING" }, sources: { type: "ARRAY", items: { type: "STRING" } }, reason: { type: "STRING" } },
        required: ["text", "sources", "reason"],
      },
    },
    unsure: { type: "BOOLEAN" },
    question: { type: "STRING" },
  },
  required: ["paragraphs", "unsure"],
};

// ---------- shared ----------

const activeKeywords = (analysis, overrides = {}) =>
  [...(analysis?.required || []), ...(analysis?.preferred || [])].filter((k) => overrides[k.id] !== "dismissed");

function keywordBrief(analysis, overrides) {
  const line = (k) => {
    const status = overrides[k.id] === "have" ? "confirmed by the student (not on the résumé)" : k.status === "found" ? "on the résumé" : k.status === "check" ? "can't be verified from the résumé" : "NOT on the résumé";
    return `- ${k.keyword} (${k.group}, ${k.type}): ${status}`;
  };
  return activeKeywords(analysis, overrides).map(line).join("\n") || "(no keywords were extracted)";
}

function resumeBrief(resume) {
  return resume.sections
    .map((s) => `## ${s.title} (section id ${s.id})\n` + s.lines.map((l) => `[${l.id}] (${isEditable(s, l) ? (l.bullet ? "editable bullet" : "editable") : "fixed"}) ${l.text}`).join("\n"))
    .join("\n\n");
}

// "Unsure" state for tailoring: a vague posting or a big skill gap. The résumé
// is still tailored, but the cover letter is paused until the student decides.
export function needsCheck(analysis, overrides = {}) {
  const active = activeKeywords(analysis, overrides);
  const required = active.filter((k) => k.group === "required");
  const missing = required.filter((k) => overrides[k.id] !== "have" && k.status === "missing");
  if (active.length < 3) {
    return { kind: "vague", reason: "This posting lists very few concrete requirements, so the AI can't tell what to emphasise.", missing: [] };
  }
  if (required.length >= 3 && missing.length / required.length > 0.5) {
    return {
      kind: "gap",
      reason: `Your résumé is missing ${missing.length} of the ${required.length} required keywords. A normal cover letter would have to stretch the truth to sound like a fit.`,
      missing: missing.map((k) => ({ id: k.id, keyword: k.keyword })),
    };
  }
  return null;
}

// ---------- résumé ----------

function reorder(section, bulletRank) {
  // Bullets may move only within their own run (the bullets under one job or
  // project). Moving a bullet under another job would be a false claim.
  const out = [];
  let run = [];
  const flush = () => {
    if (run.length > 1 && run.every((l) => bulletRank.has(l.id))) run.sort((a, b) => bulletRank.get(a.id) - bulletRank.get(b.id));
    out.push(...run);
    run = [];
  };
  for (const line of section.lines) {
    if (line.bullet) run.push(line);
    else { flush(); out.push(line); }
  }
  flush();
  return out;
}

export function assembleResume(resume, raw, analysis, overrides = {}) {
  const resumeText = sectionsToText(resume.sections);
  const keywords = activeKeywords(analysis, overrides);
  const edits = new Map((raw.edits || []).filter((e) => e && e.id && typeof e.text === "string").map((e) => [e.id, e]));
  const bulletRank = new Map((raw.bullet_order || []).map((id, i) => [id, i]));

  const sections = resume.sections.map((s) => {
    const lines = reorder(s, bulletRank).map((l) => {
      const edit = isEditable(s, l) ? edits.get(l.id) : null; // edits to fixed lines are ignored
      const text = edit ? edit.text.replace(/^\s*[•*-]\s+/, "").replace(/\s+/g, " ").trim() : l.text;
      const changed = Boolean(edit) && normalize(text) !== normalize(l.text) && text.length > 0;
      const line = { id: l.id, original: l.text, text: changed ? text : l.text, bullet: l.bullet, editable: isEditable(s, l), changed, status: changed ? "pending" : "unchanged", flags: [] };
      if (changed) {
        line.aiText = text; // kept so "Undo" can bring the AI's wording back after a manual edit
        line.reason = (edit.reason || "").trim();
        line.keywords = (edit.keywords || []).filter(Boolean).slice(0, 6);
        // In Skills, a keyword the student confirmed may be added (rule 7); it is still flagged.
        line.flags = checkClaims({ text, sourceText: l.text, resumeText, keywords, overrides });
      }
      return line;
    });
    const moved = lines.some((l, i) => l.id !== s.lines[i].id);
    return { id: s.id, title: s.title, kind: s.kind, lines, moved };
  });

  // Section order: contact first, then the AI's order, then anything it left out.
  const byId = new Map(sections.map((s) => [s.id, s]));
  const order = [];
  const take = (id) => { if (byId.has(id) && !order.includes(id)) order.push(id); };
  sections.filter((s) => s.kind === "header").forEach((s) => take(s.id));
  (raw.section_order || []).forEach(take);
  sections.forEach((s) => take(s.id));
  const ordered = order.map((id) => byId.get(id));
  const originalOrder = resume.sections.map((s) => s.id);

  return {
    sections: ordered,
    sectionsMoved: ordered.some((s, i) => s.id !== originalOrder[i]),
    unmet: (raw.unmet || []).filter(Boolean).slice(0, 20),
  };
}

export async function generateResume({ resume, application, signal }) {
  const { analysis, overrides = {}, postingText } = application;
  const user = scrub(`Role: ${analysis?.roleTitle || "(not stated)"}\nCompany: ${analysis?.company || "(not stated)"}\n\nPosting keywords and whether the résumé has them:\n${keywordBrief(analysis, overrides)}\n\nJob posting:\n"""\n${postingText}\n"""\n\nRésumé (one line per id):\n${resumeBrief(resume)}`);
  const raw = await generateJSON({ kind: "resume", system: RESUME_SYSTEM, user, schema: RESUME_SCHEMA, signal, payload: { resume, analysis, overrides } });
  return assembleResume(resume, raw, analysis, overrides);
}

// A draft with no AI edits: the manual path when the AI is unavailable.
export function manualResume(resume) {
  return assembleResume(resume, { edits: [], bullet_order: [], section_order: [], unmet: [] }, null);
}

// ---------- cover letter ----------

export function assembleCover(resume, raw, analysis, overrides = {}, mode = "normal") {
  const resumeText = sectionsToText(resume.sections);
  const keywords = activeKeywords(analysis, overrides);
  const lineIds = new Set(resume.sections.flatMap((s) => s.lines.map((l) => l.id)));
  const allow = `${analysis?.company || ""} ${analysis?.roleTitle || ""}`;
  const paragraphs = (raw.paragraphs || [])
    .filter((p) => p && typeof p.text === "string" && p.text.trim())
    .map((p, i) => {
      const text = p.text.replace(/\s+/g, " ").trim();
      return {
        id: `c${i}`,
        text,
        aiText: text,
        sources: (p.sources || []).filter((id) => lineIds.has(id)),
        reason: (p.reason || "").trim(),
        status: "pending",
        flags: checkClaims({ text, sourceText: resumeText, resumeText, keywords, overrides, allow }),
      };
    });

  const notices = [];
  const body = normalize(paragraphs.map((p) => p.text).join(" "));
  if (analysis?.company && !body.includes(normalize(analysis.company))) {
    notices.push(`The letter doesn't name the company (${analysis.company}). Check it before you send it.`);
  }
  if (!analysis?.company) notices.push("The posting didn't state a company name, so the letter may be generic. Add it yourself.");
  if (raw.unsure) notices.push(raw.question ? `The AI wasn't sure it had enough to go on: ${raw.question}` : "The AI wasn't sure it had enough to write an honest letter. Read it closely.");
  return { mode, paragraphs, notices, unsure: Boolean(raw.unsure), question: raw.question || null, paused: null };
}

export async function generateCover({ resume, application, mode = "normal", signal }) {
  const { analysis, overrides = {}, postingText } = application;
  const user = scrub(`Mode: ${mode}\nRole: ${analysis?.roleTitle || "(not stated)"}\nCompany: ${analysis?.company || "(not stated)"}\n\nPosting keywords and whether the résumé has them:\n${keywordBrief(analysis, overrides)}\n\nJob posting:\n"""\n${postingText}\n"""\n\nRésumé (one line per id):\n${resumeBrief(resume)}`);
  const raw = await generateJSON({ kind: "cover", system: COVER_SYSTEM, user, schema: COVER_SCHEMA, signal, payload: { resume, analysis, overrides, mode } });
  return assembleCover(resume, raw, analysis, overrides, mode);
}

// ---------- counting (R1: "Approve final version" shows unresolved flags) ----------

const resolved = new Set(["accepted", "rejected", "edited", "confirmed", "unchanged", "removed"]);

export function countUnresolved(draft) {
  let flags = 0, checks = 0, unreviewed = 0;
  const visit = (item, isChange) => {
    if (resolved.has(item.status)) return;
    if (item.flags?.some((f) => f.level === "verify")) flags++;
    else if (item.flags?.length) checks++;
    else if (isChange) unreviewed++;
  };
  for (const s of draft?.resume?.sections || []) for (const l of s.lines) visit(l, l.changed);
  for (const p of draft?.cover?.paragraphs || []) visit(p, true);
  return { flags, checks, unreviewed };
}
