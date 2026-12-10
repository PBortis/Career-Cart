// T4: résumé upload.
// Turns a PDF, a DOCX or pasted text into editable sections (Education,
// Experience, Projects, Skills...) for the student to confirm. Nothing here
// calls the AI.

import { listZip, readZipEntry } from './zip.js';

export const MAX_FILE_BYTES = 10 * 1024 * 1024; // T4: under 10 MB
export const MAX_WORDS = 1500; // TM-01 constraint: cap résumé and posting inputs

export const wordCount = (s) => (s || '').split(/\s+/).filter(Boolean).length;

export class UploadError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

// ---------- file -> text ----------

export async function fileToText(filename, buf) {
  if (buf.length > MAX_FILE_BYTES) {
    throw new UploadError(
      'too_large',
      'That file is over 10 MB. Upload a smaller PDF or Word file, or paste the text.',
    );
  }
  const ext = (filename || '').toLowerCase().split('.').pop();
  const isPdf = buf.subarray(0, 5).toString('latin1') === '%PDF-';
  const isZip = buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;

  if (isPdf) return pdfToText(buf);
  if (isZip) return docxToText(buf);
  if (ext === 'txt' || ext === 'md') return buf.toString('utf8');
  if (ext === 'doc') {
    throw new UploadError(
      'old_doc',
      "Old .doc files can't be read. Save it as .docx or PDF and upload again, or paste the text.",
    );
  }
  throw new UploadError(
    'bad_type',
    `${filename || 'That file'} isn't a PDF or Word (.docx) file. Upload one of those, or paste the text.`,
  );
}

async function pdfToText(buf) {
  let text;
  try {
    const { extractText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    const out = await extractText(pdf, { mergePages: false });
    text = (Array.isArray(out.text) ? out.text : [out.text]).join('\n');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') {
      throw new UploadError(
        'no_pdf_reader',
        "PDF reading isn't installed on this server (run npm install). Upload a .docx or paste the text for now.",
      );
    }
    throw new UploadError(
      'bad_pdf',
      "We couldn't open that PDF. It may be damaged or password-protected. Try a .docx, or paste the text.",
    );
  }
  if (wordCount(text) < 20) {
    throw new UploadError(
      'scanned',
      'This PDF looks like a scanned image, so there is no text to read. Upload a text-based file or paste the text by hand.',
    );
  }
  return text;
}

const xmlDecode = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');

