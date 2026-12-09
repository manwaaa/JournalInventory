import fs from 'fs';
import path from 'path';
import { S3Client, ListObjectsV2Command, CopyObjectCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3';

const cfg = JSON.parse(fs.readFileSync('backend/config.json', 'utf8'));
const jag = cfg.clientProfiles?.Jaguar || cfg;
const receipt = JSON.parse(fs.readFileSync('backend/data/lot160j_s3_cleanup_receipt.json', 'utf8'));

const s3 = new S3Client({
  region: jag.s3Region || 'ap-southeast-1',
  credentials: {
    accessKeyId: jag.s3AccessKeyId,
    secretAccessKey: jag.s3SecretAccessKey
  }
});

const BUCKET = 'innoscanjagjx1-s3';
const PREFIX = 'Phase-09/Lot-160J/';

async function moveIsbnFolder(isbn, fromDate, toDate) {
  const fromPrefix = `${PREFIX}${fromDate}/${isbn}/`;
  const toPrefix = `${PREFIX}${toDate}/${isbn}/`;

  const listRes = await s3.send(new ListObjectsV2Command({
    Bucket: BUCKET,
    Prefix: fromPrefix
  }));
  const objs = (listRes.Contents || []).filter(o => o.Key && !o.Key.endsWith('/'));
  if (objs.length === 0) {
    return { isbn, status: 'skipped_empty', moved: 0 };
  }

  // Copy every object server-side to earliest capture date folder
  const copiedOldKeys = [];
  for (const obj of objs) {
    const filename = obj.Key.slice(fromPrefix.length);
    const destKey = `${toPrefix}${filename}`;
    // Encode each path segment for S3 CopySource header
    const encodedSource = `${BUCKET}/${obj.Key.split('/').map(encodeURIComponent).join('/')}`;

    await s3.send(new CopyObjectCommand({
      Bucket: BUCKET,
      CopySource: encodedSource,
      Key: destKey
    }));
    copiedOldKeys.push(obj.Key);
  }

  // Verify destination has all copied files before deleting source
  const verifyRes = await s3.send(new ListObjectsV2Command({
    Bucket: BUCKET,
    Prefix: toPrefix
  }));
  const destCount = (verifyRes.Contents || []).filter(o => o.Key && !o.Key.endsWith('/')).length;
  if (destCount < copiedOldKeys.length) {
    throw new Error(`Verification mismatch for ${isbn}: copied ${copiedOldKeys.length}, found ${destCount} in ${toPrefix}`);
  }

  // Delete source keys from the later date folder
  await s3.send(new DeleteObjectsCommand({
    Bucket: BUCKET,
    Delete: {
      Objects: copiedOldKeys.map(Key => ({ Key })),
      Quiet: true
    }
  }));

  return { isbn, status: 'moved', from: fromPrefix, to: toPrefix, moved: copiedOldKeys.length };
}

async function run() {
  const tasks = [];
  for (const act of receipt.actions) {
    const currentDate = act.kept.split('/')[2];
    const allDates = [...act.removedDates, currentDate].sort();
    const earliestDate = allDates[0];
    if (currentDate !== earliestDate) {
      tasks.push({ isbn: act.isbn, fromDate: currentDate, toDate: earliestDate });
    }
  }

  console.log(`Relocating ${tasks.length} ISBN folders back to their original (earliest) Shots 3-7 capture date folder...`);

  const CONCURRENCY = 10;
  let movedFolders = 0;
  let movedObjects = 0;
  const errors = [];
  const log = [];

  for (let i = 0; i < tasks.length; i += CONCURRENCY) {
    const chunk = tasks.slice(i, i + CONCURRENCY);
    const results = await Promise.all(
      chunk.map(t => moveIsbnFolder(t.isbn, t.fromDate, t.toDate).catch(err => ({ isbn: t.isbn, status: 'error', error: err.message })))
    );
    for (const r of results) {
      log.push(r);
      if (r.status === 'moved') {
        movedFolders++;
        movedObjects += r.moved;
      } else if (r.status === 'error') {
        errors.push(r);
        console.error('Error:', r);
      }
    }
    if ((i + CONCURRENCY) % 50 === 0 || i + CONCURRENCY >= tasks.length) {
      console.log(`  Progress: ${Math.min(i + CONCURRENCY, tasks.length)}/${tasks.length} folders (${movedObjects} objects moved)`);
    }
  }

  console.log(`\nRelocation Complete: ${movedFolders}/${tasks.length} folders moved (${movedObjects} objects), Errors: ${errors.length}`);

  fs.writeFileSync('backend/data/lot160j_s3_relocation_receipt.json', JSON.stringify({
    relocatedAt: new Date().toISOString(),
    movedFolders,
    movedObjects,
    errorsCount: errors.length,
    errors,
    log
  }, null, 2));
}

run().catch(err => {
  console.error('Relocation failed:', err);
  process.exit(1);
});
