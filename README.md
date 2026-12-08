# Career Cart: Posting analysis

Career Cart's posting-analysis feature area (A1–A3 in TM-01). Paste a job link or the posting text. The AI extracts the keywords the posting screens for, sorted into **Required** and **Preferred**, and marks each one **Found**, **Missing** or **Check** against your resume.

## Run it

Requires Node 20.6 or newer. There are no npm dependencies.

```bash
cp .env.example .env        # then put your Gemini API key in .env
npm start                   # http://localhost:3000
```

Get a free key at https://aistudio.google.com ("Get API key"). The key stays on the server and is never sent to the browser. `.env` is gitignored.

## What's real and what's a stand-in

| Part | Status |
|---|---|
| AI keyword extraction (A2) | **Real.** Gemini (`gemini-3.5-flash`) is called on every new posting. |
| Link retrieval (A1) | **Real**, but it only works on sites that serve plain HTML. Login-walled boards (LinkedIn, Handshake, Glassdoor), blocked sites, expired posts and JavaScript-built pages show a plain message and fall back to pasting. |
| Found / Missing (A3) | **Real.** Deterministic text matching with variants (aliases, plurals, `Node.js`/`NodeJS`). GPA minimums are compared as numbers. Work authorization and years of experience are marked "Check" because text can't verify them. |
| Resume input | **Stand-in.** Pasted text. Upload and parsing belong to the tailoring area. |
| Sample postings and resume | Fictional, in `samples/`. |

## How the AI output is checked

- **Grounding check.** The model must quote the posting line behind each keyword. The server checks that the quote really appears in the posting. If it doesn't, the keyword is kept but tagged **Unsure**, and the Source panel warns that it may be invented.
- **"And" lists are split in code.** If the model merges "Docker and Kubernetes" into one keyword, the server splits it, so having only one doesn't count as Found. "Or" lists ("Go, Java or Python") stay merged, because any one option satisfies them.
- **Cheap checks before the AI call.** Text under 30 words is rejected without spending a call. Results are cached by posting text, so re-analyzing the same posting costs nothing.
- **Retry once** on Gemini 503/429 errors (common on the free tier), then show the Unavailable state.

## Failure states (from TM-01 Interface)

| State | What the user sees |
|---|---|
| Empty | Prompt to add a resume and posting; Find keywords disabled |
| Error | Plain message in the posting panel; input kept; paste box offered |
| Slow | Step-by-step progress; "taking longer" notice after 15 s; Cancel |
| Unavailable | Apology card with Try again; inputs kept (also saved across reloads) |
| Wrong without knowing it | **Source** beside every keyword highlights the posting line; "I have this" / "Not relevant" with Undo and Restore |
| Unsure | Keywords with an unverified quote or an ambiguous signal are tagged Unsure, with the reason shown |
| Not a posting | Notice only, no keywords |

## Tests and eval

```bash
npm test        # unit tests for URL validation, grounding, and/or splitting, matching (no AI)
npm run eval    # real AI: 3 runs per sample, scored on the A2 rubric; saves eval/results/*.json
```

The eval checks rubric items 1 (no invented requirements), 2 (bonus items not marked Required), 3 (every stated credential captured), 5 (the same required items in every run) and 6 (non-postings return no keywords).

Model comparison, 2026-12-08, 3 runs × 4 cases:

| Model | Cases passed | Avg time |
|---|---|---|
| gemini-3.5-flash-lite | 3/4 (dropped SQL and Tableau in 1 of 3 runs on the posting with no Required/Preferred split) | ~3.5 s |
| **gemini-3.5-flash** (chosen) | 4/4 | ~11 s |

Set `GEMINI_MODEL=...` in `.env` to switch models.

## Files

- `server.js`: HTTP server and API (`/api/fetch`, `/api/analyze`)
- `lib/fetchPosting.js`: A1, link retrieval and error reasons
- `lib/extract.js`: A2, Gemini prompt and schema, grounding check, caching
- `lib/match.js`: A3, Found / Missing / Check
- `public/`: the page
- `eval/`: rubric eval and saved results
- `test/`: unit tests
