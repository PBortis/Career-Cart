# Career Cart

The TM-01 first release (MVP): **A1, A2, A3, T3, T4, R4, T1, R1, C1, C5**.

A student uploads a résumé, pastes a job link, sees the job's keywords and which ones they are missing, gets a tailored résumé and cover letter, checks and approves every change, and downloads the final files. A career office sees how its students are using the tool and lists jobs for them.

## Run it

Requires Node 20.6 or newer.

```bash
npm install                 # one small package, used to read PDF uploads
cp .env.example .env        # then put your Gemini API key in .env   (Windows: copy .env.example .env)
npm start                   # http://localhost:3000   career office: http://localhost:3000/office
```

Get a free key at https://aistudio.google.com ("Get API key"). The key stays on the server and is never sent to the browser. `.env` is gitignored.

**No key yet?** `npm run demo` starts the app with canned AI output. The canned output makes deliberate mistakes (an invented tool, an invented number) so you can see the flags work. It is not Gemini.

The career office sign-in code is `demo-office` unless you set `OFFICE_CODE` in `.env`.

## The student journey

| Step               | Stories | What happens                                                                                                                                                                                                                                           |
| ------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1 Résumé           | T4, T3  | Upload a PDF or DOCX (under 10 MB) or paste text. It is split into editable sections with a preview to confirm. Name, email, phone, address, links and student ID are listed under "Hidden from the AI"; the student can add or remove items.          |
| 2 Job posting      | A1      | Paste a link (text shown to confirm) or paste the description. Jobs listed by the career office appear here.                                                                                                                                           |
| 3 Keywords         | A2, A3  | Required and Preferred keywords, each Found / Missing / Check, with Source, "I have this", "Not relevant", Undo and Restore.                                                                                                                           |
| 4 Tailor           | T1      | "Generate Tailored Draft" with a step-by-step progress screen and Cancel.                                                                                                                                                                              |
| 5 Review           | R1      | Every change is highlighted with its reason and its source line. Accept, Edit or Revert each one. Claims not in the original get a **Verify accuracy** badge. A counter shows unresolved flags. "Show my original side by side" turns on the original. |
| 5 Review, optional | R2, R3  | Human review. In the side panel the student can "Request a human review". See "Human review" below.                                                                                                                                                    |
| 6 Export           | R1      | Contact details are put back in the browser, and the résumé and cover letter download as PDF or DOCX.                                                                                                                                                  |

## Human review

The student asks a career advisor to read their tailored résumé and cover letter. It lives in step 5, so the student can send it, watch it, and act on the answer without leaving the review page.

| Step         | Student sees                                                                                                                                                                        | Reviewer sees (career office page, **Résumé reviews** tab)                                                                                                                                      |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 Request    | "Request a human review": optional first name and a note on what to focus on. A frozen copy of the draft, the posting and the keyword match is attached.                            | A new request in the queue (waiting).                                                                                                                                                           |
| 2 Status bar | Sent, In review, Reviewed, Decided, with times and a plain sentence. It refreshes itself every 8 seconds while the request is open. "Cancel request" works until a reviewer starts. |                                                                                                                                                                                                 |
| 3 Review     | "In review" and the reviewer's name once they press **Start review**.                                                                                                               | Each AI change with the student's original and accuracy flags. Comment on any line; suggest replacement wording on lines that can be reworded. An overall note. **Return feedback to student**. |
| 4 Decide     | "Reviewed". Each comment appears under its line (general ones in the panel). **Accept** or **Reject** each one. When the last is decided the bar shows Decided.                     | The student's decisions show on the returned review.                                                                                                                                            |

Rules that keep the product's promise:

- **Privacy.** The reviewer's copy has placeholders (`[NAME]`, `[EMAIL]`) instead of contact details, same as the AI sees. Anything the student or reviewer types is scrubbed for emails, phones and links before it is stored. The display name the student chooses is the only identity the reviewer gets.
- **A human can't add a false claim either.** Accepting a suggestion writes it into the draft and runs the same no-fabrication check as AI output. A new number, tool or employer gets the **Verify accuracy** flag and waits for the student to confirm. Contact, education, employer, title and date lines can be commented on but not reworded.
- **The draft doesn't move under the reviewer.** While a request is open, regenerating and restoring older drafts are paused (editing by hand still works). Accepting a suggestion keeps the earlier draft under "Before reviewer edit".
- **Approving early is warned about**, whether the reviewer hasn't finished or feedback is undecided.
- One open request per application. Statuses only move forward; the server refuses anything else.

