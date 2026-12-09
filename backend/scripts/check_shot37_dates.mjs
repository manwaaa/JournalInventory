import fs from 'fs';
import path from 'path';
import { S3Client, GetBucketVersioningCommand } from '@aws-sdk/client-s3';

const receipt = JSON.parse(fs.readFileSync('backend/data/lot160j_s3_cleanup_receipt.json', 'utf8'));
const cfg = JSON.parse(fs.readFileSync('backend/config.json', 'utf8'));
const jag = cfg.clientProfiles?.Jaguar || cfg;
const storage = jag.storagePath || 'C:\\Journal_Proofs\\Jaguar';

const s3 = new S3Client({
  region: jag.s3Region || 'ap-southeast-1',
  credentials: {
    accessKeyId: jag.s3AccessKeyId,
    secretAccessKey: jag.s3SecretAccessKey
  }
});

function fmtLocal(ts) {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return null;
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

async function run() {
  try {
    const v = await s3.send(new GetBucketVersioningCommand({ Bucket: 'innoscanjagjx1-s3' }));
    console.log('S3 Bucket Versioning:', v.Status || 'Not enabled');
  } catch (e) {
    console.log('Versioning check:', e.message);
  }

  let foundLocalMeta = 0;
  let foundLocalFiles = 0;
  let matchEarliest = 0;
  const diffs = [];

  for (const act of receipt.actions) {
    const currentDate = act.kept.split('/')[2];
    const allDates = [...act.removedDates, currentDate].sort();
    const earliest = allDates[0];

    let shot3Date = null;
    const metaPath = path.join(storage, '.metadata', act.isbn + '.json');
    if (fs.existsSync(metaPath)) {
      foundLocalMeta++;
      try {
        const m = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        for (let s = 3; s <= 7; s++) {
          const ts = m.shots?.[s]?.savedAt || m.shots?.[s]?.capturedAt;
          if (ts) {
            shot3Date = fmtLocal(ts);
            break;
          }
        }
      } catch {}
    }

    if (!shot3Date) {
      const dirPath = path.join(storage, act.isbn);
      if (fs.existsSync(dirPath)) {
        foundLocalFiles++;
        const files = fs.readdirSync(dirPath).filter(f => /\.(jpg|jpeg|png)$/i.test(f) && !f.toLowerCase().includes('box'));
        if (files.length > 0) {
          const st = fs.statSync(path.join(dirPath, files[0]));
          shot3Date = fmtLocal(st.mtime || st.birthtime);
        }
      }
    }

    if (shot3Date) {
      if (shot3Date === earliest) matchEarliest++;
      else diffs.push({ isbn: act.isbn, earliest, shot3Date, currentDate, allDates });
    }
  }

  console.log('Total 189 deduplicated ISBNs');
  console.log('Found local metadata:', foundLocalMeta, '| Found local files fallback:', foundLocalFiles);
  console.log('Shot 3-7 date matches EARLIEST S3 date:', matchEarliest, '| Differs:', diffs.length);
  console.log('Sample diffs:', diffs.slice(0, 15));
  console.log('4888010349 receipt:', receipt.actions.find(a => a.isbn === '4888010349'));
}

run();
