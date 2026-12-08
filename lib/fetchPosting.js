// A1: retrieve posting text from a URL.
// Retrieval is treated as unreliable (TM-01 constraint): every failure returns a
// plain-language reason so the UI can offer the "paste the text instead" path.

const FETCH_TIMEOUT_MS = 10_000;
const MIN_WORDS = 80;

const LOGIN_WALLED = [/linkedin\.com/i, /handshake/i, /glassdoor\./i];

export function validateUrl(input) {
  const s = (input || "").trim();
  if (!s) return { ok: false, reason: "empty", message: "Paste a job posting link, or paste the description below." };
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return { ok: false, reason: "not_url", message: "That doesn't look like a link. Expected something like https://company.com/careers/job-123. Nothing was fetched." };
  }
  if (!/\./.test(url.hostname) || /\s/.test(s)) {
    return { ok: false, reason: "not_url", message: "That doesn't look like a link. Expected something like https://company.com/careers/job-123. Nothing was fetched." };
  }
  return { ok: true, url: url.toString() };
}

export function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<(nav|footer|header)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|ul|ol)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n• ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/&quot;|&ldquo;|&rdquo;/g, '"')
    .replace(/&#\d+;/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

export async function fetchPosting(input) {
  const v = validateUrl(input);
  if (!v.ok) return v;

  const host = new URL(v.url).hostname;
  if (LOGIN_WALLED.some((re) => re.test(host))) {
    return { ok: false, reason: "login_walled", message: `${host} requires a login, so we can't read the posting. Copy the job description from the page and paste it below.` };
  }

  let res;
  try {
    res = await fetch(v.url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { "User-Agent": "Mozilla/5.0 (posting-analysis student project)", Accept: "text/html" },
      redirect: "follow",
    });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError";
    return {
      ok: false,
      reason: timedOut ? "timeout" : "network",
      message: timedOut
        ? "The site took more than 10 seconds to respond. Paste the job description below instead."
        : "We couldn't reach that site. Check the link, or paste the job description below.",
    };
  }

  if (res.status === 404 || res.status === 410) {
    return { ok: false, reason: "expired", message: "That posting wasn't found. It may have expired. If you still have the description, paste it below." };
  }
  if (res.status === 401 || res.status === 403 || res.status === 429) {
    return { ok: false, reason: "blocked", message: "That site blocked automated access. Copy the job description from the page and paste it below." };
  }
  if (!res.ok) {
    return { ok: false, reason: "http_error", message: `The site returned an error (${res.status}). Paste the job description below instead.` };
  }

  const text = htmlToText(await res.text());
  const words = text.split(/\s+/).filter(Boolean).length;
  if (words < MIN_WORDS) {
    // Typical for JavaScript-rendered job boards: the HTML has no posting text.
    return { ok: false, reason: "no_text", message: "We loaded the page but couldn't find the posting text (the site may build it with JavaScript). Paste the job description below." };
  }
  return { ok: true, url: v.url, text: text.slice(0, 20_000) };
}
