/**
 * send_gmail.js
 * Usage:
 *   node send_gmail.js                 -> default mode "missing"
 *   node send_gmail.js --mode=all
 *   node send_gmail.js --mode=force
 *
 * Edit the CONFIG block below before running:
 *  - CERT_DIR: folder that contains the final renamed PDFs (to_send/)
 *  - CSV_FILE: path to your participants CSV (participants CTI 101.csv)
 *  - GMAIL_USER: your Gmail address
 *  - APP_PASSWORD: your 16-char app password (keep private)
 *  - DRY_RUN: set true to preview (no sends), false to send for real
 *  - DELAY_MS: wait between sends (ms). Use 2000-3000 for safety.
 */

const fs = require('fs');
const path = require('path');
const csv = require('csv-parser');
const nodemailer = require('nodemailer');

/////////////////////////////////////////////////
// ======== CONFIG - EDIT THESE LINES ========
const CERT_DIR = path.join(__dirname, 'to_send');                 // final folder with renamed PDFs
const CSV_FILE = path.join(__dirname, 'participants CTI 101.csv'); // CSV file (header row expected)
const GMAIL_USER = 'swarnimsham@gmail.com';            // <-- set your Gmail here
const APP_PASSWORD = 'bckm aluo jygb zxjl'; // <-- set your app password here (DO NOT SHARE)
let DRY_RUN = false;      // true = preview only, false = actually send
const DELAY_MS = 2000;   // 2000 ms (2s) between emails (increase if you want slower)
const RETRY_LIMIT = 3;   // retry attempts for transient failures
/////////////////////////////////////////////////

// CLI mode: missing | all | force
const args = process.argv.slice(2);
let MODE = 'missing';
for (const a of args) if (a.startsWith('--mode=')) MODE = a.split('=')[1].toLowerCase();
if (!['missing','all','force'].includes(MODE)) {
  console.error('Invalid mode. Use --mode=missing|all|force');
  process.exit(1);
}

// helper: read CSV and auto-detect name/email keys
async function readParticipants(csvPath) {
  return new Promise((res, rej) => {
    const rows = [];
    fs.createReadStream(csvPath)
      .pipe(csv())
      .on('data', r => rows.push(r))
      .on('end', () => res(rows))
      .on('error', rej);
  });
}

function detectKeys(sample) {
  // common candidates (lowered & spaces removed)
  const nameCandidates = ['name','fullname','participantname','full name','full_name','studentname'];
  const emailCandidates = ['email','emailaddress','e-mail','e mail','email_id','emailid','e-mailaddress'];
  const keys = Object.keys(sample);
  const mapLower = {};
  keys.forEach(k => mapLower[k.toLowerCase().replace(/\s+/g,'')] = k);
  let nameKey = null, emailKey = null;
  for (const c of nameCandidates) {
    if (mapLower[c]) { nameKey = mapLower[c]; break; }
  }
  for (const c of emailCandidates) {
    if (mapLower[c]) { emailKey = mapLower[c]; break; }
  }
  if (!nameKey) nameKey = keys[0];
  if (!emailKey) emailKey = keys.length>1 ? keys[1] : keys[0];
  return { nameKey, emailKey };
}

