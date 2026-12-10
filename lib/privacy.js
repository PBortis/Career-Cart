// T3: privacy pipeline.
// Names, emails, phone numbers, addresses, links and student IDs are replaced
// with placeholders like [NAME] before résumé text is stored or sent to the AI
// provider. The placeholder -> real value map is returned to the browser and
// kept there; the server never stores it. The browser puts the real details
// back for preview and export.

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE = /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\b\d{3})[\s.-]?\d{3}[\s.-]\d{4}\b/g;
const LINK = /\b(?:https?:\/\/|www\.)[^\s|,;]+|\b(?:linkedin\.com|github\.com|gitlab\.com)\/[^\s|,;]+/gi;
const STUDENT_ID = /\b(?:student\s*(?:id|number|no\.?)|uid|id\s*(?:number|no\.?)?)\s*[:#]?\s*([A-Z]{0,2}\d{6,10})\b/gi;
const STREET = /\b\d{1,6}\s+(?:[A-Z0-9][A-Za-z0-9.]*\s+){1,4}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Lane|Ln|Way|Court|Ct|Place|Pl|Terrace|Parkway|Pkwy)\b\.?(?:,?\s*(?:Apt|Apartment|Unit|Suite|Ste|#)\.?\s*[A-Za-z0-9-]+)?/g;
const CITY_ZIP = /\b[A-Z][A-Za-z.]+(?:\s[A-Z][A-Za-z.]+){0,2},\s*[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/g;

const NOT_A_NAME = /\b(resume|résumé|curriculum|vitae|cv|education|experience|skills|summary|objective|university|college|engineer|analyst|student)\b/i;

// The name is almost always the first line of a résumé: 2 to 4 capitalised words.
export function guessName(text) {
  const first = (text || "").split(/\n/).map((l) => l.trim()).find(Boolean) || "";
  const candidate = first.split(/\s*[|•·]\s*|\s{3,}|\t/)[0].trim();
  const words = candidate.split(/\s+/);
  if (words.length < 2 || words.length > 4) return null;
  if (/[\d@:/]/.test(candidate) || NOT_A_NAME.test(candidate)) return null;
  const nameWord = /^(?:[A-Z][a-zA-Z'’-]*\.?|[A-Z]{2,}|(?:de|del|van|von|da|la|bin|al))$/;
  return words.every((w) => nameWord.test(w)) ? candidate : null;
}

const uniq = (items) => {
  const seen = new Set();
  return items.filter((i) => {
    const k = `${i.kind}:${i.value.toLowerCase()}`;
    if (!i.value || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

// Find personal details in résumé text. Returns [{ kind, value }].
export function detectPII(text) {
  const t = text || "";
  const out = [];
  const name = guessName(t);
  if (name) out.push({ kind: "NAME", value: name });
  for (const m of t.matchAll(EMAIL)) out.push({ kind: "EMAIL", value: m[0] });
  for (const m of t.matchAll(LINK)) out.push({ kind: "LINK", value: m[0].replace(/[.)]+$/, "") });
  for (const m of t.matchAll(PHONE)) out.push({ kind: "PHONE", value: m[0].trim() });
  for (const m of t.matchAll(STUDENT_ID)) out.push({ kind: "STUDENT_ID", value: m[1] });
  for (const m of t.matchAll(STREET)) out.push({ kind: "ADDRESS", value: m[0].trim() });
  for (const m of t.matchAll(CITY_ZIP)) out.push({ kind: "ADDRESS", value: m[0].trim() });
  return uniq(out);
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Give every item a placeholder: the first of a kind is [EMAIL], the next [EMAIL_2].
export function assignPlaceholders(items) {
  const counts = {};
  const map = {};
  for (const item of uniq(items.map((i) => ({ kind: String(i.kind || "HIDDEN").toUpperCase().replace(/[^A-Z_]/g, "") || "HIDDEN", value: String(i.value || "").trim() })))) {
    counts[item.kind] = (counts[item.kind] || 0) + 1;
    map[counts[item.kind] === 1 ? `[${item.kind}]` : `[${item.kind}_${counts[item.kind]}]`] = item.value;
  }
  return map;
}

// Replace each value with its placeholder (longest value first, so a street
// address is replaced before a shorter value inside it). Whitespace inside a
// value matches loosely, because PDF text often breaks lines mid-address.
export function maskWith(text, map) {
  let out = text || "";
  const entries = Object.entries(map).sort((a, b) => b[1].length - a[1].length);
  for (const [placeholder, value] of entries) {
    const pattern = value.split(/\s+/).map(escapeRe).join("\\s+");
    out = out.replace(new RegExp(pattern, "gi"), placeholder);
  }
  return out;
}

export function unmask(text, map) {
  let out = text || "";
  for (const [placeholder, value] of Object.entries(map || {})) out = out.split(placeholder).join(value);
  return out;
}

// Last line of defence, run on everything that goes to the AI provider: any
// email, phone number or link that slipped through is replaced on the spot.
export function scrub(text) {
  return (text || "").replace(EMAIL, "[EMAIL]").replace(LINK, "[LINK]").replace(PHONE, "[PHONE]");
}

// What an automated log scan would look for (risk register #8).
export function findLeaks(text) {
  const t = text || "";
  return [...t.matchAll(EMAIL), ...t.matchAll(PHONE)].map((m) => m[0]);
}
