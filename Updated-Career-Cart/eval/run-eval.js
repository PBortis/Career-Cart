// Runs the real AI extraction against the sample postings and scores it on the
// A2 rubric: grounded, classified, captures screening items, stable, handles non-postings.
// Usage: npm run eval            (3 runs per posting)
//        RUNS=5 npm run eval

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { extractKeywords } from "../lib/extract.js";
import { CASES } from "./cases.js";

const RUNS = Number(process.env.RUNS) || 3;
const names = (list) => list.map((k) => `${k.keyword} ${(k.aliases || []).join(" ")}`);
const has = (list, re) => names(list).some((n) => re.test(n));

const report = [];
for (const c of CASES) {
  const posting = readFileSync(new URL(`../samples/${c.file}.txt`, import.meta.url), "utf8");
  const runs = [];
  for (let i = 0; i < RUNS; i++) {
    try {
      runs.push(await extractKeywords(posting, { useCache: false }));
    } catch (err) {
      runs.push({ error: err.message });
    }
  }
  const ok = runs.filter((r) => !r.error);
  const row = { case: c.file, runs: RUNS, errors: runs.length - ok.length, failures: [] };

  if (!c.isPosting) {
    row.nonPostingHandled = ok.every((r) => !r.isPosting && !r.required.length && !r.preferred.length);
    if (!row.nonPostingHandled) row.failures.push("NEVER ACCEPTABLE: returned keywords for a non-posting");
  } else {
    const all = ok.flatMap((r) => [...r.required, ...r.preferred]);
    row.keywords = Math.round(all.length / Math.max(ok.length, 1));
    row.groundedPct = all.length ? Math.round((100 * all.filter((k) => k.grounded).length) / all.length) : 0;
    row.ungrounded = [...new Set(all.filter((k) => !k.grounded).map((k) => k.keyword))];

    for (const [i, r] of ok.entries()) {
      for (const re of c.mustRequired) if (!has(r.required, re)) row.failures.push(`run ${i + 1}: required item missing ${re}`);
      for (const re of c.mustNotRequired) if (has(r.required, re)) row.failures.push(`run ${i + 1}: preferred item classified Required ${re}`);
      for (const re of c.mustNotAppear) if (has([...r.required, ...r.preferred], re)) row.failures.push(`run ${i + 1}: NEVER ACCEPTABLE invented ${re}`);
      if (c.expectPreferredNone && r.preferred.length) row.failures.push(`run ${i + 1}: expected "Preferred: none listed"`);
    }

    // Stability (rubric 5): same required credentials in every run.
    const credSets = ok.map((r) => c.mustRequired.filter((re) => has(r.required, re)).map(String).join("|"));
    row.stable = credSets.every((n) => n === credSets[0]);
    if (!row.stable) row.failures.push(`unstable: a required item appeared in some runs and not others`);
    row.avgMs = Math.round(ok.reduce((s, r) => s + r.ms, 0) / Math.max(ok.length, 1));
  }
  row.pass = row.failures.length === 0 && row.errors === 0;
  report.push(row);
  console.log(`${row.pass ? "PASS" : "FAIL"}  ${c.file}` +
    (row.groundedPct !== undefined ? `  grounded ${row.groundedPct}%  ~${row.keywords} kw  stable=${row.stable}  avg ${row.avgMs}ms` : `  non-posting handled=${row.nonPostingHandled}`) +
    (row.errors ? `  errors=${row.errors}` : ""));
  for (const f of row.failures) console.log(`      - ${f}`);
  if (row.ungrounded?.length) console.log(`      ungrounded (tagged Unsure in UI): ${row.ungrounded.join("; ")}`);
}

mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
const out = new URL(`./results/eval-${new Date().toISOString().slice(0, 16).replace(/:/g, "")}.json`, import.meta.url);
writeFileSync(out, JSON.stringify({ model: process.env.GEMINI_MODEL || "gemini-3.5-flash", runsPerCase: RUNS, report }, null, 2));
console.log(`\n${report.filter((r) => r.pass).length}/${report.length} cases passed. Saved ${out.pathname}`);
