// Export (journey step 9): build the résumé and cover letter as DOCX or PDF.
// This runs in the browser, after the student's real contact details have been
// put back in place of the placeholders, so the finished files never pass
// through the server. No libraries: a .docx is a ZIP of XML, and the PDF uses
// the built-in Helvetica fonts.
//
// A document is a list of blocks:
//   { type: "name" | "contact" | "heading" | "line" | "bullet" | "para" | "space", text }

const enc = new TextEncoder();

// ---------- ZIP (stored, no compression) ----------

let crcTable;
export function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function zipStore(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = enc.encode(name);
    const data = typeof content === "string" ? enc.encode(content) : content;
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true);
    local.setUint16(8, 0, true); local.setUint16(10, 0, true); local.setUint16(12, 0x21, true);
    local.setUint32(14, crc, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true); local.setUint16(28, 0, true);
    parts.push(new Uint8Array(local.buffer), nameBytes, data);

    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true); cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, 0, true); cd.setUint16(12, 0, true); cd.setUint16(14, 0x21, true);
    cd.setUint32(16, crc, true); cd.setUint32(20, data.length, true); cd.setUint32(24, data.length, true);
    cd.setUint16(28, nameBytes.length, true); cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return concat([...parts, ...central, new Uint8Array(end.buffer)]);
}

function concat(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}

// ---------- DOCX ----------

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function run(text, { bold = false, size = 21 } = {}) {
  return `<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>${bold ? "<w:b/>" : ""}<w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr><w:t xml:space="preserve">${xml(text)}</w:t></w:r>`;
}
function para(inner, { align, before = 0, after = 0, indent, border } = {}) {
  return `<w:p><w:pPr>${border ? '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="444444"/></w:pBdr>' : ""}<w:spacing w:before="${before}" w:after="${after}" w:line="259" w:lineRule="auto"/>${indent ? `<w:ind w:left="${indent}" w:hanging="${indent}"/>` : ""}${align ? `<w:jc w:val="${align}"/>` : ""}</w:pPr>${inner}</w:p>`;
}

export function buildDocx(blocks) {
  const body = blocks.map((b) => {
    switch (b.type) {
      case "name": return para(run(b.text, { bold: true, size: 34 }), { align: "center", after: 40 });
      case "contact": return para(run(b.text, { size: 20 }), { align: "center", after: 40 });
      case "heading": return para(run(b.text.toUpperCase(), { bold: true, size: 22 }), { before: 200, after: 60, border: true });
      case "bullet": return para(run("•\t" + b.text), { indent: 284, after: 20 });
      case "para": return para(run(b.text, { size: 22 }), { after: 200 });
      case "space": return para("", { after: 80 });
      default: return para(run(b.text, { bold: Boolean(b.bold) }), { after: 20 });
    }
  }).join("");
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  return zipStore([
    ["[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ["_rels/.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ["word/document.xml", document],
  ]);
}

// ---------- PDF ----------

// Helvetica advance widths for characters 32 to 126 (per 1000 units).
const W = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
  667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333,
  556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
// Characters outside Latin-1 that WinAnsi can still show.
const WIN = { "•": 0x95, "–": 0x96, "—": 0x97, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "…": 0x85, "€": 0x80, "™": 0x99, "●": 0x95, "▪": 0x95 };

function toWinAnsi(text) {
  const out = [];
  for (const ch of String(text).normalize("NFC")) {
    const code = ch.codePointAt(0);
    if (WIN[ch]) out.push(WIN[ch]);
    else if (code === 9) out.push(32);
    else if (code >= 32 && code <= 126) out.push(code);
    else if (code >= 0xa0 && code <= 0xff) out.push(code);
    else out.push(63); // "?"
  }
  return out;
}
const widthOf = (codes, size, bold) => codes.reduce((n, c) => n + (c >= 32 && c <= 126 ? W[c - 32] : c === 0x95 ? 350 : 556), 0) * (bold ? 1.08 : 1) * size / 1000;
const pdfString = (codes) => "(" + codes.map((c) => (c === 40 || c === 41 || c === 92 ? "\\" + String.fromCharCode(c) : String.fromCharCode(c))).join("") + ")";

function wrap(text, size, bold, maxWidth) {
  const lines = [];
  let line = [];
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    const candidate = [...line, word];
    if (line.length && widthOf(toWinAnsi(candidate.join(" ")), size, bold) > maxWidth) { lines.push(line.join(" ")); line = [word]; }
    else line = candidate;
  }
  if (line.length) lines.push(line.join(" "));
  return lines.length ? lines : [""];
}

