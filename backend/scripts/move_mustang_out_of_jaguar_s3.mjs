import fs from 'fs';
import { S3Client, ListObjectsV2Command, CopyObjectCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3';

const cfg = JSON.parse(fs.readFileSync('backend/config.json', 'utf8'));
const jag = cfg.clientProfiles?.Jaguar || cfg;
const mus = cfg.clientProfiles?.Mustang || cfg;

const s3 = new S3Client({
  region: jag.s3Region || 'ap-southeast-1',
  credentials: {
    accessKeyId: jag.s3AccessKeyId,
    secretAccessKey: jag.s3SecretAccessKey
  }
});

const JAG_BUCKET = 'innoscanjagjx1-s3';
const MUS_BUCKET = 'innoscanmussgp1-s3';
const MUS_PREFIX = 'innoscanmussgp1/JournalVerificationImages/';

const manifest = JSON.parse(fs.readFileSync('backend/manifest.json', 'utf8'));
const mustangIsbns = new Set();
const jaguarIsbns = new Set();
for (const it of (manifest.items || [])) {
  const isbn = String(it.isbn || '').trim();
  if (!isbn) continue;
  const lot = String(it.lotNumber || '').toLowerCase();
  const isJag = (it.client || '').toLowerCase() === 'jaguar' || /j/i.test(lot);
  if (isJag) jaguarIsbns.add(isbn);
  else mustangIsbns.add(isbn);
}
// Remove any overlap if an ISBN appears in both
for (const j of jaguarIsbns) mustangIsbns.delete(j);
// Also include 2009478204 which uses Mustang legacy _box.jpg and is not in Jaguar manifest
mustangIsbns.add('2009478204');

async function listAll(bucket, prefix) {
  let token = undefined;
  const objs = [];
  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      ContinuationToken: token
    }));
    if (res.Contents) objs.push(...res.Contents);
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return objs;
}

