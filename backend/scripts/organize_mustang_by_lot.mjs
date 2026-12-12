import fs from 'fs';
import path from 'path';
import {
  S3Client,
  ListObjectsV2Command,
  CopyObjectCommand,
  DeleteObjectsCommand
} from '@aws-sdk/client-s3';

const cfg = JSON.parse(fs.readFileSync('backend/config.json', 'utf8'));
const mus = cfg.clientProfiles?.Mustang || cfg;
const manifest = JSON.parse(fs.readFileSync('backend/manifest.json', 'utf8'));

const s3 = new S3Client({
  region: mus.s3Region || 'ap-southeast-1',
  credentials: {
    accessKeyId: mus.s3AccessKeyId,
    secretAccessKey: mus.s3SecretAccessKey
  },
  maxAttempts: 5
});

const BUCKET = 'innoscanmussgp1-s3';
const PREFIX = 'innoscanmussgp1/JournalVerificationImages/';

function normalizeLotFolderName(rawLot) {
  if (!rawLot) return 'Unassigned-Lot';
  let s = String(rawLot).trim().replace(/\s+/g, ' ');
  s = s.replace(/^lot\s+(\d+)/i, 'Lot-$1');
  s = s.replace(/^lot-/i, 'Lot-');
  s = s.replace(/[\/\\]+/g, '-');
  return s;
}

// Build Mustang ISBN -> Lot folder name & Jaguar ISBN set
const mustangIsbnToLot = new Map();
const jaguarIsbns = new Set();
for (const it of (manifest.items || [])) {
  const isbn = String(it.isbn || '').trim();
  if (!isbn) continue;
  const client = String(it.client || '').trim().toLowerCase();
  const lot = String(it.lotNumber || '').trim();
  if (client === 'mustang' || (it.reason || '').toLowerCase().includes('mustang') || (it.notes || '').toLowerCase().includes('mustang')) {
    if (!mustangIsbnToLot.has(isbn)) {
      mustangIsbnToLot.set(isbn, normalizeLotFolderName(lot));
    }
  } else if (client === 'jaguar') {
    jaguarIsbns.add(isbn);
  }
}

async function deleteBatch(keys) {
  let deleted = 0;
  let errors = 0;
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000);
    const res = await s3.send(new DeleteObjectsCommand({
      Bucket: BUCKET,
      Delete: { Objects: batch.map(Key => ({ Key })), Quiet: true }
    }));
    deleted += batch.length - (res.Errors?.length || 0);
    if (res.Errors?.length) errors += res.Errors.length;
  }
  return { deleted, errors };
}

async function runPool(items, concurrency, worker) {
  let idx = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const i = idx++;
      if (i >= items.length) break;
      await worker(items[i], i);
    }
  });
  await Promise.all(workers);
}

async function run() {
  console.log('Listing all objects under s3://' + BUCKET + '/' + PREFIX + ' ...');
  let token = undefined;
  const moves = []; // { srcKey, destKey }
  const jaguarKeysToDelete = [];
  let alreadyOrganized = 0;
  let totalScanned = 0;

  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: BUCKET,
      Prefix: PREFIX,
      ContinuationToken: token
    }));
    for (const obj of (res.Contents || [])) {
      const key = obj.Key || '';
      if (!key || key === PREFIX || key.endsWith('/')) continue;
      totalScanned++;
      const rel = key.slice(PREFIX.length);
      const parts = rel.split('/').filter(Boolean);

      // Already in <Lot>/<YYYY-MM-DD>/<ISBN>/<filename>?
      if (parts.length >= 4 && !/^\d{4}-\d{2}-\d{2}$/.test(parts[0]) && /^\d{4}-\d{2}-\d{2}$/.test(parts[1])) {
        alreadyOrganized++;
        continue;
      }

      // Currently in <YYYY-MM-DD>/<ISBN>/<filename>
      if (parts.length >= 3 && /^\d{4}-\d{2}-\d{2}$/.test(parts[0])) {
        const [dateDir, isbnDir] = parts;
        const filename = parts.slice(2).join('/');
        const base = isbnDir.replace(/(_Copy\d+|_Part\d+)+$/i, '').trim();

        const musLot = mustangIsbnToLot.get(isbnDir) || mustangIsbnToLot.get(base);
        if (musLot) {
          moves.push({
            srcKey: key,
            destKey: `${PREFIX}${musLot}/${dateDir}/${isbnDir}/${filename}`
          });
        } else if (jaguarIsbns.has(isbnDir) || jaguarIsbns.has(base)) {
          jaguarKeysToDelete.push(key);
        } else {
          moves.push({
            srcKey: key,
            destKey: `${PREFIX}Unassigned-Lot/${dateDir}/${isbnDir}/${filename}`
          });
        }
      }
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  console.log(`Scanned: ${totalScanned} | Already in Lot folders: ${alreadyOrganized} | To Move: ${moves.length} | Jaguar to Delete: ${jaguarKeysToDelete.length}`);

  // 1. Delete Jaguar Lot-159J excess objects first
  if (jaguarKeysToDelete.length > 0) {
    const delJag = await deleteBatch(jaguarKeysToDelete);
    console.log(`[Jaguar Clean] Deleted ${delJag.deleted} Jaguar objects from Mustang bucket (Errors: ${delJag.errors})`);
  }

  // 2. Copy all Mustang objects into <Lot>/<YYYY-MM-DD>/<ISBN>/<filename> with high concurrency
  const copiedSrcKeys = [];
  let copyErrors = 0;
  let doneCount = 0;
  const startMs = Date.now();

  await runPool(moves, 40, async (m) => {
    try {
      const copySource = `${BUCKET}/${m.srcKey.split('/').map(encodeURIComponent).join('/')}`;
      await s3.send(new CopyObjectCommand({
        Bucket: BUCKET,
        CopySource: copySource,
        Key: m.destKey
      }));
      copiedSrcKeys.push(m.srcKey);
    } catch (err) {
      copyErrors++;
      if (copyErrors <= 10) console.error('Copy error:', m.srcKey, err.message);
    }
    doneCount++;
    if (doneCount % 10000 === 0 || doneCount === moves.length) {
      const secs = ((Date.now() - startMs) / 1000).toFixed(1);
      console.log(`  Copied ${doneCount}/${moves.length} (${secs}s, errors: ${copyErrors})`);
    }
  });

  // 3. Delete old source keys ONLY for objects that copied successfully
  if (copiedSrcKeys.length > 0) {
    const delOld = await deleteBatch(copiedSrcKeys);
    console.log(`[Old Source Cleanup] Deleted ${delOld.deleted}/${copiedSrcKeys.length} old source objects (Errors: ${delOld.errors})`);
  }

  // 4. Clear stale local Mustang S3 cache files
  const dataDir = path.join('backend', 'data');
  if (fs.existsSync(dataDir)) {
    for (const f of fs.readdirSync(dataDir)) {
      if (f.includes('innoscanmussgp1') && f.endsWith('.json')) {
        fs.unlinkSync(path.join(dataDir, f));
        console.log(`[Cache] Removed stale cache: ${f}`);
      }
    }
  }

  console.log('DONE! Mustang S3 reorganization complete.');
}

run().catch(console.error);
