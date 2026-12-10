// R4: secure storage and version history.
// Each student's record is one file, encrypted with AES-256-GCM. The file name
// is derived from the student's access token, so a record can only be opened by
// presenting that token: a request with any other token is denied. Résumé text
// is stored with placeholders in place of personal details (see privacy.js).
// Saving a résumé or a draft keeps the previous versions.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  renameSync,
  chmodSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const dataDir = () => process.env.DATA_DIR || join(ROOT, 'data');
const MAX_VERSIONS = 20;

let cachedKey = null;
let cachedKeyDir = null;
function key() {
  const dir = dataDir();
  if (cachedKey && cachedKeyDir === dir) return cachedKey;
  mkdirSync(join(dir, 'students'), { recursive: true });
  if (process.env.DATA_KEY) {
    cachedKey = createHash('sha256').update(process.env.DATA_KEY).digest(); // any passphrase -> 32 bytes
  } else {
    const file = join(dir, '.key');
    if (!existsSync(file)) {
      writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
      try {
        chmodSync(file, 0o600);
      } catch {
        /* Windows */
      }
    }
    cachedKey = Buffer.from(readFileSync(file, 'utf8').trim(), 'hex');
  }
  cachedKeyDir = dir;
  return cachedKey;
}

export function encrypt(obj) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function decrypt(buf) {
  const decipher = createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8'),
  );
}

function readFile(file) {
  return existsSync(file) ? decrypt(readFileSync(file)) : null;
}
function writeFile(file, obj) {
  key(); // makes sure the folders exist
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, encrypt(obj), { mode: 0o600 });
  renameSync(tmp, file);
}

// One writer at a time per file, so two quick saves can't overwrite each other.
const queues = new Map();
function locked(file, fn) {
  const run = (queues.get(file) || Promise.resolve()).then(fn, fn);
  queues.set(
    file,
    run.catch(() => {}),
  );
  return run;
}

const sha = (s) => createHash('sha256').update(s).digest('hex');
const studentFile = (token) => join(dataDir(), 'students', `${sha(`cc:${token}`)}.enc`);
const officeFile = () => join(dataDir(), 'office.enc');
export const newId = (n = 8) => randomBytes(n).toString('hex');

// ---------- students ----------

export function createStudent() {
  const token = randomBytes(24).toString('base64url');
  const student = {
    id: newId(6),
    createdAt: new Date().toISOString(),
    consent: { shared: false },
    resume: null,
    resumeVersions: [],
    applications: {},
  };
  writeFile(studentFile(token), student);
  return { token, student };
}

export function getStudent(token) {
  if (!token || typeof token !== 'string' || token.length > 200) return null;
  try {
    return readFile(studentFile(token));
  } catch {
    return null;
  }
}

// fn receives the student record and may change it; the result of fn is returned.
export function updateStudent(token, fn) {
  const file = studentFile(token);
  return locked(file, async () => {
    const student = readFile(file);
    if (!student) throw new Error('no_student');
    const result = await fn(student);
    student.updatedAt = new Date().toISOString();
    writeFile(file, student);
    return result;
  });
}

export function listStudents() {
  const dir = join(dataDir(), 'students');
  key();
  const out = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.enc')) continue;
    try {
      out.push(decrypt(readFileSync(join(dir, name))));
    } catch {
      /* unreadable file: skip */
    }
  }
  return out;
}

// Used by the career office, which never holds a student's token: find the record by its id.
// Takes the same per-file lock as updateStudent, so a reviewer and a student can't overwrite each other.
function fileOfStudent(id) {
  const dir = join(dataDir(), 'students');
  key();
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.enc')) continue;
    try {
      if (decrypt(readFileSync(join(dir, name))).id === id) return join(dir, name);
    } catch {
      /* skip */
    }
  }
  return null;
}

// Added for human review part
export function updateStudentById(id, fn) {
  const file = fileOfStudent(id);
  if (!file) return Promise.reject(new Error('no_student'));
  return locked(file, async () => {
    const student = readFile(file);
    if (!student) throw new Error('no_student');
    const result = await fn(student);
    student.updatedAt = new Date().toISOString();
    writeFile(file, student);
    return result;
  });
}

// Keep the previous version whenever something is saved (R4).
export function pushVersion(list, item) {
  list.push(item);
  while (list.length > MAX_VERSIONS) list.shift();
}

// ---------- career office ----------

const emptyOffice = () => ({ roster: [], jobs: [], reports: [], talkingPoints: {} });

export function getOffice() {
  try {
    return { ...emptyOffice(), ...(readFile(officeFile()) || {}) };
  } catch {
    return emptyOffice();
  }
}

export function updateOffice(fn) {
  const file = officeFile();
  return locked(file, async () => {
    const office = getOffice();
    const result = await fn(office);
    writeFile(file, office);
    return result;
  });
}
