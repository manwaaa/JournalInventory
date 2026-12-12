import fs from 'fs';
import {
  S3Client,
  ListObjectsV2Command,
  CopyObjectCommand,
  DeleteObjectsCommand
} from '@aws-sdk/client-s3';

const cfg = JSON.parse(fs.readFileSync('backend/config.json', 'utf8'));
const mus = cfg.clientProfiles?.Mustang || cfg;

const s3 = new S3Client({
  region: mus.s3Region || 'ap-southeast-1',
  credentials: {
    accessKeyId: mus.s3AccessKeyId,
    secretAccessKey: mus.s3SecretAccessKey
  }
});

const BUCKET = 'innoscanmussgp1-s3';
const PREFIX = 'innoscanmussgp1/JournalVerificationImages/';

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

async function run() {
  const doClean = process.argv.includes('--clean');
  let token = undefined;
  let totalObjects = 0;
  const looseRootFolders = new Map();
  const datedFolders = new Map();
  const isbnToDates = new Map();
  const dateCounts = new Map();
  const strayFiles = [];

  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: BUCKET,
      Prefix: PREFIX,
      ContinuationToken: token
    }));
    for (const obj of (res.Contents || [])) {
      const key = obj.Key || '';
      if (!key || key === PREFIX || key.endsWith('/')) continue;
      totalObjects++;
      const rel = key.slice(PREFIX.length);
      const parts = rel.split('/').filter(Boolean);

      if (parts.length >= 3 && /^\d{4}-\d{2}-\d{2}$/.test(parts[0])) {
        const [dateDir, isbnDir] = parts;
        const filename = parts.slice(2).join('/');
        const full = `${dateDir}/${isbnDir}`;
        if (!datedFolders.has(full)) {
          datedFolders.set(full, []);
          dateCounts.set(dateDir, (dateCounts.get(dateDir) || 0) + 1);
        }
        datedFolders.get(full).push({
          key,
          filename,
          size: obj.Size || 0,
          lastModified: obj.LastModified ? new Date(obj.LastModified).getTime() : 0
        });
        if (!isbnToDates.has(isbnDir)) isbnToDates.set(isbnDir, new Set());
        isbnToDates.get(isbnDir).add(dateDir);
      } else if (parts.length >= 2) {
        const isbnDir = parts[0];
        const filename = parts.slice(1).join('/');
        if (!looseRootFolders.has(isbnDir)) looseRootFolders.set(isbnDir, []);
        looseRootFolders.get(isbnDir).push({
          key,
          filename,
          size: obj.Size || 0,
          lastModified: obj.LastModified ? new Date(obj.LastModified).getTime() : 0
        });
      } else {
        strayFiles.push(key);
      }
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  const crossDateDups = [];
  for (const [isbn, dates] of isbnToDates.entries()) {
    if (dates.size > 1) crossDateDups.push({ isbn, dates: Array.from(dates).sort() });
  }

  console.log(`=== MUSTANG S3 DATE FOLDER ${doClean ? 'CLEAN' : 'AUDIT'} ===`);
  console.log(`Total Objects: ${totalObjects}`);
  console.log(`Dated Folders (YYYY-MM-DD/ISBN/): ${datedFolders.size} (Unique ISBNs: ${isbnToDates.size})`);
  console.log(`Loose Root Folders: ${looseRootFolders.size}`);
  console.log(`Stray Root Files: ${strayFiles.length}`);
  console.log(`Cross-Date Duplicate ISBNs: ${crossDateDups.length}`);

  if (!doClean) return;

  // Consolidate cross-date duplicates into earliest date folder, preserving newer retaken files
  let copiedFiles = 0;
  const keysToDelete = [];

  for (const dup of crossDateDups) {
    const keepDate = dup.dates[0]; // Earliest original capture date
    const keepList = datedFolders.get(`${keepDate}/${dup.isbn}`) || [];
    const keepByName = new Map();
    for (const o of keepList) {
      keepByName.set(o.filename.toLowerCase(), o);
    }

    for (const extraDate of dup.dates.slice(1)) {
      const extraList = datedFolders.get(`${extraDate}/${dup.isbn}`) || [];
      for (const obj of extraList) {
        const existing = keepByName.get(obj.filename.toLowerCase());
        if (!existing || obj.lastModified > existing.lastModified) {
          const destKey = `${PREFIX}${keepDate}/${dup.isbn}/${obj.filename}`;
          const copySource = `${BUCKET}/${obj.key.split('/').map(encodeURIComponent).join('/')}`;
          await s3.send(new CopyObjectCommand({
            Bucket: BUCKET,
            CopySource: copySource,
            Key: destKey
          }));
          keepByName.set(obj.filename.toLowerCase(), { ...obj, key: destKey });
          copiedFiles++;
        }
        keysToDelete.push(obj.key);
      }
    }
  }

  if (keysToDelete.length > 0) {
    const res = await deleteBatch(keysToDelete);
    console.log(`[Mustang Merge] Copied ${copiedFiles} newer/missing retake files into earliest date folders; deleted ${res.deleted} duplicate objects across ${crossDateDups.length} ISBNs (Errors: ${res.errors})`);
  }
}

run().catch(console.error);
