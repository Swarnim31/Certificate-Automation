// rename_by_sequence.js
// Map PDFs that have numeric suffix (Canva bulk export) to CSV rows by sequence number.
// DRY_RUN = true -> write mapping.json only, no copying. Set DRY_RUN=false to copy files to certificates_clean/ and to_send/.

const fs = require('fs');
const path = require('path');
const csv = require('csv-parser');
const fse = require('fs-extra');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'certificates_101'); // source folder with Canva exports
const CSV_FILE = path.join(ROOT, 'participants CTI 101.csv'); // your CSV
const OUT = path.join(ROOT, 'certificates_clean'); // copies with sanitized names
const TO_SEND = path.join(ROOT, 'to_send'); // copies used by mailer
const MAPPING_FILE = path.join(ROOT, 'mapping.json');

let DRY_RUN = true; // keep true to preview mapping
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

async function main() {
  if (!fs.existsSync(SRC)) {
    console.error('Source folder not found:', SRC);
    process.exit(1);
  }
  if (!fs.existsSync(CSV_FILE)) {
    console.error('CSV not found:', CSV_FILE);
    process.exit(1);
  }

  // load participants in order
  const participants = [];
  await new Promise((res, rej) => {
    fs.createReadStream(CSV_FILE)
      .pipe(csv())
      .on('data', row => participants.push(row))
      .on('end', res)
      .on('error', rej);
  });
  console.log('Participants loaded:', participants.length);

  // read pdf files
  let pdfFiles = fs.readdirSync(SRC).filter(f => /\.pdf$/i.test(f));
  console.log('PDF files found in', path.basename(SRC)+':', pdfFiles.length);

  // build list with numeric index extracted
  const pdfList = pdfFiles.map(f => {
    const num = lastNumberInString(f); // last number in file name
    return { file: f, num: num, base: path.basename(f, '.pdf') };
  });

  // sort by num; if num missing, push to end (sort by filename)
  pdfList.sort((a,b) => {
    if (a.num === null && b.num === null) return a.file.localeCompare(b.file);
    if (a.num === null) return 1;
    if (b.num === null) return -1;
    return a.num - b.num;
  });

  // If pdf count != participants count, report and set minLen
  const pdfCount = pdfList.length;
  const pCount = participants.length;
  if (pdfCount !== pCount) {
    console.warn(`Warning: PDF count (${pdfCount}) != participants count (${pCount}). We will map up to min(${pdfCount},${pCount}).`);
  }
  const N = Math.min(pdfCount, pCount);

  // Build mapping array (index starts at 0; CSV row order assumed to match numeric order)
  const mapping = [];
  for (let i=0; i<N; i++){
    const p = participants[i];
    const pdfEntry = pdfList[i];
    const name = (p.Name || p.name || '').toString().trim();
    const email = (p.Email || p.email || '').toString().trim();
    const safe = safeName(name) + '.pdf';
    mapping.push({
      index: i+1,
      participantName: name,
      participantEmail: email,
      pdfFile: pdfEntry ? pdfEntry.file : null,
      pdfIndex: pdfEntry ? pdfEntry.num : null,
      outputFilename: safe
    });
  }

  // If there are extra PDFs or extra participants, list them
  const extras = { extraPDFs: [], extraParticipants: [] };
  if (pdfCount > N) extras.extraPDFs = pdfList.slice(N).map(x => x.file);
  if (pCount > N) extras.extraParticipants = participants.slice(N).map(r => ({ Name: r.Name||r.name, Email: r.Email||r.email }));

  // write mapping.json
  fs.writeFileSync(MAPPING_FILE, JSON.stringify({ mapping, extras }, null, 2));
  console.log('Wrote mapping.json (preview).');

  // preview
  console.log(`Preview (first ${Math.min(MAX_PREVIEW, mapping.length)}):`);
  mapping.slice(0, MAX_PREVIEW).forEach(m => {
    console.log(`${m.index}. ${m.participantName}  <--  ${m.pdfFile}  => ${m.outputFilename}`);
  });
  if (extras.extraPDFs.length) {
    console.log('Extra PDF files not mapped (will be left alone):', extras.extraPDFs.length);
  }
  if (extras.extraParticipants.length) {
    console.log('Extra participants without PDFs:', extras.extraParticipants.length);
  }

  if (DRY_RUN) {
    console.log('DRY_RUN=true; no files copied. Inspect mapping.json. If it looks correct, set DRY_RUN=false and re-run this script to copy into certificates_clean/ and to_send/.');
    return;
  }

  // Real run: create output folders and copy files
  fse.ensureDirSync(OUT);
  fse.ensureDirSync(TO_SEND);

  const usedOutputs = new Set();
  for (const m of mapping) {
    if (!m.pdfFile) {
      console.warn('No PDF for participant:', m.participantName);
      continue;
    }
    const src = path.join(SRC, m.pdfFile);
    if (!fs.existsSync(src)) {
      console.warn('Source PDF missing (unexpected):', src);
      continue;
    }
    // ensure unique output filename
    let outName = m.outputFilename;
    let k = 1;
    while (usedOutputs.has(outName) || fs.existsSync(path.join(OUT, outName))) {
      const base = outName.replace(/\.pdf$/i,'');
      outName = `${base}_${k}.pdf`; k++;
    }
    usedOutputs.add(outName);

    const dest1 = path.join(OUT, outName);
    const dest2 = path.join(TO_SEND, outName);
    fse.copyFileSync(src, dest1);
    fse.copyFileSync(src, dest2);
    console.log(`Copied: ${m.pdfFile} -> ${outName}`);
  }

  console.log('Done. Files copied to:', OUT, 'and', TO_SEND);
}

main().catch(e => { console.error('Fatal:', e); process.exit(1); });
