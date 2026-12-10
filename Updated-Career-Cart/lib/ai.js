// One place for every AI call (A2 keywords, T1 tailoring, C1 talking points).
// Gemini is asked for JSON that matches a schema. 503/429/500 are retried once
// (common on the free tier); after that the caller shows the Unavailable state.
//
// AI_MOCK=1 swaps in canned output (lib/mock.js) so the app and the tests can
// run without a key. It is never used unless that variable is set.

export const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash"; // flash-lite was ~3x faster but failed the rubric eval (see README)
const API = "https://generativelanguage.googleapis.com/v1beta/models";
const AI_TIMEOUT_MS = 45_000;

export class AIUnavailableError extends Error {}

export const isMock = () => process.env.AI_MOCK === "1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function apiKey() {
  const key = process.env.GEMINI_API_KEY;
  if (!key || key.startsWith("paste") || key.startsWith("your-key")) return null;
  return key;
}

export async function generateJSON({ kind, system, user, schema, signal, payload }) {
  if (isMock()) {
    const { mockAI } = await import("./mock.js");
    return mockAI(kind, payload, signal);
  }
  try {
    return await once({ system, user, schema, signal });
  } catch (err) {
    if (!(err instanceof AIUnavailableError) || !/^Gemini (503|429|500)/.test(err.message) || signal?.aborted) throw err;
    await sleep(2000);
    return once({ system, user, schema, signal });
  }
}

async function once({ system, user, schema, signal }) {
  const key = apiKey();
  if (!key) throw new AIUnavailableError("GEMINI_API_KEY is not set in .env");

  const res = await fetch(`${API}/${MODEL}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(AI_TIMEOUT_MS)]) : AbortSignal.timeout(AI_TIMEOUT_MS),
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: schema },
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

// Cheap "is the AI back?" check for the Unavailable state. It reads the model's
// metadata, which doesn't spend a generation call.
export async function aiStatus() {
  if (isMock()) return { ok: true, mock: true };
  const key = apiKey();
  if (!key) return { ok: false, reason: "no_key" };
  try {
    const res = await fetch(`${API}/${MODEL}`, { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(8000) });
    return res.ok ? { ok: true } : { ok: false, reason: `http_${res.status}` };
  } catch {
    return { ok: false, reason: "network" };
  }
}
