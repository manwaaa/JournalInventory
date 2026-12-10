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

async function run() {
  let token = undefined;
  const byIsbn = new Map(); // isbn -> Map(date -> [{ key, filename }])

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
      if (parts.length !== 3 || !/^\d{4}-\d{2}-\d{2}$/.test(parts[0])) continue;
      const [dateDir, isbnDir, filename] = parts;
      if (!byIsbn.has(isbnDir)) byIsbn.set(isbnDir, new Map());
      const dmap = byIsbn.get(isbnDir);
      if (!dmap.has(dateDir)) dmap.set(dateDir, []);
      dmap.get(dateDir).push({ key, filename });
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  let dupIsbns = 0;
  let dupFoldersDeleted = 0;
  let mergedMissingFiles = 0;
  const keysToDelete = [];

  for (const [isbn, dmap] of byIsbn.entries()) {
    if (dmap.size <= 1) continue;
    dupIsbns++;
    const dates = Array.from(dmap.keys()).sort(); // earliest date first
    const keptDate = dates[0];
    const keptFilesLower = new Set((dmap.get(keptDate) || []).map(f => f.filename.toLowerCase()));

    for (let i = 1; i < dates.length; i++) {
      const laterDate = dates[i];
      dupFoldersDeleted++;
      for (const f of dmap.get(laterDate)) {
        if (!keptFilesLower.has(f.filename.toLowerCase())) {
          // Merge missing shot into earliest date folder before deleting
          const destKey = `${PREFIX}${keptDate}/${isbn}/${f.filename}`;
          const encodedSource = `${BUCKET}/${f.key.split('/').map(encodeURIComponent).join('/')}`;
          await s3.send(new CopyObjectCommand({
            Bucket: BUCKET,
            CopySource: encodedSource,
            Key: destKey
          }));
          keptFilesLower.add(f.filename.toLowerCase());
          mergedMissingFiles++;
        }
        keysToDelete.push(f.key);
      }
    }
  }

  let deleted = 0;
  let errors = 0;
  for (let i = 0; i < keysToDelete.length; i += 1000) {
    const batch = keysToDelete.slice(i, i + 1000);
    const res = await s3.send(new DeleteObjectsCommand({
      Bucket: BUCKET,
      Delete: { Objects: batch.map(Key => ({ Key })), Quiet: true }
    }));
    deleted += batch.length - (res.Errors?.length || 0);
    if (res.Errors?.length) errors += res.Errors.length;
  }

  console.log(`Mustang Cross-Date Dedupe Complete: ${dupIsbns} ISBNs | ${dupFoldersDeleted} later duplicate folders removed | ${mergedMissingFiles} missing files merged into earliest date | ${deleted} objects deleted (Errors: ${errors})`);
}

run().catch(err => {
  console.error('Dedupe error:', err);
  process.exit(1);
});
