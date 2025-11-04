// rename_by_sequence_autodetect.js
// Auto-detects CSV name/email headers, then maps Canva bulk-numbered PDFs to CSV rows by sequence number.
// DRY_RUN true => only writes mapping.json and prints preview. Set DRY_RUN=false to copy files into certificates_clean/ and to_send/.

const fs = require('fs');
const path = require('path');
const csv = require('csv-parser');
const fse = require('fs-extra');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'certificates_101'); // change if folder name differs
const CSV_FILE = path.join(ROOT, 'participants CTI 101.csv'); // your CSV
const OUT = path.join(ROOT, 'certificates_clean');
const TO_SEND = path.join(ROOT, 'to_send');
const MAPPING_FILE = path.join(ROOT, 'mapping.json');

let DRY_RUN = false; // set false to perform copies
const MAX_PREVIEW = 30;

function safeName(name='') {
  return name.toString().trim()
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9 ]/gi, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

function lastNumberInString(s='') {
  const nums = s.match(/\d+/g);
  if (!nums) return null;
  return parseInt(nums[nums.length - 1], 10);
}

function findKeyByCandidates(rowObj, candidates) {
  const keys = Object.keys(rowObj);
  const lowerMap = {};
  for (const k of keys) lowerMap[k.toLowerCase().replace(/\s+/g,'')] = k;
  for (const c of candidates) {
    const ck = c.toLowerCase().replace(/\s+/g,'');
    if (ck in lowerMap) return lowerMap[ck];
  }
  return null;
}

(async function main(){
  if (!fs.existsSync(SRC)) { console.error('Source folder not found:', SRC); process.exit(1); }
  if (!fs.existsSync(CSV_FILE)) { console.error('CSV not found:', CSV_FILE); process.exit(1); }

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
  if (!participants.length) { console.error('CSV parsed to 0 rows. Check header/delimiter/encoding.'); process.exit(1); }

  // detect header keys
  const sample = participants[0];
  const nameCandidates = ['Name','Full Name','FullName','Participant Name','ParticipantName','Student Name','First Last','fullname','name'];
  const emailCandidates = ['Email','Email Address','EmailAddress','E-mail','E mail','email'];

  let nameKey = findKeyByCandidates(sample, nameCandidates);
  let emailKey = findKeyByCandidates(sample, emailCandidates);

  if (!nameKey) {
    // fallback pick first non-empty column
    const keys = Object.keys(sample);
    nameKey = keys[0];
    console.warn('Could not auto-detect "Name" header. Falling back to first column:', nameKey);
  } else {
    console.log('Detected name column:', nameKey);
  }

  if (!emailKey) {
    const keys = Object.keys(sample);
    emailKey = keys.length > 1 ? keys[1] : keys[0];
    console.warn('Could not auto-detect "Email" header. Falling back to second column:', emailKey);
  } else {
    console.log('Detected email column:', emailKey);
  }

  // read pdf files
  let pdfFiles = fs.readdirSync(SRC).filter(f => /\.pdf$/i.test(f));
  console.log('PDF files found in', path.basename(SRC)+':', pdfFiles.length);

  // build list with numeric index extracted
  const pdfList = pdfFiles.map(f => ({ file: f, num: lastNumberInString(f), base: path.basename(f, '.pdf') }));
  pdfList.sort((a,b) => {
    if (a.num === null && b.num === null) return a.file.localeCompare(b.file);
    if (a.num === null) return 1;
    if (b.num === null) return -1;
    return a.num - b.num;
  });

  // load participants mapping using detected name/email keys
  const mapping = [];
  const N = Math.min(pdfList.length, participants.length);
  for (let i=0;i<N;i++) {
    const p = participants[i];
    const name = (p[nameKey] || '').toString().trim();
    const email = (p[emailKey] || '').toString().trim();
    const pdfEntry = pdfList[i];
    const outName = (name ? safeName(name) : `participant_${i+1}`) + '.pdf';
    mapping.push({
      index: i+1,
      participantName: name,
      participantEmail: email,
      pdfFile: pdfEntry ? pdfEntry.file : null,
      pdfIndex: pdfEntry ? pdfEntry.num : null,
      outputFilename: outName
    });
  }

  const extras = { extraPDFs: [], extraParticipants: [] };
  if (pdfList.length > N) extras.extraPDFs = pdfList.slice(N).map(x=>x.file);
  if (participants.length > N) extras.extraParticipants = participants.slice(N).map(r => ({ [nameKey]: r[nameKey], [emailKey]: r[emailKey] }));

  fs.writeFileSync(MAPPING_FILE, JSON.stringify({ headerDetected: { nameKey, emailKey }, mapping, extras }, null, 2));
  console.log('Wrote', MAPPING_FILE);

  console.log(`Preview (first ${Math.min(MAX_PREVIEW,mapping.length)}):`);
  mapping.slice(0,MAX_PREVIEW).forEach(m => {
    console.log(`${m.index}. ${m.participantName || '<EMPTY>'}  <--  ${m.pdfFile || '<MISSING_PDF>'}  =>  ${m.outputFilename}`);
  });

  if (extras.extraPDFs.length) console.log('Extra PDF files not mapped:', extras.extraPDFs.length);
  if (extras.extraParticipants.length) console.log('Extra participants without PDFs:', extras.extraParticipants.length);

  if (DRY_RUN) {
    console.log('DRY_RUN=true; no files copied. If mapping looks correct, edit DRY_RUN=false and re-run to copy files into certificates_clean/ and to_send/.');
    return;
  }

  // real copy
  fse.ensureDirSync(OUT);
  fse.ensureDirSync(TO_SEND);
  const used = new Set();
  for (const m of mapping) {
    if (!m.pdfFile) { console.warn('No PDF mapped for participant', m.participantName || m.index); continue; }
    const src = path.join(SRC, m.pdfFile);
    if (!fs.existsSync(src)) { console.warn('Source missing:', src); continue; }
    let outName = m.outputFilename;
    let k = 1;
    while (used.has(outName) || fs.existsSync(path.join(OUT,outName))) {
      const base = outName.replace(/\.pdf$/i,'');
      outName = `${base}_${k}.pdf`; k++;
    }
    used.add(outName);
    fse.copyFileSync(src, path.join(OUT,outName));
    fse.copyFileSync(src, path.join(TO_SEND,outName));
    console.log('Copied:', m.pdfFile, '->', outName);
  }

  console.log('Done. Files copied to', OUT, 'and', TO_SEND);
})().catch(e => { console.error('Fatal:', e); process.exit(1); });