export function docxXmlToText(xml) {
  const body = xml.slice(xml.indexOf('<w:body'));
  const paragraphs = body.split(/<\/w:p>/);
  const lines = [];
  for (const p of paragraphs) {
    const isList = /<w:numPr>/.test(p);
    let line = '';
    for (const m of p.matchAll(
      /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\s*\/>|<w:cr\/>/g,
    )) {
      if (m[1] !== undefined) line += xmlDecode(m[1]);
      else if (m[0].startsWith('<w:tab')) line += '\t';
      else line += '\n';
    }
    if (line.trim()) lines.push((isList && !/^\s*[•\-–*▪◦●]/.test(line) ? '• ' : '') + line);
    else lines.push('');
  }
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function docxToText(buf) {
  let xml;
  try {
    const entry = listZip(buf).find((e) => e.name === 'word/document.xml');
    if (!entry) throw new Error('not_docx');
    xml = readZipEntry(buf, entry).toString('utf8');
  } catch {
    throw new UploadError(
      'bad_docx',
      "We couldn't read that file as a Word document. Upload a .docx or PDF, or paste the text.",
    );
  }
  const text = docxXmlToText(xml);
  if (wordCount(text) < 20) {
    throw new UploadError(
      'empty_docx',
      "That Word file has almost no text in it. Check it's the right file, or paste the text.",
    );
  }
  return text;
}

// ---------- text -> sections ----------

const HEADINGS = [
  ['education', /^(education|academics?|academic background|education (and|&) (honors|awards))$/],
  [
    'experience',
    /^((work|professional|relevant|research|internship|industry|additional|other)? ?experience|employment( history)?|work history|internships?)$/,
  ],
  [
    'projects',
    /^((academic|selected|personal|technical|class|course|relevant|research)? ?projects?)$/,
  ],
  [
    'skills',
    /^((technical|core|key|relevant|additional|computer|language)? ?skills?( (and|&) (interests|tools|languages|certifications))?|technologies|core competencies|tools|languages)$/,
  ],
  [
    'leadership',
    /^(leadership|activities|extracurriculars?|extracurricular activities|campus (involvement|leadership)|leadership (and|&) (activities|involvement)|activities (and|&) leadership|volunteer(ing)?( experience)?|community (service|involvement)|involvement)$/,
  ],
  ['summary', /^(summary|objective|profile|professional summary|career objective|about( me)?)$/],
  [
    'awards',
    /^(honors|awards|honors (and|&) awards|awards (and|&) honors|certifications?|licenses?( (and|&) certifications?)?|publications?|achievements)$/,
  ],
];

const TITLES = {
  header: 'Contact',
  education: 'Education',
  experience: 'Experience',
  projects: 'Projects',
  skills: 'Skills',
  leadership: 'Leadership & Activities',
  summary: 'Summary',
  awards: 'Honors & Certifications',
  other: 'Other',
};

export function headingKind(line) {
  const t = line.trim();
  if (!t || t.length > 45 || /^[•\-–*▪◦●]/.test(t)) return null;
  const norm = t
    .toLowerCase()
    .replace(/[^a-z& ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm || norm.split(' ').length > 5) return null;
  for (const [kind, re] of HEADINGS) if (re.test(norm)) return kind;
  return null;
}

export function kindOfTitle(title) {
  return (
    headingKind(title || '') ||
    ((title || '').trim().toLowerCase() === 'contact' ? 'header' : 'other')
  );
}

// Split raw résumé text into sections. Text before the first heading is the
// contact header. If no headings are found, everything lands in one section and
// a warning asks the student to check it.
export function sectionize(text) {
  const lines = (text || '').replace(/\r/g, '').replace(/ /g, ' ').split('\n');
  const sections = [{ kind: 'header', title: TITLES.header, lines: [] }];
  for (const raw of lines) {
    const kind = headingKind(raw);
    if (kind) sections.push({ kind, title: raw.trim().replace(/[:\s]+$/, ''), lines: [] });
    else sections.at(-1).lines.push(raw);
  }
  const out = sections
    .map((s) => ({
      kind: s.kind,
      title: s.kind === 'header' ? TITLES.header : tidyTitle(s.title, s.kind),
      text: s.lines
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim(),
    }))
    .filter((s) => s.text);
  const warnings = [];
  if (out.length <= 1) {
    if (out[0]) {
      out[0].kind = 'other';
      out[0].title = 'Résumé';
    }
    warnings.push(
      "We couldn't find section headings like Education or Experience, so everything is in one block. Add headings or split it by hand below.",
    );
  }
  if (
    /\S {4,}\S/.test(text || '') &&
    out.some((s) => s.text.split('\n').some((l) => (l.match(/\S {4,}\S/g) || []).length >= 2))
  ) {
    warnings.push(
      'This résumé may use two columns. Check the lines below are in the right order.',
    );
  }
  return { sections: out, warnings };
}

function tidyTitle(title, kind) {
  if (!title) return TITLES[kind];
  return title === title.toUpperCase()
    ? title.charAt(0) +
        title
          .slice(1)
          .toLowerCase()
          .replace(/\b(and|&) (\w)/g, (m, a, b) => `${a} ${b.toUpperCase()}`)
    : title;
}

const BULLET = /^\s*(?:[•▪◦●■‣⁃*–-]|•|o(?=\s{2,}))\s+/;

// Sections as the student confirmed them -> stored lines with stable ids.
// A wrapped bullet (PDF text often breaks long bullets across lines) is joined
// back onto the bullet it continues.
export function buildLines(sections) {
  return sections
    .filter((s) => (s.text || '').trim())
    .map((s, si) => {
      const kind = s.kind && TITLES[s.kind] ? s.kind : kindOfTitle(s.title);
      const merged = [];
      for (const raw of s.text.replace(/\r/g, '').split('\n')) {
        const t = raw.replace(/\t/g, '  ').trimEnd();
        if (!t.trim()) {
          merged.push(null);
          continue;
        }
        const prev = merged.at(-1);
        const isBullet = BULLET.test(t);
        if (
          !isBullet &&
          prev &&
          prev.bullet &&
          /^\s*[a-z(]/.test(t) &&
          !/[.!?]$/.test(prev.text)
        ) {
          prev.text += ` ${t.trim()}`; // continuation of the bullet above
          continue;
        }
        merged.push({
          text: isBullet ? t.replace(BULLET, '').trim() : t.trim(),
          bullet: isBullet,
        });
      }
      const lines = merged.filter(Boolean).map((l, li) => ({ id: `s${si}l${li}`, ...l }));
      return { id: `s${si}`, kind, title: (s.title || TITLES[kind]).trim(), lines };
    });
}

export const sectionsToText = (sections) =>
  sections
    .map(
      (s) => `${s.title}\n${s.lines.map((l) => (l.bullet ? `• ${l.text}` : l.text)).join('\n')}`,
    )
    .join('\n\n');

// Which lines may the AI reword? Never the contact header or education.
// In a section with bullets, only the bullets (the other lines are employer,
// title and date lines). In a section without bullets, every line.
export function isEditable(section, line) {
  if (section.kind === 'header' || section.kind === 'education') return false;
  return section.lines.some((l) => l.bullet) ? line.bullet : true;
}
