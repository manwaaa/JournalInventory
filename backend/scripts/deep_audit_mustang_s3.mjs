import fs from 'fs';
import path from 'path';
import { S3Client, ListObjectsV2Command } from '@aws-sdk/client-s3';

const cfg = JSON.parse(fs.readFileSync('backend/config.json', 'utf8'));
const mus = cfg.clientProfiles?.Mustang || cfg;
const manifest = JSON.parse(fs.readFileSync('backend/manifest.json', 'utf8'));

const s3 = new S3Client({
  region: mus.s3Region || 'ap-southeast-1',
  credentials: {
    accessKeyId: mus.s3AccessKeyId,
    secretAccessKey: mus.s3SecretAccessKey
  }
});

const BUCKET = 'innoscanmussgp1-s3';
const PREFIX = 'innoscanmussgp1/JournalVerificationImages/';

const mustangIsbns = new Set();
const pureJaguarIsbns = new Set();
for (const it of (manifest.items || [])) {
  const isbn = String(it.isbn || '').trim();
  if (!isbn) continue;
  const lot = String(it.lotNumber || '').toLowerCase();
  const isJag = (it.client || '').toLowerCase() === 'jaguar' || /j/i.test(lot);
  if (isJag) pureJaguarIsbns.add(isbn);
  else mustangIsbns.add(isbn);
}
for (const m of mustangIsbns) pureJaguarIsbns.delete(m);

