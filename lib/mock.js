// Canned AI output, used only when AI_MOCK=1 (tests, and trying the app
// without a Gemini key). It is deliberately simple, and it deliberately makes
// the mistakes the review screen exists to catch (an invented tool, an
// invented number), so the flags can be seen working.

import { isEditable } from "./resume.js";

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(Object.assign(new Error("aborted"), { name: "AbortError" })); });
});

const LEXICON = [
  ["Python", "tool"], ["SQL", "tool"], ["Excel", "tool"], ["Tableau", "tool"], ["PowerPoint", "tool"], ["Java", "tool"], ["TypeScript", "tool"],
  ["JavaScript", "tool"], ["Go", "tool"], ["Docker", "tool"], ["Kubernetes", "tool"], ["AWS", "tool"], ["Git", "tool"], ["React", "tool"],
  ["R", "tool"], ["Bloomberg", "tool"], ["Terraform", "tool"], ["financial modeling", "skill"], ["valuation", "skill"], ["data analysis", "skill"],
  ["data visualization", "skill"], ["statistics", "skill"], ["accounting", "domain"], ["machine learning", "skill"], ["Bachelor's degree", "degree"],
  ["CFA", "certification"], ["work authorization", "eligibility"],
];

function mockExtract({ posting }) {
  const lines = posting.split("\n");
  const looksLikePosting = /(responsibilit|qualification|requirement|what you|we are (looking|hiring)|apply|experience with)/i.test(posting);
  if (!looksLikePosting) return { is_posting: false, notice: "This reads like something other than a job posting.", required: [], preferred: [], preferred_none_listed: false };
  const required = [], preferred = [];
  let group = "required";
  let split = false;
  for (const line of lines) {
    if (/^\s*(preferred|nice to have|bonus|pluses?)\b/i.test(line)) { group = "preferred"; split = true; }
    else if (/^\s*(required|requirements|qualifications|minimum|what you.ll (need|bring)|must)/i.test(line)) group = "required";
    for (const [term, type] of LEXICON) {
      const re = new RegExp(`(^|[^A-Za-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9+#])`, term.length <= 2 ? "" : "i");
      if (!re.test(line)) continue;
      if ([...required, ...preferred].some((k) => k.keyword === term)) continue;
      const softened = /\b(plus|bonus|preferred|nice to have|ideally)\b/i.test(line);
      (softened || group === "preferred" ? preferred : required).push({ keyword: term, type, evidence: line.replace(/^[\s•*-]+/, "").trim().slice(0, 160), aliases: [], unsure: false });
    }
  }
  const title = lines.map((l) => l.trim()).find(Boolean) || "";
  const company = (posting.match(/\b(?:at|About|join)\s+([A-Z][A-Za-z&]+(?:\s[A-Z][A-Za-z&]+)?)/) || [])[1] || "";
  return { is_posting: true, role_title: title.slice(0, 80), company, required, preferred, preferred_none_listed: !split && !preferred.length };
}

function mockResume({ resume, analysis, overrides }) {
  const all = [...(analysis?.required || []), ...(analysis?.preferred || [])].filter((k) => overrides?.[k.id] !== "dismissed");
  const found = all.filter((k) => k.status === "found");
  const missingTool = all.find((k) => k.status === "missing" && k.type === "tool");
  const editable = resume.sections.flatMap((s) => s.lines.filter((l) => isEditable(s, l) && l.bullet).map((l) => ({ ...l, section: s })));
  const lower = (t) => t.charAt(0).toLowerCase() + t.slice(1);
  const edits = [];
  const kw = (i) => found[i % Math.max(found.length, 1)]?.keyword;

  editable.forEach((l, i) => {
    const base = l.text.replace(/\.$/, "");
    if (i === 0) edits.push({ id: l.id, text: `Delivered results: ${lower(base)}`, reason: "Leads with the outcome, which the posting stresses.", keywords: [] });
    else if (i === 1 && missingTool) edits.push({ id: l.id, text: `${base} using ${missingTool.keyword}`, reason: `Adds ${missingTool.keyword}, a required tool in the posting.`, keywords: [missingTool.keyword] });
    else if (i === 2) edits.push({ id: l.id, text: `${base}, improving efficiency by 25%`, reason: "Quantifies the result.", keywords: [] });
    else if (i === 3 && kw(0) && !new RegExp(kw(0), "i").test(l.text)) edits.push({ id: l.id, text: `${base} with ${kw(0)}`, reason: `Brings in ${kw(0)} from your skills.`, keywords: [kw(0)] });
    else if (i === 4) edits.push({ id: l.id, text: base.replace(/^(\w+)/, "Successfully $1").replace(/^Successfully (\w)/, (m, c) => `Successfully ${c.toLowerCase()}`), reason: "Stronger opening.", keywords: [] });
  });
  const bullets = editable.map((l) => l.id);
  const order = resume.sections.map((s) => s.id);
  const proj = resume.sections.find((s) => s.kind === "projects");
  const exp = resume.sections.find((s) => s.kind === "experience");
  if (proj && exp && order.indexOf(proj.id) > order.indexOf(exp.id)) { order.splice(order.indexOf(proj.id), 1); order.splice(order.indexOf(exp.id), 0, proj.id); }
  return { section_order: order, bullet_order: bullets, edits, unmet: all.filter((k) => k.status === "missing").map((k) => k.keyword) };
}

function mockCover({ resume, analysis, mode }) {
  const bullets = resume.sections.filter((s) => ["experience", "projects", "leadership"].includes(s.kind)).flatMap((s) => s.lines.filter((l) => l.bullet));
  const role = analysis?.roleTitle || "this role";
  const company = analysis?.company || "your company";
  const lower = (t) => t.charAt(0).toLowerCase() + t.slice(1).replace(/\.$/, "");
  const missing = [...(analysis?.required || [])].find((k) => k.status === "missing" && k.type === "tool");
  const paragraphs = [
    { text: `I am writing to apply for the ${role} position at ${company}. My coursework and project experience line up with what the posting describes.`, sources: [], reason: "Names the company and role." },
  ];
  if (bullets[0]) paragraphs.push({ text: `In my most relevant experience, I ${lower(bullets[0].text)}. That work taught me to be careful with details and to explain results clearly.`, sources: [bullets[0].id], reason: "Links your strongest bullet to the role." });
  if (bullets[1] && mode !== "conservative") {
    paragraphs.push({ text: `I also ${lower(bullets[1].text)}${missing ? `, and I am proficient in ${missing.keyword}` : ""}.`, sources: [bullets[1].id], reason: "Adds a second example." });
  }
  paragraphs.push({ text: `I would welcome the chance to talk about how I can contribute at ${company}. Thank you for your time.`, sources: [], reason: "Close." });
  return { paragraphs, unsure: false };
}

function mockTalking({ insights }) {
  return {
    points: insights.slice(0, 4).map((i) => ({ point: `Discuss: ${i.text}`, based_on: i.text })),
    unsure: false,
  };
}

export async function mockAI(kind, payload, signal) {
  if (process.env.AI_MOCK_FAIL === "1") {
    const { AIUnavailableError } = await import("./ai.js");
    throw new AIUnavailableError("Gemini 503: mock outage");
  }
  await sleep(Number(process.env.AI_MOCK_DELAY) || 0, signal);
  if (kind === "extract") return mockExtract(payload);
  if (kind === "resume") return mockResume(payload);
  if (kind === "cover") return mockCover(payload);
  if (kind === "talking") return mockTalking(payload);
  throw new Error(`no mock for ${kind}`);
}
