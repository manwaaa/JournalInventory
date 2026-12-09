import fs from 'fs';
import path from 'path';
import { S3Client, ListObjectsV2Command } from '@aws-sdk/client-s3';

const cfg = JSON.parse(fs.readFileSync('backend/config.json', 'utf8'));
const jag = cfg.clientProfiles?.Jaguar || cfg;
const storage = jag.storagePath || 'C:\\Journal_Proofs\\Jaguar';
const relocReceipt = fs.existsSync('backend/data/lot160j_s3_relocation_receipt.json')
  ? JSON.parse(fs.readFileSync('backend/data/lot160j_s3_relocation_receipt.json', 'utf8'))
  : { log: [] };
const relocatedSet = new Set((relocReceipt.log || []).filter(x => x.status === 'moved').map(x => x.isbn));

const s3 = new S3Client({
  region: jag.s3Region || 'ap-southeast-1',
  credentials: {
    accessKeyId: jag.s3AccessKeyId,
    secretAccessKey: jag.s3SecretAccessKey
  }
});

const BUCKET = 'innoscanjagjx1-s3';
const PREFIX = 'Phase-09/Lot-160J/';

function fmtLocal(ts) {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return null;
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

async function run() {
  console.log(`Deep auditing s3://${BUCKET}/${PREFIX} ...`);
  let continuationToken = undefined;
  let totalObjects = 0;

  const foldersByFullPath = new Map(); // date/isbn -> { date, isbn, files: [{ filename, size, lastModified }] }
  const isbnToDates = new Map();       // isbn -> Set(date)
  const baseIsbnToPaths = new Map();   // baseIsbn -> Set(date/isbn)
  const unexpectedPaths = [];

  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: BUCKET,
      Prefix: PREFIX,
      ContinuationToken: continuationToken
    }));
    for (const obj of (res.Contents || [])) {
      const key = obj.Key || '';
      if (!key || key === PREFIX) continue;
      totalObjects++;

      const rel = key.slice(PREFIX.length);
      const parts = rel.split('/').filter(Boolean);
      if (parts.length !== 3 || !/^\d{4}-\d{2}-\d{2}$/.test(parts[0])) {
        unexpectedPaths.push(key);
        continue;
      }

      const [dateDir, isbnDir, filename] = parts;
      const fullPath = `${dateDir}/${isbnDir}`;
      const baseIsbn = isbnDir.replace(/(_Copy\d+|_Part\d+)+$/i, '').trim();

      if (!foldersByFullPath.has(fullPath)) {
        foldersByFullPath.set(fullPath, { date: dateDir, isbn: isbnDir, files: [] });
      }
      foldersByFullPath.get(fullPath).files.push({
        filename,
        size: obj.Size || 0,
        lastModified: obj.LastModified
      });

      if (!isbnToDates.has(isbnDir)) isbnToDates.set(isbnDir, new Set());
      isbnToDates.get(isbnDir).add(dateDir);

      if (!baseIsbnToPaths.has(baseIsbn)) baseIsbnToPaths.set(baseIsbn, new Set());
      baseIsbnToPaths.get(baseIsbn).add(fullPath);
    }
    continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (continuationToken);

  // 1. Check folder duplicates
  const exactDupFolders = [];
  for (const [isbn, dates] of isbnToDates.entries()) {
    if (dates.size > 1) exactDupFolders.push({ isbn, dates: Array.from(dates).sort() });
  }
  const baseDupFolders = [];
  for (const [base, paths] of baseIsbnToPaths.entries()) {
    if (paths.size > 1) baseDupFolders.push({ base, paths: Array.from(paths).sort() });
  }

  // 2. Check file counts inside folders (incomplete < 7, or extra non-multipart files)
  const incompleteFolders = [];
  const weirdFileCountFolders = [];
  const strayCopyFiles = [];
  const lastModMismatches = []; // Non-relocated folders whose Shots 3-7 LastModified date != folder date

  for (const [fullPath, info] of foldersByFullPath.entries()) {
    const count = info.files.length;
    const hasPartFiles = info.files.some(f => /_part\d+/i.test(f.filename));
    const hasCopyFiles = info.files.some(f => /_copy\d+/i.test(f.filename));

    if (count < 7) {
      incompleteFolders.push({ path: fullPath, count, files: info.files.map(f => f.filename) });
    } else if (count > 7 && !hasPartFiles) {
      weirdFileCountFolders.push({ path: fullPath, count, files: info.files.map(f => f.filename) });
    }
    if (hasCopyFiles) {
      strayCopyFiles.push({ path: fullPath, count, copyFiles: info.files.filter(f => /_copy\d+/i.test(f.filename)).map(f => f.filename) });
    }

    // Check S3 LastModified date of Shots 3-7 (front/back/title/spine/edition) for non-relocated folders
    if (!relocatedSet.has(info.isbn)) {
      const bookShots = info.files.filter(f => {
        const fn = f.filename.toLowerCase();
        return fn.includes('front') || fn.includes('back') || fn.includes('title') || fn.includes('spine') || fn.includes('edition');
      });
      if (bookShots.length > 0) {
        const dates = Array.from(new Set(bookShots.map(f => fmtLocal(f.lastModified)).filter(Boolean))).sort();
        // If all book shots have a LastModified date earlier than the folder date, flag it!
        if (!dates.includes(info.date)) {
          lastModMismatches.push({
            path: fullPath,
            folderDate: info.date,
            s3LastModifiedDates: dates,
            count
          });
        }
      }
    }
  }

  // 3. Cross-check against local disk metadata if present
  let localChecked = 0;
  const localShot37Mismatches = [];
  const metaDir = path.join(storage, '.metadata');
  if (fs.existsSync(metaDir)) {
    const metaFiles = fs.readdirSync(metaDir).filter(f => f.endsWith('.json'));
    for (const mf of metaFiles) {
      const isbn = mf.replace(/\.json$/i, '');
      if (!isbnToDates.has(isbn)) continue;
      localChecked++;
      try {
        const m = JSON.parse(fs.readFileSync(path.join(metaDir, mf), 'utf8'));
        let shot3Date = null;
        for (let s = 3; s <= 7; s++) {
          const ts = m.shots?.[s]?.savedAt || m.shots?.[s]?.capturedAt;
          if (ts) {
            shot3Date = fmtLocal(ts);
            break;
          }
        }
        const s3Date = Array.from(isbnToDates.get(isbn))[0];
        if (shot3Date && shot3Date !== s3Date) {
          localShot37Mismatches.push({ isbn, s3Date, localShot37Date: shot3Date });
        }
      } catch {}
    }
  }

  console.log('\n================ DEEP S3 AUDIT RESULTS ================');
  console.log(`Total Objects: ${totalObjects}`);
  console.log(`Total Unique ISBN Folders: ${foldersByFullPath.size}`);
  console.log(`Unexpected Path Depths: ${unexpectedPaths.length}`);
  console.log(`1. Duplicate Exact ISBN Folders: ${exactDupFolders.length}`);
  console.log(`2. Duplicate Base ISBN Folders: ${baseDupFolders.length}`);
  console.log(`3. Incomplete Folders (<7 files): ${incompleteFolders.length}`);
  console.log(`4. Non-MultiPart Folders with >7 files: ${weirdFileCountFolders.length}`);
  console.log(`5. Folders containing _Copy files: ${strayCopyFiles.length}`);
  console.log(`6. Non-relocated folders where S3 LastModified date != folder date: ${lastModMismatches.length}`);
  console.log(`7. Local metadata Shots 3-7 checked: ${localChecked} | Mismatches: ${localShot37Mismatches.length}`);

  if (exactDupFolders.length > 0) console.log('Sample exact dups:', exactDupFolders.slice(0, 10));
  if (incompleteFolders.length > 0) console.log('Incomplete folders:', incompleteFolders.slice(0, 15));
  if (weirdFileCountFolders.length > 0) console.log('Weird >7 file folders:', weirdFileCountFolders.slice(0, 15));
  if (strayCopyFiles.length > 0) console.log('Copy files:', strayCopyFiles.slice(0, 15));
  if (lastModMismatches.length > 0) {
    // Breakdown by folderDate -> s3LastModifiedDates
    const byPair = {};
    for (const m of lastModMismatches) {
      const k = `folder=${m.folderDate} vs s3UploadDate=${m.s3LastModifiedDates.join(',')}`;
      byPair[k] = (byPair[k] || 0) + 1;
    }
    console.log('LastModified vs Folder Date breakdown:', byPair);
    console.log('Sample mismatches:', lastModMismatches.slice(0, 15));
  }
  if (localShot37Mismatches.length > 0) console.log('Local metadata mismatches:', localShot37Mismatches.slice(0, 15));

  fs.writeFileSync('backend/data/lot160j_deep_audit.json', JSON.stringify({
    auditedAt: new Date().toISOString(),
    totalObjects,
    totalFolders: foldersByFullPath.size,
    exactDupFolders,
    baseDupFolders,
    incompleteFolders,
    weirdFileCountFolders,
    strayCopyFiles,
    lastModMismatchesCount: lastModMismatches.length,
    lastModMismatches: lastModMismatches.slice(0, 200),
    localShot37Mismatches
  }, null, 2));
}

run().catch(err => {
  console.error('Deep Audit Error:', err);
  process.exit(1);
});
