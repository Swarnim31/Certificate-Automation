// rebuild_project_structure.js
// DRY_RUN = true by default (no copying). Set DRY_RUN = false after you inspect mapping.json.

const fs = require('fs');
const path = require('path');
const csv = require('csv-parser');
const pdf = require('pdf-parse');
const fse = require('fs-extra');
const stringSim = require('string-similarity');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'certificates_101');                   // source folder with exported PDFs
const ORIGINALS = path.join(ROOT, 'originals');                    // will receive copies of originals
const CLEAN = path.join(ROOT, 'certificates_clean');               // sanitized filenames
const TO_SEND = path.join(ROOT, 'to_send');                        // final send folder
const CSV_FILE = path.join(ROOT, 'participants CTI 101.csv');      // your CSV file
const MAPPING_FILE = path.join(ROOT, 'mapping.json');
const MISSING_CSV = path.join(ROOT, 'missing.csv');

let DRY_RUN = true;            // KEEP TRUE for initial run
const TOKEN_THRESHOLD = 0.35;  // pdf text token match threshold
const FUZZY_THRESH = 0.65;     // fuzzy filename threshold

function normalize(s='') {
  return s.toString().toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g,'')
    .replace(/[^a-z0-9\s]/g,' ')
    .replace(/\s+/g,' ')
    .trim();
}
function safeName(name='') {
  return name.replace(/[^a-z0-9]/gi,'_').replace(/_+/g,'_').replace(/^_|_$/g,'');
}
function nameTokens(name='') {
  return normalize(name).split(' ').filter(t => t.length >= 2);
}
async function extractText(filePath) {
  try {
    const data = fs.readFileSync(filePath);
    const out = await pdf(data);
    return normalize(out.text || '');
  } catch (e) {
    // return empty string on parse error
    return '';
  }
}