Stand-ins: reviewers sign in with the shared office access code (no individual reviewer accounts yet), there is no email or push notification (the student sees changes while the page is open), and requests aren't assigned or timed out.

API: student `POST /api/applications/:id/review`, `GET …/review`, `POST …/review/cancel`, `POST …/review/comments/:cid` (`accepted` or `rejected`), `POST …/review/finish`. Office `GET /api/office/reviews`, `GET …/reviews/:key`, `POST …/reviews/:key/start`, `POST …/reviews/:key/return`. Code: `lib/review.js`.

## What's real and what's a stand-in

| Part                              | Status                                                                                                                                                                                                                      |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AI keyword extraction (A2)        | **Real.** Gemini (`gemini-3.5-flash`), unchanged from the posting-analysis build.                                                                                                                                           |
| AI tailoring (T1)                 | **Real.** Two Gemini calls (résumé, cover letter) run in parallel. See "How the tailoring output is checked".                                                                                                               |
| Link retrieval (A1)               | **Real**, plain-HTML sites only. Login-walled, blocked, expired and JavaScript-built pages show a plain message and fall back to pasting.                                                                                   |
| Résumé upload (T4)                | **Real.** PDF text via `unpdf`; DOCX read with Node's zlib; sections found by heading names. Scanned PDFs and old `.doc` files get a message and the paste path.                                                            |
| Privacy pipeline (T3)             | **Real**, with limits. Pattern matching for email, phone, links, street address, city/state/ZIP and student ID; the name is taken from the first line. The student confirms the list. Stored data is AES-256-GCM encrypted. |
| Storage and versions (R4)         | **Real**, file-based (`data/`). Each student's record opens only with that browser's token. Saving, regenerating and approving keep the previous version. There are no logins: a student is a browser.                      |
| Export                            | **Real.** PDF (Helvetica, single column) and DOCX are built in the browser.                                                                                                                                                 |
| Career office view (C1)           | **Real**, from usage data. "School data" is a CSV student list. Insights are counted, not AI. "Generate AI talking points" is Gemini, written from those insights only.                                                     |
| Job import (C5)                   | **Real.** Greenhouse and Lever boards through their public JSON; other sites by reading job links from the page. JavaScript-built pages return no jobs and fall back to "Add a job by hand".                                |
| Appointments, Zoom, meeting notes | **Not built.** They are in the career-office wireframe but outside the C1 and C5 acceptance criteria.                                                                                                                       |
| T2, R2, R3, T5, A4, A5, C2        | **Not built** (cut from the MVP in TM-01 3.3).                                                                                                                                                                              |

## How the AI output is checked

### Keywords (A2)

- **Grounding check.** The model must quote the posting line behind each keyword. The server checks the quote really appears in the posting; if not, the keyword is kept but tagged **Unsure**.
- **"And" lists are split in code**; "or" lists stay merged, because any one option satisfies them.
- **Cheap checks before the AI call.** Text under 30 words is rejected without a call. Postings over 1,500 words are refused with a request to trim. Analysis is cached by posting text and fetched text is cached by URL, so re-analysing the same link costs nothing.
- **Retry once** on Gemini 503/429/500, then show the Unavailable state.

### Tailoring (T1): the no-fabrication rule

The AI is told to reword only what is already there. Its output is then treated as untrusted (`lib/tailor.js`, `lib/verify.js`):

- **Only bullets can be reworded.** Contact, education, and employer/title/date lines are fixed; an edit to one is thrown away.
- **Bullets can be reordered only under their own job or project.** Moving a bullet to another job would be a false claim, so code rebuilds the order.
- **Every changed line is compared with the original résumé.** Only real claims are flagged, not wording:
  - **Verify accuracy** (red): a number, a named tool/employer/credential, or a hard posting requirement that is not in the original résumé at all.
  - **Check** (yellow, the "Unsure" state): the term is on the résumé but not in this line, or it paraphrases a soft posting keyword, or the student marked it "I have this".