async function run() {
  console.log(`Loaded ${mustangIsbns.size} pure-Mustang ISBNs from manifest.`);

  // 1. Scan Phase-09/Lot-160J/, Lot-159J/, Lot-156J/ in innoscanjagjx1-s3
  const lotsToScan = ['Phase-09/Lot-160J/', 'Phase-09/Lot-159J/', 'Phase-09/Lot-156J/'];
  const foundMustangInJag = new Map(); // `${lotPrefix}${date}/${isbn}/` -> { isbn, date, lotPrefix, keys: [] }

  for (const lotPrefix of lotsToScan) {
    console.log(`Scanning s3://${JAG_BUCKET}/${lotPrefix} ...`);
    const objs = await listAll(JAG_BUCKET, lotPrefix);
    let hitCount = 0;
    for (const obj of objs) {
      const key = obj.Key || '';
      if (!key || key.endsWith('/')) continue;
      const rel = key.slice(lotPrefix.length);
      const parts = rel.split('/').filter(Boolean);
      if (parts.length < 3) continue;
      const [dateDir, isbnDir] = parts;
      const baseIsbn = isbnDir.replace(/(_Copy\d+|_Part\d+)+$/i, '').trim();
      if (mustangIsbns.has(isbnDir) || mustangIsbns.has(baseIsbn)) {
        const folderKey = `${lotPrefix}${dateDir}/${isbnDir}/`;
        if (!foundMustangInJag.has(folderKey)) {
          foundMustangInJag.set(folderKey, { isbn: isbnDir, date: dateDir, lotPrefix, keys: [] });
          hitCount++;
        }
        foundMustangInJag.get(folderKey).keys.push(key);
      }
    }
    console.log(`  Found ${hitCount} Mustang folders in ${lotPrefix}`);
  }

  console.log(`\nTotal Mustang folders found in ${JAG_BUCKET}: ${foundMustangInJag.size}`);
  if (foundMustangInJag.size === 0) {
    console.log('No Mustang folders found in Jaguar bucket!');
    return;
  }

  // 2. Check which of these Mustang ISBNs already exist in innoscanmussgp1-s3
  console.log(`\nScanning s3://${MUS_BUCKET}/${MUS_PREFIX} to check existing Mustang folders...`);
  const musObjs = await listAll(MUS_BUCKET, MUS_PREFIX);
  const existingMusIsbns = new Map(); // isbn -> Set(date/path)
  for (const obj of musObjs) {
    const key = obj.Key || '';
    if (!key || key.endsWith('/')) continue;
    const rel = key.slice(MUS_PREFIX.length);
    const parts = rel.split('/').filter(Boolean);
    if (parts.length < 2) continue;
    // Handle both YYYY-MM-DD/ISBN/file and ISBN/file
    const isbnDir = /^\d{4}-\d{2}-\d{2}$/.test(parts[0]) ? parts[1] : parts[0];
    if (!existingMusIsbns.has(isbnDir)) existingMusIsbns.set(isbnDir, new Set());
    existingMusIsbns.get(isbnDir).add(parts.slice(0, -1).join('/'));
  }
  console.log(`Found ${existingMusIsbns.size} unique ISBNs already in ${MUS_BUCKET}`);

  // 3. Copy any Mustang folder that is NOT yet in innoscanmussgp1-s3
  let alreadyInMustangCount = 0;
  let copiedToMustangCount = 0;
  let copiedObjectsCount = 0;
  const keysToDeleteFromJag = [];

  for (const [folderKey, info] of foundMustangInJag.entries()) {
    if (existingMusIsbns.has(info.isbn)) {
      alreadyInMustangCount++;
      keysToDeleteFromJag.push(...info.keys);
    } else {
      // Copy all files from Jaguar bucket -> Mustang bucket under same date/isbn
      const destPrefix = `${MUS_PREFIX}${info.date}/${info.isbn}/`;
      for (const srcKey of info.keys) {
        const filename = srcKey.split('/').pop();
        const destKey = `${destPrefix}${filename}`;
        const encodedSource = `${JAG_BUCKET}/${srcKey.split('/').map(encodeURIComponent).join('/')}`;
        await s3.send(new CopyObjectCommand({
          Bucket: MUS_BUCKET,
          CopySource: encodedSource,
          Key: destKey
        }));
        copiedObjectsCount++;
      }
      copiedToMustangCount++;
      keysToDeleteFromJag.push(...info.keys);
    }
  }

  console.log(`\nMustang Sync Summary:`);
  console.log(`  Already existed in ${MUS_BUCKET}: ${alreadyInMustangCount} folders`);
  console.log(`  Copied to ${MUS_BUCKET}: ${copiedToMustangCount} folders (${copiedObjectsCount} objects)`);
  console.log(`  Deleting ${keysToDeleteFromJag.length} Mustang objects from ${JAG_BUCKET}...`);

  // 4. Delete all Mustang keys from Jaguar bucket in batches of 1000
  let deletedCount = 0;
  let deleteErrors = 0;
  for (let i = 0; i < keysToDeleteFromJag.length; i += 1000) {
    const batch = keysToDeleteFromJag.slice(i, i + 1000);
    const res = await s3.send(new DeleteObjectsCommand({
      Bucket: JAG_BUCKET,
      Delete: {
        Objects: batch.map(Key => ({ Key })),
        Quiet: false
      }
    }));
    deletedCount += (res.Deleted || []).length;
    if (res.Errors?.length) {
      deleteErrors += res.Errors.length;
      console.error('Delete errors:', res.Errors.slice(0, 5));
    }
  }

  console.log(`\nDONE! Deleted ${deletedCount} Mustang objects from ${JAG_BUCKET} (Errors: ${deleteErrors})`);

  fs.writeFileSync('backend/data/mustang_cleanup_from_jaguar_receipt.json', JSON.stringify({
    completedAt: new Date().toISOString(),
    jagBucket: JAG_BUCKET,
    musBucket: MUS_BUCKET,
    totalMustangFoldersRemoved: foundMustangInJag.size,
    alreadyInMustangCount,
    copiedToMustangCount,
    copiedObjectsCount,
    deletedObjectsFromJaguar: deletedCount,
    deleteErrors,
    folders: Array.from(foundMustangInJag.keys())
  }, null, 2));
}

run().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
