import fs from 'fs';
import path from 'path';
import { S3Client, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';

const configPath = path.resolve('backend/config.json');
const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const jag = cfg.clientProfiles?.Jaguar || cfg;

const s3 = new S3Client({
  region: jag.s3Region || 'ap-southeast-1',
  credentials: {
    accessKeyId: jag.s3AccessKeyId,
    secretAccessKey: jag.s3SecretAccessKey
  }
});

const BUCKET = 'innoscanjagjx1-s3';
const PREFIX = 'Phase-09/Lot-160J/';

async function listAllObjects() {
  let continuationToken = undefined;
  const allObjects = [];
  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: BUCKET,
      Prefix: PREFIX,
      ContinuationToken: continuationToken
    }));
    if (res.Contents) allObjects.push(...res.Contents);
    continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (continuationToken);
  return allObjects;
}

async function deleteKeysInBatches(keys) {
  let deletedTotal = 0;
  let errorsTotal = 0;
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000);
    const res = await s3.send(new DeleteObjectsCommand({
      Bucket: BUCKET,
      Delete: {
        Objects: batch.map(Key => ({ Key })),
        Quiet: false
      }
    }));
    deletedTotal += (res.Deleted || []).length;
    if (res.Errors && res.Errors.length > 0) {
      errorsTotal += res.Errors.length;
      console.error('Batch delete errors:', res.Errors.slice(0, 5));
    }
  }
  return { deletedTotal, errorsTotal };
}

async function run() {
  console.log(`Live-scanning s3://${BUCKET}/${PREFIX} ...`);
  const allObjects = await listAllObjects();
  console.log(`Found ${allObjects.length} total objects.`);

  // Group by ISBN folder name -> Map(dateDir -> Array<{ key, filename }>)
  const byIsbn = new Map();

  for (const obj of allObjects) {
    const key = obj.Key || '';
    if (!key || key === PREFIX || key.endsWith('/')) continue;
    const rel = key.slice(PREFIX.length);
    const parts = rel.split('/').filter(Boolean);
    if (parts.length < 3) continue; // expect YYYY-MM-DD/ISBN/filename

    const dateDir = parts[0];
    const isbnDir = parts[1];
    const filename = parts.slice(2).join('/');

    if (!byIsbn.has(isbnDir)) byIsbn.set(isbnDir, new Map());
    const dateMap = byIsbn.get(isbnDir);
    if (!dateMap.has(dateDir)) dateMap.set(dateDir, []);
    dateMap.get(dateDir).push({ key, filename });
  }

  const keysToDelete = [];
  let duplicateIsbnCount = 0;
  let duplicateFoldersRemoved = 0;
  let orphanCopyFilesRemoved = 0;
  const actionsLog = [];

  for (const [isbnDir, dateMap] of byIsbn.entries()) {
    const dates = Array.from(dateMap.keys()).sort(); // ascending YYYY-MM-DD

    // Pick kept date: latest date that has >= 7 files, else latest date overall
    let keptDate = dates[dates.length - 1];
    for (let i = dates.length - 1; i >= 0; i--) {
      if ((dateMap.get(dates[i]) || []).length >= 7) {
        keptDate = dates[i];
        break;
      }
    }

    if (dates.length > 1) {
      duplicateIsbnCount++;
      const removedDates = [];
      for (const d of dates) {
        if (d === keptDate) continue;
        duplicateFoldersRemoved++;
        removedDates.push(d);
        for (const f of dateMap.get(d)) {
          keysToDelete.push(f.key);
        }
      }
      actionsLog.push({ isbn: isbnDir, kept: `${PREFIX}${keptDate}/${isbnDir}/`, removedDates });
    }

    // Check kept folder for orphan _Copy2_box files when no _Copy2 book shots exist
    const keptFiles = dateMap.get(keptDate) || [];
    const hasRegularBoxA = keptFiles.some(f => /_box[\s_]?a\.jpg$/i.test(f.filename) && !/_copy\d+/i.test(f.filename));
    const hasRegularBoxB = keptFiles.some(f => /_box[\s_]?b\.jpg$/i.test(f.filename) && !/_copy\d+/i.test(f.filename));
    const hasCopy2BookShots = keptFiles.some(f => /_copy2/i.test(f.filename) && !/box/i.test(f.filename));

    if (hasRegularBoxA && hasRegularBoxB && !hasCopy2BookShots) {
      for (const f of keptFiles) {
        if (/_copy\d+_box/i.test(f.filename)) {
          keysToDelete.push(f.key);
          orphanCopyFilesRemoved++;
          console.log(`  Marking orphan copy box file for removal: ${f.key}`);
        }
      }
    }
  }

  console.log(`\nPlanned cleanup for s3://${BUCKET}/${PREFIX}:`);
  console.log(`  Unique ISBNs deduplicated: ${duplicateIsbnCount}`);
  console.log(`  Older duplicate folders to delete: ${duplicateFoldersRemoved}`);
  console.log(`  Orphan _Copy2_box files to delete: ${orphanCopyFilesRemoved}`);
  console.log(`  Total S3 objects to delete: ${keysToDelete.length}`);

  if (keysToDelete.length === 0) {
    console.log('Nothing to delete — already clean!');
    return;
  }

  const { deletedTotal, errorsTotal } = await deleteKeysInBatches(keysToDelete);
  console.log(`\nS3 Deletion Complete: Deleted ${deletedTotal} objects, Errors: ${errorsTotal}`);

  // Save cleanup receipt
  const receiptPath = path.resolve('backend/data/lot160j_s3_cleanup_receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify({
    bucket: BUCKET,
    prefix: PREFIX,
    cleanedAt: new Date().toISOString(),
    duplicateIsbnCount,
    duplicateFoldersRemoved,
    orphanCopyFilesRemoved,
    deletedTotal,
    errorsTotal,
    actions: actionsLog
  }, null, 2));
  console.log(`Cleanup receipt saved to ${receiptPath}`);
}

run().catch(err => {
  console.error('Cleanup failed:', err);
  process.exit(1);
});