- **Cover letter**: each paragraph lists the résumé lines it draws on. It is flagged the same way, and a notice appears if it doesn't name the posting's company.
- **Unsure before writing.** If more than half the required keywords are missing, or the posting has fewer than three keywords, the résumé is still tailored but the cover letter waits: the student can mark what they really have, paste a fuller posting, or ask for a conservative letter.
- **No lock** (TM-01 interface decision). "Approve final version" shows the unresolved counts with "Review remaining" and "Approve anyway". The counts and the time from generation to approval are stored, so the "approved without reading" rate can be watched.

## Privacy (T3)

1. The browser sends the résumé to this server. The server replaces personal details with placeholders (`[NAME]`, `[EMAIL]`, ...) and stores only that version, encrypted.
2. The placeholder map goes back to the browser and lives in `localStorage`. The server never stores it.
3. Every prompt is built from the placeholder version and passes through a last scrub for emails, phone numbers and links.
4. The browser puts the details back for preview and export. The exported files are built in the browser.

The career office sees a student only after the student turns on sharing, and then sees activity (postings analysed, gaps, flag counts), never document text.

## Failure states (TM-01 Interface)

| State                    | What the user sees                                                                                                                                                |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Empty                    | Never blank: what's missing and one next action (upload, paste, generate, invite students)                                                                        |
| Error                    | A message in the panel where it happened; input kept; a way forward (other file, paste the text, add a job by hand)                                               |
| Slow                     | Step-by-step progress; "taking longer" after 15 s (keywords) or 10 s (tailoring, talking points); Cancel                                                          |
| Unavailable              | Says the AI is down and nothing was lost; Try again; "Edit my résumé by hand instead"; "Copy my inputs"; "Tell me when it's back"                                 |
| Wrong without knowing it | Source beside every keyword and every changed line; Verify accuracy badges; unresolved counter; "Report a problem"; advisor insights name the data they came from |
| Unsure                   | Keywords tagged Unsure with the reason; "Check" lines; "AI needs a quick check" card; talking points marked unsure when based on one posting                      |

## Tests and evals

```bash
npm test             # 43 tests, no real AI: privacy, upload, the no-fabrication check, storage, office tools, export, and one end-to-end run on canned AI
npm run eval         # real AI, A2 rubric: 3 runs per sample posting
npm run eval:tailor  # real AI, T1 rubric: truthful, relevant, readable, cover letter fits
```

Release gate (TM-01 3.3): ship only when both evals pass. `eval:tailor` was written with this build and has not yet been run against Gemini; run it once your key is in `.env`.

A2 model comparison, 2026-12-08, 3 runs × 4 cases:

| Model                         | Cases passed                                                                                 | Avg time |
| ----------------------------- | -------------------------------------------------------------------------------------------- | -------- |
| gemini-3.5-flash-lite         | 3/4 (dropped SQL and Tableau in 1 of 3 runs on the posting with no Required/Preferred split) | ~3.5 s   |
| **gemini-3.5-flash** (chosen) | 4/4                                                                                          | ~11 s    |

## Settings (`.env`)

| Name             | What it does                                                                    |
| ---------------- | ------------------------------------------------------------------------------- |
| `GEMINI_API_KEY` | Required for real AI                                                            |
| `GEMINI_MODEL`   | Switch models (default `gemini-3.5-flash`)                                      |
| `OFFICE_CODE`    | Career office sign-in code (default `demo-office`)                              |
| `DATA_KEY`       | Passphrase that encrypts stored data. If unset, a key is created in `data/.key` |
| `PORT`           | Default 3000                                                                    |

## Files

- `server.js`: HTTP server and API
- `lib/fetchPosting.js`: A1, link retrieval and error reasons
- `lib/extract.js`, `lib/match.js`: A2 keywords, A3 Found / Missing / Check
- `lib/resume.js`, `lib/zip.js`: T4, file to text to sections
- `lib/privacy.js`: T3, detect, mask and scrub personal details
- `lib/tailor.js`, `lib/verify.js`: T1 prompts, assembling the draft, the no-fabrication check
- `lib/store.js`: R4, encrypted records and versions
- `lib/review.js`: human review (status timeline, frozen copy, feedback checks, applying suggestions)
- `lib/office.js`: C1 insights and talking points, C5 job import
- `lib/ai.js`, `lib/mock.js`: the Gemini client, and canned output for `npm run demo` and tests
- `public/`: student page (`index.html`, `app.js`), office page (`office.html`, `office.js`), export (`lib/files.js`)
- `eval/`, `test/`, `samples/`
