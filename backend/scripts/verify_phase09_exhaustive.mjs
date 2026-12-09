import fs from 'fs';
import { S3Client, ListObjectsV2Command } from '@aws-sdk/client-s3';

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
const PREFIX = 'Phase-09/';

const jagIsbns = new Set();
const mustangIsbns = new Set();
const manifestLotByIsbn = new Map();

for (const it of (manifest.items || [])) {
  const isbn = String(it.isbn || '').trim();
  if (!isbn) continue;
  const lot = String(it.lotNumber || '').trim();
  const isJag = (it.client || '').toLowerCase() === 'jaguar' || /j/i.test(lot);
  if (isJag) {
    jagIsbns.add(isbn);
    const m = lot.match(/(\d+)\s*j/i);
    const normLot = m ? `Lot-${m[1]}J` : lot;
    if (!manifestLotByIsbn.has(isbn)) manifestLotByIsbn.set(isbn, new Set());
    manifestLotByIsbn.get(isbn).add(normLot);
  } else {
    mustangIsbns.add(isbn);
  }
}
for (const j of jagIsbns) mustangIsbns.delete(j);

async function run() {
  let token = undefined;
  let totalObjects = 0;

  const folders = new Map();       // fullFolderPath -> { lot, date, isbn, files: [] }
  const isbnPaths = new Map();     // exact isbn -> Set(fullFolderPath)
  const baseIsbnPaths = new Map(); // base isbn -> Set(fullFolderPath)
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
      if (parts.length !== 4 || !/^\d{4}-\d{2}-\d{2}$/.test(parts[1])) {
        unexpectedKeys.push({ type: 'unexpected_depth', key });
        continue;
      }

      const [lot, date, isbn, filename] = parts;
      const fullPath = `${lot}/${date}/${isbn}`;
      const base = isbn.replace(/(_Copy\d+|_Part\d+)+$/i, '').trim();

      if (!folders.has(fullPath)) {
        folders.set(fullPath, { lot, date, isbn, base, files: [] });
      }
      folders.get(fullPath).files.push(filename);

      if (!isbnPaths.has(isbn)) isbnPaths.set(isbn, new Set());
      isbnPaths.get(isbn).add(fullPath);

      if (!baseIsbnPaths.has(base)) baseIsbnPaths.set(base, new Set());
      baseIsbnPaths.get(base).add(fullPath);
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  const dupExact = [];
  for (const [isbn, set] of isbnPaths.entries()) {
    if (set.size > 1) dupExact.push({ isbn, paths: Array.from(set).sort() });
  }

  const dupBase = [];
  for (const [base, set] of baseIsbnPaths.entries()) {
    if (set.size > 1) dupBase.push({ base, paths: Array.from(set).sort() });
  }

  const mustangHits = [];
  const notInJagManifest = [];
  const wrongLotHits = [];
  const incompleteByLot = {};
  const copyFileFolders = [];
  const lotStats = {};

  for (const [fullPath, info] of folders.entries()) {
    lotStats[info.lot] = (lotStats[info.lot] || 0) + 1;

    if (mustangIsbns.has(info.isbn) || mustangIsbns.has(info.base)) {
      mustangHits.push(fullPath);
    } else if (!jagIsbns.has(info.isbn) && !jagIsbns.has(info.base)) {
      notInJagManifest.push({ path: fullPath, files: info.files.length });
    } else {
      const allowedLots = manifestLotByIsbn.get(info.isbn) || manifestLotByIsbn.get(info.base);
      if (allowedLots && !allowedLots.has(info.lot)) {
        wrongLotHits.push({ path: fullPath, expectedLots: Array.from(allowedLots) });
      }
    }

    if (info.files.length < 7) {
      incompleteByLot[info.lot] = (incompleteByLot[info.lot] || 0) + 1;
    }
    if (info.files.some(f => /_copy\d+/i.test(f))) {
      copyFileFolders.push({ path: fullPath, files: info.files.filter(f => /_copy\d+/i.test(f)) });
    }
  }

  console.log('========== EXHAUSTIVE PHASE-09 VERIFICATION ==========');
  console.log('Total S3 Objects:', totalObjects);
  console.log('Folders by Lot:', lotStats);
  console.log('1. Unexpected keys / dir markers:', unexpectedKeys.length);
  console.log('2. Duplicate Exact ISBNs anywhere in Phase-09/:', dupExact.length);
  console.log('3. Duplicate Base ISBNs anywhere in Phase-09/:', dupBase.length);
  console.log('4. Mustang ISBNs anywhere in Phase-09/:', mustangHits.length);
  console.log('5. Wrong-Lot Jaguar ISBNs:', wrongLotHits.length);
  console.log('6. ISBNs not in any Jaguar manifest:', notInJagManifest.length);
  console.log('7. Incomplete folders (<7 files) by Lot:', incompleteByLot);
  console.log('8. Folders with _Copy files:', copyFileFolders.length);

  if (unexpectedKeys.length) console.log('Sample unexpected:', unexpectedKeys.slice(0, 10));
  if (dupExact.length) console.log('Sample dupExact:', dupExact.slice(0, 10));
  if (dupBase.length) console.log('Sample dupBase:', dupBase.slice(0, 10));
  if (mustangHits.length) console.log('Sample mustangHits:', mustangHits.slice(0, 10));
  if (wrongLotHits.length) console.log('Sample wrongLotHits:', wrongLotHits.slice(0, 10));
  if (notInJagManifest.length) console.log('Sample notInJagManifest:', notInJagManifest.slice(0, 15));
  if (copyFileFolders.length) console.log('Sample copyFileFolders:', copyFileFolders.slice(0, 15));
}

run().catch(err => {
  console.error('Verification error:', err);
  process.exit(1);
});