export function buildPdf(blocks) {
  const PW = 612, PH = 792, M = 58, CW = PW - 2 * M;
  const pages = [[]];
  let y = PH - M;
  const need = (h) => { if (y - h < M) { pages.push([]); y = PH - M; } };
  const text = (str, x, size, bold) => pages.at(-1).push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td ${pdfString(toWinAnsi(str))} Tj ET`);
  const write = (str, { size = 10.5, bold = false, align = "left", indent = 0, lead = 1.32, after = 2 } = {}) => {
    for (const ln of wrap(str, size, bold, CW - indent)) {
      need(size * lead);
      y -= size * lead;
      const w = widthOf(toWinAnsi(ln), size, bold);
      text(ln, align === "center" ? M + (CW - w) / 2 : M + indent, size, bold);
    }
    y -= after;
  };

  for (const b of blocks) {
    switch (b.type) {
      case "name": write(b.text, { size: 18, bold: true, align: "center", after: 3 }); break;
      case "contact": write(b.text, { size: 10, align: "center", after: 2 }); break;
      case "heading":
        y -= 9; need(26);
        write(b.text.toUpperCase(), { size: 11, bold: true, after: 3 });
        pages.at(-1).push(`0.5 w 0.27 G ${M} ${y.toFixed(2)} m ${PW - M} ${y.toFixed(2)} l S`);
        y -= 3;
        break;
      case "bullet": {
        const lines = wrap(b.text, 10.5, false, CW - 14);
        lines.forEach((ln, i) => {
          need(10.5 * 1.32); y -= 10.5 * 1.32;
          if (i === 0) text("•", M + 2, 10.5, false);
          text(ln, M + 14, 10.5, false);
        });
        y -= 2;
        break;
      }
      case "para": write(b.text, { size: 11, lead: 1.42, after: 11 }); break;
      case "space": y -= 8; break;
      default: write(b.text, { bold: Boolean(b.bold) });
    }
  }

  // Objects: 1 catalog, 2 pages, 3 Helvetica, 4 Helvetica-Bold, then a page and a content stream per page.
  const objects = [null, null, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"];
  const kids = [];
  for (const ops of pages) {
    const stream = ops.join("\n");
    const pageNo = objects.length + 1;
    kids.push(`${pageNo} 0 R`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageNo + 1} 0 R >>`);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pages.length} >>`;

  let out = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const offsets = [];
  objects.forEach((obj, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${obj}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xff; // every char above is a single byte
  return bytes;
}

// ---------- word-level diff (for highlighting what the AI changed) ----------

// Returns the words of `after`, each marked added (not in `before`) or kept.
export function diffWords(before, after) {
  const a = String(before).split(/\s+/).filter(Boolean);
  const b = String(after).split(/\s+/).filter(Boolean);
  const key = (w) => w.toLowerCase().replace(/[.,;:]+$/, "");
  const dp = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i][j] = key(a[i]) === key(b[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (j < b.length) {
    if (i < a.length && key(a[i]) === key(b[j])) { out.push({ text: b[j], added: false }); i++; j++; }
    else if (i < a.length && dp[i + 1][j] >= dp[i][j + 1]) i++;
    else { out.push({ text: b[j], added: true }); j++; }
  }
  return out;
}
