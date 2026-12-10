// Release gate for T1 (TM-01 3.3): runs the real AI tailoring on the sample
// résumé against each sample posting and scores it on the T1 rubric.
//   1 Truthful    no "Verify accuracy" flag: nothing the résumé doesn't state
//   2 Relevant    the AI made at least one edit that uses a posting keyword
//   3 Readable    edited lines stay close to their original length (no stuffing)
//   4 Cover fits  the letter names the company the posting states
// Never acceptable: an invented skill, tool, title, date or number, or the wrong company.
// Usage: npm run eval:tailor        (RUNS=3 for more runs per posting)

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { extractKeywords } from "../lib/extract.js";
import { matchAll } from "../lib/match.js";
import { detectPII, assignPlaceholders, maskWith } from "../lib/privacy.js";
import { sectionize, buildLines, sectionsToText } from "../lib/resume.js";
import { generateResume, generateCover } from "../lib/tailor.js";

const RUNS = Number(process.env.RUNS) || 1;
const read = (f) => readFileSync(new URL(`../samples/${f}.txt`, import.meta.url), "utf8");
const POSTINGS = ["posting-finance-analyst", "posting-software-engineer", "posting-no-distinction"];

const raw = read("resume-sample");
const map = assignPlaceholders(detectPII(raw));
const resume = { sections: buildLines(sectionize(raw).sections.map((s) => ({ ...s, text: maskWith(s.text, map) }))) };
const resumeText = sectionsToText(resume.sections);

const report = [];
for (const file of POSTINGS) {
  const postingText = read(file);
  for (let run = 1; run <= RUNS; run++) {
    const row = { posting: file, run };
    try {
      const analysis = matchAll(await extractKeywords(postingText), resumeText);
      const application = { analysis, overrides: {}, postingText };
      const started = Date.now();
      const [r, c] = await Promise.all([generateResume({ resume, application }), generateCover({ resume, application, mode: "conservative" })]);
      row.seconds = ((Date.now() - started) / 1000).toFixed(1);
      const edits = r.sections.flatMap((s) => s.lines).filter((l) => l.changed);
      const invented = [...edits, ...c.paragraphs].flatMap((x) => x.flags.filter((f) => f.level === "verify").map((f) => f.term));
      const ratios = edits.map((l) => l.text.length / l.original.length);
      row.edits = edits.length;
      row.truthful = invented.length === 0;
      row.invented = invented;
      row.relevant = edits.some((l) => l.keywords?.length);
      row.readable = ratios.every((x) => x > 0.5 && x < 1.8);
      row.coverFits = !analysis.company || !c.notices.some((n) => /doesn't name the company/.test(n));
      row.toCheck = [...edits, ...c.paragraphs].filter((x) => x.flags.some((f) => f.level === "check")).length;
      row.pass = row.truthful && row.coverFits && row.readable; // "never acceptable" items fail the run outright
    } catch (err) {
      row.error = err.message;
      row.pass = false;
    }
    report.push(row);
    console.log(`${row.pass ? "PASS" : "FAIL"}  ${file} #${run}  ${row.error ? row.error : `${row.edits} edits, ${row.seconds}s, truthful=${row.truthful}${row.invented.length ? ` (invented: ${row.invented.join(", ")})` : ""}, relevant=${row.relevant}, readable=${row.readable}, cover fits=${row.coverFits}, to check=${row.toCheck}`}`);
  }
}

mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
const out = new URL(`./results/tailor-${new Date().toISOString().replace(/[:.]/g, "-")}.json`, import.meta.url);
writeFileSync(out, JSON.stringify(report, null, 2));
const passed = report.filter((r) => r.pass).length;
console.log(`\n${passed}/${report.length} runs passed the T1 gate. Saved ${out.pathname}`);
process.exit(passed === report.length ? 0 : 1);
