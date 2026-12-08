// Unit tests for the non-AI parts: URL validation, grounding check, matching.
// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateUrl } from "../lib/fetchPosting.js";
import { isGrounded, splitAndLists, looksTooShort } from "../lib/extract.js";
import { matchKeyword } from "../lib/match.js";

test("A1: non-URL string is rejected without fetching", () => {
  assert.equal(validateUrl("software engineer jobs chicago").ok, false);
  assert.equal(validateUrl("").reason, "empty");
  assert.equal(validateUrl("careers.example.com/job/1").ok, true);
});

test("A2: grounding accepts verbatim quotes and rejects invented ones", () => {
  const posting = "Requirements\n• Minimum cumulative GPA of 3.5\n• Advanced proficiency in Microsoft Excel";
  assert.equal(isGrounded("Minimum cumulative GPA of 3.5", posting), true);
  assert.equal(isGrounded("advanced proficiency in microsoft excel", posting), true);
  assert.equal(isGrounded("Series 79 license required", posting), false);
});

test("A2: 'and' lists are split, 'or' lists are kept", () => {
  const out = splitAndLists([
    { keyword: "Docker and Kubernetes", aliases: ["Docker", "Kubernetes"] },
    { keyword: "Go, Java or Python", aliases: ["Go", "Java", "Python"] },
  ]);
  assert.deepEqual(out.map((k) => k.keyword), ["Docker", "Kubernetes", "Go, Java or Python"]);
});

test("A2: a comma-listed degree is never split into separate degrees", () => {
  const out = splitAndLists([{ keyword: "Bachelor's in Finance, Economics, Accounting", type: "degree", aliases: ["Finance", "Economics", "Accounting"] }]);
  assert.equal(out.length, 1);
});

test("A2: very short text is caught before an AI call", () => {
  assert.equal(looksTooShort("hello world"), true);
});

const resume = "EDUCATION\nB.A. in Economics, GPA: 3.7/4.0\nSKILLS\nExcel (advanced), Python, SQL, Node.js";

test("A3: variant forms count as found", () => {
  assert.equal(matchKeyword({ keyword: "NodeJS", aliases: ["Node.js"] }, resume).status, "found");
  assert.equal(matchKeyword({ keyword: "Microsoft Excel", aliases: ["Excel"] }, resume).status, "found");
});

test("A3: no match is Missing, not an error", () => {
  assert.equal(matchKeyword({ keyword: "Terraform", aliases: [] }, resume).status, "missing");
  assert.equal(matchKeyword({ keyword: "R", aliases: [] }, resume).status, "missing");
});

test("A3: GPA minimum is compared as a number", () => {
  assert.equal(matchKeyword({ keyword: "Minimum GPA of 3.5", type: "experience", aliases: [] }, resume).status, "found");
  assert.equal(matchKeyword({ keyword: "Minimum GPA of 3.8", type: "experience", aliases: [] }, resume).status, "missing");
});

test("A3: eligibility can't be verified from text, so it's Check", () => {
  assert.equal(matchKeyword({ keyword: "US work authorization", type: "eligibility", aliases: [] }, resume).status, "check");
});
