import fs from 'fs';
import { S3Client, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';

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
  const folders = new Map(); // date/isbn -> [{ key, filename }]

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
      if (parts.length !== 3) continue;
      const fullPath = `${parts[0]}/${parts[1]}`;
      if (!folders.has(fullPath)) folders.set(fullPath, []);
      folders.get(fullPath).push({ key, filename: parts[2] });
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  const keysToDelete = [];
  let legacyBoxRemoved = 0;
  let legacyUnboxRemoved = 0;
  let metadataJsonRemoved = 0;
  let bakFilesRemoved = 0;

  for (const [, files] of folders.entries()) {
    const lowNames = files.map(f => f.filename.toLowerCase());
    const hasBoxA = lowNames.some(n => !n.startsWith('.') && (n.includes('box a') || n.includes('box_a')));
    const hasBoxB = lowNames.some(n => !n.startsWith('.') && (n.includes('box b') || n.includes('box_b')));

    for (const f of files) {
      const low = f.filename.toLowerCase();
      if (low.startsWith('.bak') || low.startsWith('.') || low.includes('.bak_')) {
        keysToDelete.push(f.key);
        bakFilesRemoved++;
      } else if (low === 'metadata.json') {
        keysToDelete.push(f.key);
        metadataJsonRemoved++;
      } else if (hasBoxA && (low.endsWith('_box.jpg') || low === 'box.jpg')) {
        keysToDelete.push(f.key);
        legacyBoxRemoved++;
      } else if (hasBoxB && low.includes('unbox')) {
        keysToDelete.push(f.key);
        legacyUnboxRemoved++;
      }
    }
  }

  console.log(`Planned Mustang inner-folder cleanup:`);
  console.log(`  Hidden .bak_ backup files: ${bakFilesRemoved}`);
  console.log(`  Redundant legacy _box.jpg (when _box a.jpg exists): ${legacyBoxRemoved}`);
  console.log(`  Redundant legacy _unbox.jpg (when _box b.jpg exists): ${legacyUnboxRemoved}`);
  console.log(`  Stray metadata.json files: ${metadataJsonRemoved}`);
  console.log(`  Total objects to delete: ${keysToDelete.length}`);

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

  console.log(`DONE! Deleted ${deleted} redundant objects from Mustang S3 (Errors: ${errors})`);
}

run().catch(err => {
  console.error('Inner cleanup error:', err);
  process.exit(1);
});