function fmtLocal(ts) {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return null;
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

async function run() {
  console.log(`Deep auditing s3://${BUCKET}/${PREFIX} ...`);
  let token = undefined;
  let totalObjects = 0;

  const folders = new Map();       // date/isbn -> { date, isbn, base, files: [{ key, filename, size, lastModified }] }
  const isbnPaths = new Map();
  const baseIsbnPaths = new Map();
  const unexpectedKeys = [];

  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: BUCKET,
      Prefix: PREFIX,
      ContinuationToken: token
    }));
    for (const obj of (res.Contents || [])) {
      const key = obj.Key || '';
      if (!key || key === PREFIX) continue;
      totalObjects++;
      if (key.endsWith('/')) {
        unexpectedKeys.push({ type: 'dir_marker', key });
        continue;
      }
      const rel = key.slice(PREFIX.length);
      const parts = rel.split('/').filter(Boolean);
      if (parts.length !== 3 || !/^\d{4}-\d{2}-\d{2}$/.test(parts[0])) {
        unexpectedKeys.push({ type: 'unexpected_depth', key });
        continue;
      }
      const [date, isbn, filename] = parts;
      const fullPath = `${date}/${isbn}`;
      const base = isbn.replace(/(_Copy\d+|_Part\d+)+$/i, '').trim();

      if (!folders.has(fullPath)) {
        folders.set(fullPath, { date, isbn, base, files: [] });
      }
      folders.get(fullPath).files.push({ key, filename, size: obj.Size || 0, lastModified: obj.LastModified });

      if (!isbnPaths.has(isbn)) isbnPaths.set(isbn, new Set());
      isbnPaths.get(isbn).add(fullPath);

      if (!baseIsbnPaths.has(base)) baseIsbnPaths.set(base, new Set());
      baseIsbnPaths.get(base).add(fullPath);
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  const dupExact = [];
  for (const [isbn, s] of isbnPaths.entries()) if (s.size > 1) dupExact.push({ isbn, paths: Array.from(s) });

  const dupBase = [];
  for (const [base, s] of baseIsbnPaths.entries()) if (s.size > 1) dupBase.push({ base, paths: Array.from(s) });

  const jaguarInMustang = [];
  const orphanCopyFiles = [];
  const over7NonMultipart = [];
  const under7Folders = [];
  const nonImageFiles = [];

  for (const [fullPath, info] of folders.entries()) {
    if (pureJaguarIsbns.has(info.isbn) || pureJaguarIsbns.has(info.base)) {
      jaguarInMustang.push({ path: fullPath, count: info.files.length });
    }

    const imgFiles = info.files.filter(f => /\.(jpe?g|png|webp)$/i.test(f.filename));
    const nonImgs = info.files.filter(f => !/\.(jpe?g|png|webp)$/i.test(f.filename));
    if (nonImgs.length > 0) nonImageFiles.push({ path: fullPath, files: nonImgs.map(f => f.filename) });

    const hasPart = imgFiles.some(f => /_part\d+/i.test(f.filename));
    const hasCopy = imgFiles.some(f => /_copy\d+/i.test(f.filename));
    if (hasCopy) {
      orphanCopyFiles.push({ path: fullPath, count: imgFiles.length, copyFiles: imgFiles.filter(f => /_copy\d+/i.test(f.filename)).map(f => f.filename) });
    }
    if (imgFiles.length < 7) {
      under7Folders.push({ path: fullPath, count: imgFiles.length, files: imgFiles.map(f => f.filename) });
    } else if (imgFiles.length > 7 && !hasPart) {
      over7NonMultipart.push({ path: fullPath, count: imgFiles.length, files: imgFiles.map(f => f.filename) });
    }
  }

  // Check local Mustang metadata dates if present on this PC
  const musStorage = mus.storagePath || 'C:\\Journal_Proofs\\Mustang';
  const metaDir = path.join(musStorage, '.metadata');
  let localChecked = 0;
  const localDateMismatches = [];
  if (fs.existsSync(metaDir)) {
    for (const mf of fs.readdirSync(metaDir).filter(f => f.endsWith('.json'))) {
      const isbn = mf.replace(/\.json$/i, '');
      if (!isbnPaths.has(isbn)) continue;
      localChecked++;
      try {
        const m = JSON.parse(fs.readFileSync(path.join(metaDir, mf), 'utf8'));
        let shot3Date = null;
        for (let s = 3; s <= 7; s++) {
          const ts = m.shots?.[s]?.savedAt || m.shots?.[s]?.capturedAt;
          if (ts) { shot3Date = fmtLocal(ts); break; }
        }
        const s3Date = Array.from(isbnPaths.get(isbn))[0].split('/')[0];
        if (shot3Date && shot3Date !== s3Date) {
          localDateMismatches.push({ isbn, s3Date, localShot37Date: shot3Date });
        }
      } catch {}
    }
  }

  console.log('\n========== MUSTANG DEEP S3 AUDIT ==========');
  console.log('Total Objects:', totalObjects);
  console.log('Total Unique ISBN Folders:', folders.size);
  console.log('1. Unexpected keys / dir markers:', unexpectedKeys.length);
  console.log('2. Duplicate Exact ISBN Folders:', dupExact.length);
  console.log('3. Duplicate Base ISBN Folders (_Part/_Copy separate folders):', dupBase.length);
  console.log('4. Jaguar ISBNs inside Mustang S3:', jaguarInMustang.length);
  console.log('5. Folders with _Copy files:', orphanCopyFiles.length);
  console.log('6. Non-MultiPart folders with >7 image files (duplicate shots inside folder):', over7NonMultipart.length);
  console.log('7. Incomplete folders (<7 image files):', under7Folders.length);
  console.log('8. Non-image files (e.g. .json/.tmp/thumbs):', nonImageFiles.length);
  console.log('9. Local Mustang metadata checked:', localChecked, '| Date mismatches:', localDateMismatches.length);

  if (dupBase.length) console.log('Sample dupBase:', dupBase.slice(0, 10));
  if (jaguarInMustang.length) console.log('Sample jaguarInMustang:', jaguarInMustang.slice(0, 10));
  if (orphanCopyFiles.length) console.log('Sample orphanCopyFiles:', orphanCopyFiles.slice(0, 10));
  if (over7NonMultipart.length) console.log('Sample over7NonMultipart:', over7NonMultipart.slice(0, 10));
  if (nonImageFiles.length) console.log('Sample nonImageFiles:', nonImageFiles.slice(0, 10));
  if (localDateMismatches.length) console.log('Sample localDateMismatches:', localDateMismatches.slice(0, 15));

  fs.writeFileSync('backend/data/mustang_deep_audit.json', JSON.stringify({
    auditedAt: new Date().toISOString(),
    totalObjects,
    totalFolders: folders.size,
    unexpectedKeys,
    dupExact,
    dupBase,
    jaguarInMustang,
    orphanCopyFiles,
    over7NonMultipartCount: over7NonMultipart.length,
    over7NonMultipart: over7NonMultipart.slice(0, 50),
    under7FoldersCount: under7Folders.length,
    nonImageFiles,
    localChecked,
    localDateMismatches
  }, null, 2));
}

run().catch(err => {
  console.error('Mustang deep audit error:', err);
  process.exit(1);
});