async function main() {
  // basic checks
  if (!fs.existsSync(CSV_FILE)) { console.error('CSV not found:', CSV_FILE); process.exit(1); }
  if (!fs.existsSync(SRC)) { console.error('Source folder not found:', SRC); process.exit(1); }

  // load participants
  const participants = [];
  await new Promise((res, rej) => {
    fs.createReadStream(CSV_FILE)
      .pipe(csv())
      .on('data', r => participants.push(r))
      .on('end', res)
      .on('error', rej);
  });
  console.log('Participants loaded:', participants.length);

  // list PDFs in source
  const srcFiles = fs.readdirSync(SRC).filter(f => /\.pdf$/i.test(f))
    .map(f => ({ file: f, path: path.join(SRC,f), normBase: normalize(path.basename(f,'.pdf')) }));
  console.log('PDFs found in certificates-101:', srcFiles.length);

  // copy originals only in real mode
  if (!DRY_RUN) {
    fse.ensureDirSync(ORIGINALS);
    for (const s of srcFiles) {
      const dest = path.join(ORIGINALS, s.file);
      if (!fs.existsSync(dest)) fse.copyFileSync(s.path, dest);
    }
    console.log('Copied originals to', ORIGINALS);
  } else {
    console.log('DRY_RUN=true → originals not copied. Set DRY_RUN=false to copy.');
  }

  // decide which folder to use as originals
  const originals = fs.existsSync(ORIGINALS)
    ? fs.readdirSync(ORIGINALS).filter(f => /\.pdf$/i.test(f)).map(f => ({ file: f, path: path.join(ORIGINALS,f), normBase: normalize(path.basename(f,'.pdf')) }))
    : srcFiles;

  const pdfTextCache = {};
  const mapping = [];
  const used = new Set();

  for (const row of participants) {
    const name = (row.Name || row.name || '').toString().trim();
    const email = (row.Email || row.email || '').toString().trim();
    const tokens = nameTokens(name);
    const norm = normalize(name);
    let assigned = null;

    // 1) exact sanitized filename
    const expected = safeName(name) + '.pdf';
    const exact = originals.find(o => o.file.toLowerCase() === expected.toLowerCase() && !used.has(o.file));
    if (exact) {
      assigned = { file: exact.file, method: 'exact-filename', score: 1.0 };
      used.add(exact.file);
      mapping.push({ name, email, ...assigned });
      continue;
    }

    // 2) token match in filename (high threshold)
    let bestToken = null; let bestTokenScore = 0;
    for (const o of originals) {
      if (used.has(o.file)) continue;
      let hits = 0;
      for (const t of tokens) if (o.normBase.indexOf(t) !== -1) hits++;
      const frac = tokens.length ? hits / tokens.length : 0;
      if (frac > bestTokenScore) { bestTokenScore = frac; bestToken = o; }
    }
    if (bestToken && bestTokenScore >= 0.6) {
      assigned = { file: bestToken.file, method: 'filename-token', score: bestTokenScore };
      used.add(bestToken.file);
      mapping.push({ name, email, ...assigned });
      continue;
    }

    // 3) fuzzy filename match
    let bestF = null; let bestFScore = 0;
    for (const o of originals) {
      if (used.has(o.file)) continue;
      const sim = stringSim.compareTwoStrings(o.normBase, norm);
      if (sim > bestFScore) { bestFScore = sim; bestF = o; }
    }
    if (bestF && bestFScore >= FUZZY_THRESH) {
      assigned = { file: bestF.file, method: 'filename-fuzzy', score: bestFScore };
      used.add(bestF.file);
      mapping.push({ name, email, ...assigned });
      continue;
    }

    // 4) PDF text fallback
    let bestPdf = null; let bestPdfScore = 0;
    for (const o of originals) {
      if (used.has(o.file)) continue;
      if (!pdfTextCache[o.file]) pdfTextCache[o.file] = await extractText(o.path);
      const tnorm = pdfTextCache[o.file] || '';
      if (!tnorm) continue;
      let hits = 0;
      for (const t of tokens) if (tnorm.indexOf(t) !== -1) hits++;
      const frac = tokens.length ? hits / tokens.length : 0;
      if (frac > bestPdfScore) { bestPdfScore = frac; bestPdf = o; }
    }
    if (bestPdf && bestPdfScore >= TOKEN_THRESHOLD) {
      assigned = { file: bestPdf.file, method: 'pdf-text', score: bestPdfScore };
      used.add(bestPdf.file);
      mapping.push({ name, email, ...assigned });
      continue;
    }

    // no match
    mapping.push({ name, email, file: null, method: 'no-match', score: 0 });
  }

  // write mapping and missing CSV
  fs.writeFileSync(MAPPING_FILE, JSON.stringify(mapping, null, 2));
  const missingRows = mapping.filter(m => !m.file).map(m => ({ Name: m.name, Email: m.email }));
  const csvLines = ['Name,Email', ...missingRows.map(m => `"${m.Name.replace(/"/g,'""')}","${(m.Email||'').replace(/"/g,'""')}"`)];
  fs.writeFileSync(MISSING_CSV, csvLines.join('\n'));
  console.log('Wrote mapping.json and missing.csv — matches:', mapping.filter(m=>m.file).length, 'missing:', missingRows.length);

  if (DRY_RUN) {
    console.log('DRY_RUN=true — no files copied. Inspect mapping.json and missing.csv. When satisfied, set DRY_RUN=false and re-run to copy into certificates_clean and to_send.');
    return;
  }

  // copy matched files into CLEAN and TO_SEND
  fse.ensureDirSync(CLEAN);
  fse.ensureDirSync(TO_SEND);

  for (const m of mapping) {
    if (!m.file) continue;
    const src = fs.existsSync(path.join(ORIGINALS, m.file)) ? path.join(ORIGINALS, m.file) : path.join(SRC, m.file);
    const safe = safeName(m.name) + '.pdf';
    const destClean = path.join(CLEAN, safe);
    const destSend = path.join(TO_SEND, safe);
    if (!fs.existsSync(src)) { console.warn('Source missing for', m.file, '— skipping'); continue; }
    fse.copyFileSync(src, destClean);
    fse.copyFileSync(src, destSend);
    console.log('Copied', m.file, '→', safe);
  }

  console.log('Finished copying files to certificates_clean and to_send.');
}

main().catch(err => { console.error('Fatal error:', err); process.exit(1); });
