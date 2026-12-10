import fs from 'fs';
import { S3Client, ListObjectsV2Command, CopyObjectCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3';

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

function fmtLocal(ts) {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return null;
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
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
    if (res.Errors?.length) {
      errors += res.Errors.length;
      console.error('Delete batch errors:', res.Errors.slice(0, 3));
    }
  }
  return { deleted, errors };
}

async function runPool(items, concurrency, worker) {
  let idx = 0;
  let completed = 0;
  const total = items.length;
  const runners = Array.from({ length: concurrency }, async () => {
    while (idx < total) {
      const current = items[idx++];
      await worker(current);
      completed++;
      if (completed % 2500 === 0 || completed === total) {
        console.log(`  Copy progress: ${completed}/${total} objects (${Math.round((completed / total) * 100)}%)`);
      }
    }
  });
  await Promise.all(runners);
}

async function run() {
  console.log(`Scanning s3://${BUCKET}/${PREFIX} ...`);
  let token = undefined;

  // Map existing date-folder files: isbn -> { date, files: Set(lowerFilename) }
  const datedByIsbn = new Map();
  // Map loose root folders: isbn -> { earliestBookMod, earliestAnyMod, objs: [{ key, filename }] }
  const looseByIsbn = new Map();

  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: BUCKET,
      Prefix: PREFIX,
      ContinuationToken: token
    }));
    for (const obj of (res.Contents || [])) {
      const key = obj.Key || '';
      if (!key || key === PREFIX || key.endsWith('/')) continue;
      const rel = key.slice(PREFIX.length);
      const parts = rel.split('/').filter(Boolean);

      if (parts.length === 3 && /^\d{4}-\d{2}-\d{2}$/.test(parts[0])) {
        const [dateDir, isbnDir, filename] = parts;
        if (!datedByIsbn.has(isbnDir)) {
          datedByIsbn.set(isbnDir, { date: dateDir, files: new Set() });
        }
        const entry = datedByIsbn.get(isbnDir);
        if (dateDir < entry.date) entry.date = dateDir; // keep earliest date if ever multiple
        entry.files.add(filename.toLowerCase());
      } else if (parts.length === 2 && !/^\d{4}-\d{2}-\d{2}$/.test(parts[0])) {
        const [isbnDir, filename] = parts;
        if (!looseByIsbn.has(isbnDir)) {
          looseByIsbn.set(isbnDir, { earliestBookMod: null, earliestAnyMod: null, objs: [] });
        }
        const entry = looseByIsbn.get(isbnDir);
        entry.objs.push({ key, filename });
        const modDate = fmtLocal(obj.LastModified);
        if (modDate) {
          if (!entry.earliestAnyMod || modDate < entry.earliestAnyMod) entry.earliestAnyMod = modDate;
          const fn = filename.toLowerCase();
          if (fn.includes('front') || fn.includes('back') || fn.includes('title') || fn.includes('spine') || fn.includes('edition')) {
            if (!entry.earliestBookMod || modDate < entry.earliestBookMod) entry.earliestBookMod = modDate;
          }
        }
      }
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  console.log(`Found ${looseByIsbn.size} loose root ISBN folders (${datedByIsbn.size} ISBNs already have date folders).`);

  const copyTasks = []; // { srcKey, destKey }
  const keysSafeToDeleteImmediately = []; // root duplicates already present in date folder
  let dupFoldersCount = 0;
  let moveFoldersCount = 0;

  for (const [isbn, loose] of looseByIsbn.entries()) {
    const existingDated = datedByIsbn.get(isbn);
    if (existingDated) {
      dupFoldersCount++;
      for (const obj of loose.objs) {
        if (existingDated.files.has(obj.filename.toLowerCase())) {
          // Exact file already exists inside YYYY-MM-DD/isbn/ -> safe to delete from root
          keysSafeToDeleteImmediately.push(obj.key);
        } else {
          // Missing file in date folder -> copy it into existing date folder first!
          copyTasks.push({
            srcKey: obj.key,
            destKey: `${PREFIX}${existingDated.date}/${isbn}/${obj.filename}`
          });
        }
      }
    } else {
      moveFoldersCount++;
      const targetDate = loose.earliestBookMod || loose.earliestAnyMod || '2026-10-01';
      for (const obj of loose.objs) {
        copyTasks.push({
          srcKey: obj.key,
          destKey: `${PREFIX}${targetDate}/${isbn}/${obj.filename}`
        });
      }
    }
  }

  console.log(`\nPlan:`);
  console.log(`  Root folders already in date folders (dedupe): ${dupFoldersCount}`);
  console.log(`  Root-only folders to move into date folders: ${moveFoldersCount}`);
  console.log(`  Objects to copy server-side: ${copyTasks.length}`);
  console.log(`  Duplicate root objects safe to delete immediately: ${keysSafeToDeleteImmediately.length}`);

  // 1. Delete exact duplicates from root first
  let totalDeleted = 0;
  let totalErrors = 0;
  if (keysSafeToDeleteImmediately.length > 0) {
    console.log(`\nDeleting ${keysSafeToDeleteImmediately.length} already-dated duplicate root objects...`);
    const r = await deleteBatch(keysSafeToDeleteImmediately);
    totalDeleted += r.deleted;
    totalErrors += r.errors;
    console.log(`  Deleted ${r.deleted} duplicate root objects (Errors: ${r.errors})`);
  }

  // 2. Copy all remaining root objects into their YYYY-MM-DD/ISBN/ folder with concurrency 45
  const copiedSrcKeys = [];
  let copyErrors = 0;
  if (copyTasks.length > 0) {
    console.log(`\nCopying ${copyTasks.length} objects into YYYY-MM-DD/ date folders...`);
    await runPool(copyTasks, 45, async (task) => {
      const encodedSource = `${BUCKET}/${task.srcKey.split('/').map(encodeURIComponent).join('/')}`;
      try {
        await s3.send(new CopyObjectCommand({
          Bucket: BUCKET,
          CopySource: encodedSource,
          Key: task.destKey
        }));
        copiedSrcKeys.push(task.srcKey);
      } catch (err) {
        // Retry once on transient S3 throttle
        try {
          await new Promise(r => setTimeout(r, 300));
          await s3.send(new CopyObjectCommand({
            Bucket: BUCKET,
            CopySource: encodedSource,
            Key: task.destKey
          }));
          copiedSrcKeys.push(task.srcKey);
        } catch (err2) {
          copyErrors++;
          console.error(`Copy failed: ${task.srcKey} -> ${task.destKey}:`, err2.message);
        }
      }
    });
  }

  // 3. Delete successfully copied source objects from root
  if (copiedSrcKeys.length > 0) {
    console.log(`\nDeleting ${copiedSrcKeys.length} moved source objects from root...`);
    const r = await deleteBatch(copiedSrcKeys);
    totalDeleted += r.deleted;
    totalErrors += r.errors;
    console.log(`  Deleted ${r.deleted} moved root objects (Errors: ${r.errors})`);
  }

  console.log(`\n=== MUSTANG S3 ORGANIZATION COMPLETE ===`);
  console.log(`  Folders deduplicated: ${dupFoldersCount}`);
  console.log(`  Folders moved into date folders: ${moveFoldersCount}`);
  console.log(`  Objects copied: ${copiedSrcKeys.length} (Copy errors: ${copyErrors})`);
  console.log(`  Root objects removed: ${totalDeleted} (Delete errors: ${totalErrors})`);

  fs.writeFileSync('backend/data/mustang_s3_organize_receipt.json', JSON.stringify({
    completedAt: new Date().toISOString(),
    dupFoldersCount,
    moveFoldersCount,
    objectsCopied: copiedSrcKeys.length,
    copyErrors,
    rootObjectsRemoved: totalDeleted,
    deleteErrors: totalErrors
  }, null, 2));
}

run().catch(err => {
  console.error('Organize error:', err);
  process.exit(1);
});