function safeFilename(name) {
  return name.toString().trim()
    .replace(/\s+/g,' ')
    .replace(/[^a-z0-9 ]/ig, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

function sleep(ms){ return new Promise(r => setTimeout(r, ms)); }

async function sendSingleWithRetries(transporter, mailOptions) {
  let attempt = 0;
  while (attempt < RETRY_LIMIT) {
    try {
      await transporter.sendMail(mailOptions);
      return { ok: true };
    } catch (err) {
      attempt++;
      const msg = (err && (err.message || err.toString())) || 'Unknown';
      console.warn(`Send attempt ${attempt} failed: ${msg}`);
      if (attempt >= RETRY_LIMIT) return { ok: false, error: msg };
      await sleep(1000 * attempt);
    }
  }
}

(async function main(){
  try {
    if (!fs.existsSync(CSV_FILE)) throw new Error(`CSV file not found: ${CSV_FILE}`);
    if (!fs.existsSync(CERT_DIR)) throw new Error(`Certificates folder not found: ${CERT_DIR}`);

    const participants = await readParticipants(CSV_FILE);
    if (!participants.length) throw new Error('No rows found in CSV (after header). Check file.');

    // detect name/email headers
    const { nameKey, emailKey } = detectKeys(participants[0]);
    console.log('Detected CSV columns -> Name:', nameKey, ', Email:', emailKey);

    // build participant list
    const list = participants.map((r, idx) => {
      const name = (r[nameKey] || '').toString().trim();
      const email = (r[emailKey] || '').toString().trim();
      return { idx: idx+1, name, email };
    }).filter(p => p.email);

    console.log('Participants to process:', list.length);

    // load existing sent log
    const SENT_LOG = path.join(__dirname, 'sent_log.json');
    const sentArr = fs.existsSync(SENT_LOG) ? JSON.parse(fs.readFileSync(SENT_LOG)) : [];
    let sentSet = new Set(sentArr.map(s => (s.email || '').toLowerCase()));

    if (MODE === 'force') {
      // reset log to re-send to everyone
      console.log('Force mode: clearing sent log (will resend everyone).');
      if (fs.existsSync(SENT_LOG)) fs.unlinkSync(SENT_LOG);
      sentSet = new Set();
    }

    // prepare list to send based on MODE
    const pdfFiles = fs.readdirSync(CERT_DIR).filter(f => /\.pdf$/i.test(f));
    // map of filename lowercased for quick lookup
    const pdfSet = new Set(pdfFiles.map(x => x.toLowerCase()));

    const toSend = [];
    for (const p of list) {
      const safe = safeFilename(p.name) + '.pdf';
      const safeLc = safe.toLowerCase();
      const filepath = path.join(CERT_DIR, safe);
      // skip if already sent in missing mode
      if (MODE === 'missing' && sentSet.has((p.email||'').toLowerCase())) continue;
      // in all/force, attempt even if in sent (force already cleared)
      if (!pdfSet.has(safeLc)) {
        toSend.push({ ...p, file: null, expectedFilename: safe });
      } else {
        toSend.push({ ...p, file: safe, expectedFilename: safe });
      }
    }

    console.log(`Will attempt to send to ${toSend.length} recipients (mode=${MODE}, DRY_RUN=${DRY_RUN})`);

    // show a quick preview for the first 12
    console.log('Preview (first 12):');
    toSend.slice(0,12).forEach((t,i) => {
      console.log(`${i+1}. ${t.name || '<NO NAME>'}  -> ${t.expectedFilename}  (email: ${t.email}) ${t.file ? '' : ' [MISSING FILE]'}`);
    });

    // if dry run: list missing and exit
    const missingFiles = toSend.filter(x => !x.file);
    if (DRY_RUN) {
      if (missingFiles.length) {
        console.warn(`DRY_RUN: ${missingFiles.length} participants missing files. Fix filenames in ${CERT_DIR} before sending.`);
        // print up to 15 missing entries
        missingFiles.slice(0,15).forEach(m => console.warn(`Missing for: ${m.name} -> expected: ${m.expectedFilename}`));
      } else {
        console.log('DRY_RUN: all files present for listed participants. No messages were sent.');
      }
      console.log('Exit because DRY_RUN=true. Set DRY_RUN=false to actually send.');
      process.exit(0);
    }

    // create transporter
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: GMAIL_USER, pass: APP_PASSWORD }
    });

    // Subject + body templates (edit if needed)
    const SUBJECT = 'Your Certificate — GDGoC SKNCOE CTI 101 Workshop';
    function plainTextBody(name) {
      return `Dear ${name},

Congratulations and thank you for participating in the GDGoC SKNCOE CTI 101 Workshop.

Please find your certificate attached.

Best regards,
GDGoC SKNCOE`;
    }
    function htmlBody(name) {
      return `<p>Dear ${name},</p>
<p>Congratulations and thank you for participating in the GDGoC SKNCOE CTI 101 Workshop.</p>
<p>Please find your certificate attached.</p>
<p>Best regards,<br/>GDGoC SKNCOE</p>`;
    }

    // send loop
    const failed = [];
    let sentNow = 0;
    let processed = 0;
    for (const t of toSend) {
      processed++;
      if (!t.file) {
        console.warn(`Skipping ${t.email} — certificate not found: expected ${t.expectedFilename}`);
        failed.push({ name: t.name, email: t.email, reason: 'file-missing', expected: t.expectedFilename });
        continue;
      }

      const filepath = path.join(CERT_DIR, t.file);
      if (!fs.existsSync(filepath)) {
        console.warn(`Skipping ${t.email} — file not found on disk: ${filepath}`);
        failed.push({ name: t.name, email: t.email, reason: 'file-missing-disk', file: filepath });
        continue;
      }

      // build mail
      const mailOptions = {
        from: `"GDGoC SKNCOE" <${GMAIL_USER}>`,
        to: t.email,
        subject: SUBJECT,
        text: plainTextBody(t.name || 'Participant'),
        html: htmlBody(t.name || 'Participant'),
        attachments: [{ filename: t.file, path: filepath }]
      };

      console.log(`Sending (${processed}/${toSend.length}): ${t.email} -> ${t.file}`);
      const res = await sendSingleWithRetries(transporter, mailOptions);
      if (res.ok) {
        console.log(`✅ Sent to ${t.email}`);
        sentArr.push({ name: t.name, email: t.email, time: new Date().toISOString() });
        fs.writeFileSync(SENT_LOG, JSON.stringify(sentArr, null, 2));
        sentNow++;
      } else {
        console.error(`❌ Failed to send to ${t.email}: ${res.error}`);
        failed.push({ name: t.name, email: t.email, reason: 'send-failed', error: res.error });
        // do not add to sent log
      }

      // throttle
      await sleep(DELAY_MS);
    }

    // write failed_send.json if failures
    if (failed.length) {
      fs.writeFileSync(path.join(__dirname, 'failed_send.json'), JSON.stringify(failed, null, 2));
      console.log(`Wrote failed_send.json with ${failed.length} entries.`);
    }

    console.log('--- Summary ---');
    console.log('Total attempted:', toSend.length);
    console.log('Sent in this run:', sentNow);
    console.log('Total logged as sent now:', (fs.existsSync(SENT_LOG) ? JSON.parse(fs.readFileSync(SENT_LOG)).length : 0));
    if (failed.length) console.log('Failed attempts:', failed.length);

  } catch (err) {
    console.error('Fatal error:', err && err.message ? err.message : err);
    process.exit(1);
  }
})();
