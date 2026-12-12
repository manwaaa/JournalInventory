import fs from 'fs';
import path from 'path';
import {
  S3Client,
  ListObjectsV2Command,
  CopyObjectCommand,
  DeleteObjectsCommand
} from '@aws-sdk/client-s3';

const cfg = JSON.parse(fs.readFileSync('backend/config.json', 'utf8'));
const jag = cfg.clientProfiles?.Jaguar || cfg;
const manifest = JSON.parse(fs.readFileSync('backend/manifest.json', 'utf8'));

const s3 = new S3Client({
  region: jag.s3Region || 'ap-southeast-1',
  credentials: {
    accessKeyId: jag.s3AccessKeyId,
    secretAccessKey: jag.s3SecretAccessKey
  }
});

const BUCKET = 'innoscanjagjx1-s3';
const PREFIX = 'Phase-09/Lot-160J/';

// Build strict set of official Lot-160J ISBNs from manifest
const lot160jIsbns = new Set();
const otherLotMap = new Map(); // isbn -> client | lot
for (const it of (manifest.items || [])) {
  const isbn = String(it.isbn || '').trim();
  if (!isbn) continue;
  const lot = String(it.lotNumber || '').trim();
  const client = String(it.client || '').trim();
  if (client.toLowerCase() === 'jaguar' && /160\s*j/i.test(lot)) {
    lot160jIsbns.add(isbn);
  } else {
    if (!otherLotMap.has(isbn)) otherLotMap.set(isbn, `${client} | ${lot}`);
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

async function run() {
  const doClean = process.argv.includes('--clean');
  console.log(`Official Lot-160J manifest ISBNs: ${lot160jIsbns.size}`);
  console.log(`Scanning s3://${BUCKET}/${PREFIX} (mode: ${doClean ? 'CLEAN' : 'AUDIT'})...`);

  let token = undefined;
  let totalObjects = 0;
  // fullPath (date/isbn) -> { date, isbn, base, objects: [{ key, filename, lastModified, size }] }
  const foldersByFullPath = new Map();
  const isbnToDates = new Map();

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
      if (parts.length < 3) continue;
      const [dateDir, isbnDir] = parts;
      const filename = parts.slice(2).join('/');
      const fullPath = `${dateDir}/${isbnDir}`;
      const base = isbnDir.replace(/(_Copy\d+|_Part\d+)+$/i, '').trim();

      if (!foldersByFullPath.has(fullPath)) {
        foldersByFullPath.set(fullPath, { date: dateDir, isbn: isbnDir, base, objects: [] });
      }
      foldersByFullPath.get(fullPath).objects.push({
        key,
        filename,
        lastModified: obj.LastModified ? new Date(obj.LastModified).getTime() : 0,
        size: obj.Size || 0
      });

      if (!isbnToDates.has(isbnDir)) isbnToDates.set(isbnDir, new Set());
      isbnToDates.get(isbnDir).add(dateDir);
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  const excessNotIn160J = [];
  const excessKeysToDelete = [];
  const deletedFullPaths = new Set();

  // 1. Find any folder whose ISBN is NOT in Lot-160J manifest
  for (const [fullPath, info] of foldersByFullPath.entries()) {
    if (!lot160jIsbns.has(info.isbn) && !lot160jIsbns.has(info.base)) {
      excessNotIn160J.push({
        path: `${PREFIX}${fullPath}/`,
        isbn: info.isbn,
        fileCount: info.objects.length,
        belongsTo: otherLotMap.get(info.isbn) || otherLotMap.get(info.base) || 'Not in any loaded manifest'
      });
      excessKeysToDelete.push(...info.objects.map(o => o.key));
      deletedFullPaths.add(fullPath);
    }
  }

  // 2. Find any cross-date duplicates among valid Lot-160J folders
  const crossDateDups = [];
  for (const [isbn, dateSet] of isbnToDates.entries()) {
    const validDates = Array.from(dateSet)
      .filter(d => !deletedFullPaths.has(`${d}/${isbn}`))
      .sort();
    if (validDates.length > 1) {
      crossDateDups.push({ isbn, dates: validDates });
    }
  }

  console.log('\n=== LOT-160J LIVE EXCESS & DUPLICATE CHECK ===');
  console.log(`Total S3 Objects: ${totalObjects}`);
  console.log(`Total Folders in Lot-160J/: ${foldersByFullPath.size}`);
  console.log(`Excess / Non-Lot-160J folders found: ${excessNotIn160J.length} (${excessKeysToDelete.length} objects)`);
  console.log(`Cross-date duplicates (e.g. from retakes): ${crossDateDups.length}`);

  if (!doClean) return;

  // Step A: Delete all excess non-Lot-160J objects
  if (excessKeysToDelete.length > 0) {
    const res = await deleteBatch(excessKeysToDelete);
    console.log(`[Excess Clean] Deleted ${res.deleted} objects across ${excessNotIn160J.length} excess folders (Errors: ${res.errors})`);
  }

  // Step B: Merge cross-date retake duplicates into the earliest date folder (preserving newer retaken files!)
  let mergedFiles = 0;
  let dupKeysToDelete = [];
  for (const dup of crossDateDups) {
    const keepDate = dup.dates[0]; // Earliest original capture date
    const keepFolder = foldersByFullPath.get(`${keepDate}/${dup.isbn}`);
    const keepByName = new Map();
    for (const o of (keepFolder?.objects || [])) {
      keepByName.set(o.filename.toLowerCase(), o);
    }

    for (const extraDate of dup.dates.slice(1)) {
      const extraFolder = foldersByFullPath.get(`${extraDate}/${dup.isbn}`);
      if (!extraFolder) continue;

      for (const obj of extraFolder.objects) {
        const existing = keepByName.get(obj.filename.toLowerCase());
        // Copy into earliest date folder if missing OR if retake file is newer!
        if (!existing || obj.lastModified > existing.lastModified) {
          const destKey = `${PREFIX}${keepDate}/${dup.isbn}/${obj.filename}`;
          const copySource = `${BUCKET}/${obj.key.split('/').map(encodeURIComponent).join('/')}`;
          await s3.send(new CopyObjectCommand({
            Bucket: BUCKET,
            CopySource: copySource,
            Key: destKey
          }));
          keepByName.set(obj.filename.toLowerCase(), { ...obj, key: destKey });
          mergedFiles++;
        }
        dupKeysToDelete.push(obj.key);
      }
    }
  }

  if (dupKeysToDelete.length > 0) {
    const res = await deleteBatch(dupKeysToDelete);
    console.log(`[Retake Merge] Copied ${mergedFiles} newer/missing retake files into earliest date folders; deleted ${res.deleted} duplicate objects (Errors: ${res.errors})`);
  }

  // Step C: Clear local S3 Explorer disk cache for Lot-160J so UI refreshes cleanly
  const dataDir = path.join('backend', 'data');
  if (fs.existsSync(dataDir)) {
    for (const f of fs.readdirSync(dataDir)) {
      if (f.includes('Lot-160J') && f.endsWith('.json')) {
        fs.unlinkSync(path.join(dataDir, f));
        console.log(`[Cache] Removed stale cache file: ${f}`);
      }
    }
  }
}

run().catch(console.error);
