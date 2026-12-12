import fs from 'fs';
import path from 'path';
import { S3Client, ListObjectsV2Command, GetObjectCommand } from '@aws-sdk/client-s3';

const cfg = JSON.parse(fs.readFileSync('backend/config.json', 'utf8'));
const mus = cfg.clientProfiles?.Mustang || cfg;
const s3 = new S3Client({
  region: mus.s3Region || 'ap-southeast-1',
  credentials: {
    accessKeyId: mus.s3AccessKeyId,
    secretAccessKey: mus.s3SecretAccessKey
  }
});

const RB0572_ISBNS = new Set([
  '2190399556','4759209573','4852482182','2295236407','7974029263','7947765485','7942144728',
  '2259167615','3700407329','4681218779','7969028619','2460296152','6114194380','5049243374'
]);

const BUCKET = 'innoscanmussgp1-s3';
const PREFIX = 'innoscanmussgp1/JournalVerificationImages/';

async function run() {
  // Check local Mustang storage first (instant)
  const localMus = mus.storagePath || 'C:\\Journal_Proofs\\Mustang';
  const boxesDir = path.join(localMus, '_boxes');
  if (fs.existsSync(boxesDir)) {
    const matches = fs.readdirSync(boxesDir).filter(d => d.toLowerCase().includes('0572') || d.toLowerCase().includes('572'));
    console.log('Local _boxes matches for RB-0572:', matches);
  }
  const localIsbnHits = [];
  for (const isbn of RB0572_ISBNS) {
    if (fs.existsSync(path.join(localMus, isbn))) localIsbnHits.push(isbn);
  }
  console.log('Local Mustang ISBN folders for RB-0572:', localIsbnHits);

  // Check S3 recent dates (2026-12-09, 2026-12-10, and any new root folders)
  const datesToCheck = ['2026-12-10/', '2026-12-09/', '2026-12-08/'];
  const found = new Map();
  let sampleFrontKey = null;
  let sampleBoxKey = null;

  for (const d of datesToCheck) {
    let token = undefined;
    do {
      const res = await s3.send(new ListObjectsV2Command({
        Bucket: BUCKET,
        Prefix: PREFIX + d,
        ContinuationToken: token
      }));
      for (const obj of (res.Contents || [])) {
        const key = obj.Key || '';
        const parts = key.split('/');
        const isbn = parts[3];
        const fn = (parts[4] || '').toLowerCase();
        if (RB0572_ISBNS.has(isbn)) {
          const folder = parts.slice(0, 4).join('/') + '/';
          found.set(isbn, (found.get(isbn) || 0) + 1);
          if (!sampleFrontKey && fn.includes('front')) sampleFrontKey = key;
          if (!sampleBoxKey && (fn.includes('box a') || fn.includes('box_a'))) sampleBoxKey = key;
        }
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
  }

  console.log(`S3 hits for RB-0572 (out of 14): ${found.size}`);
  if (found.size > 0) console.log('Found ISBNs & file counts:', Object.fromEntries(found));

  const outDir = path.resolve('C:/Users/2PH3776/.gemini/antigravity/brain/90b309ef-3417-43a7-924d-86b7b1cba3b8/scratch');
  fs.mkdirSync(outDir, { recursive: true });

  for (const [label, key] of [['front', sampleFrontKey], ['boxA', sampleBoxKey]]) {
    if (!key) continue;
    const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    const chunks = [];
    for await (const c of res.Body) chunks.push(c);
    const outPath = path.join(outDir, `rb0572_${label}.jpg`);
    fs.writeFileSync(outPath, Buffer.concat(chunks));
    console.log(`Saved ${label} sample from ${key} -> ${outPath}`);
  }
}

run().catch(console.error);
