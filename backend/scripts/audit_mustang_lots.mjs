import fs from 'fs';
import { S3Client, ListObjectsV2Command } from '@aws-sdk/client-s3';

const cfg = JSON.parse(fs.readFileSync('backend/config.json', 'utf8'));
const mus = cfg.clientProfiles?.Mustang || cfg;
const manifest = JSON.parse(fs.readFileSync('backend/manifest.json', 'utf8'));

// Build Mustang ISBN -> Lot map from manifest.json
const isbnToLot = new Map();
const rawLotCountsInManifest = new Map();
for (const it of (manifest.items || [])) {
  const isbn = String(it.isbn || '').trim();
  if (!isbn) continue;
  const client = String(it.client || '').trim().toLowerCase();
  const lot = String(it.lotNumber || '').trim();
  if (client === 'mustang' || (it.reason || '').toLowerCase().includes('mustang') || (it.notes || '').toLowerCase().includes('mustang')) {
    rawLotCountsInManifest.set(lot || '(blank)', (rawLotCountsInManifest.get(lot || '(blank)') || 0) + 1);
    if (!isbnToLot.has(isbn)) {
      isbnToLot.set(isbn, lot || 'Unknown-Lot');
    }
  }
}

// Also check all manifest items regardless of client as fallback
const anyClientLot = new Map();
for (const it of (manifest.items || [])) {
  const isbn = String(it.isbn || '').trim();
  if (!isbn) continue;
  if (!anyClientLot.has(isbn)) {
    anyClientLot.set(isbn, { client: it.client || '', lot: String(it.lotNumber || '').trim() });
  }
}

const s3 = new S3Client({
  region: mus.s3Region || 'ap-southeast-1',
  credentials: {
    accessKeyId: mus.s3AccessKeyId,
    secretAccessKey: mus.s3SecretAccessKey
  }
});

const BUCKET = 'innoscanmussgp1-s3';
const PREFIX = 'innoscanmussgp1/JournalVerificationImages/';

function normalizeLotFolderName(rawLot) {
  if (!rawLot) return 'Unassigned-Lot';
  // Clean whitespace and standardize "Lot 140" -> "Lot-140"
  let s = rawLot.trim().replace(/\s+/g, ' ');
  s = s.replace(/^lot\s+(\d+)/i, 'Lot-$1');
  s = s.replace(/^lot-/i, 'Lot-');
  // Avoid path separators
  s = s.replace(/[\/\\]+/g, '-');
  return s;
}

async function run() {
  let token = undefined;
  const folders = new Map(); // isbn -> { date, objects }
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
      if (parts.length >= 3 && /^\d{4}-\d{2}-\d{2}$/.test(parts[0])) {
        const [dateDir, isbnDir] = parts;
        if (!folders.has(isbnDir)) folders.set(isbnDir, { date: dateDir, count: 0 });
        folders.get(isbnDir).count++;
      }
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  const s3ByRawLot = new Map();
  const s3ByNormLot = new Map();
  const unmatchedSample = [];
  let matchedMustang = 0;
  let matchedOtherClient = 0;
  let unmatched = 0;

  for (const [isbn, info] of folders.entries()) {
    const base = isbn.replace(/(_Copy\d+|_Part\d+)+$/i, '').trim();
    let rawLot = isbnToLot.get(isbn) || isbnToLot.get(base);
    if (rawLot) {
      matchedMustang++;
    } else {
      const other = anyClientLot.get(isbn) || anyClientLot.get(base);
      if (other) {
        matchedOtherClient++;
        rawLot = `[OTHER:${other.client}] ${other.lot}`;
      } else {
        unmatched++;
        rawLot = 'Unmatched-No-Manifest';
        if (unmatchedSample.length < 20) unmatchedSample.push({ isbn, date: info.date, files: info.count });
      }
    }
    s3ByRawLot.set(rawLot, (s3ByRawLot.get(rawLot) || 0) + 1);
    const norm = rawLot.startsWith('[OTHER:') || rawLot === 'Unmatched-No-Manifest' ? rawLot : normalizeLotFolderName(rawLot);
    s3ByNormLot.set(norm, (s3ByNormLot.get(norm) || 0) + 1);
  }

  console.log('=== MUSTANG MANIFEST LOTS ===');
  for (const [lot, cnt] of Array.from(rawLotCountsInManifest.entries()).sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))) {
    console.log(`  ${lot}: ${cnt} manifest rows`);
  }

  console.log('\n=== MUSTANG S3 JOURNALS BY LOT (LIVE S3: ' + folders.size + ' ISBNs) ===');
  console.log(`Matched Mustang manifest: ${matchedMustang}`);
  console.log(`Matched Other client manifest: ${matchedOtherClient}`);
  console.log(`Unmatched (not in manifest.json): ${unmatched}`);
  console.log('\nNormalized S3 Lot Folders:');
  for (const [lot, cnt] of Array.from(s3ByNormLot.entries()).sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))) {
    console.log(`  ${lot}: ${cnt} journals`);
  }
  if (unmatchedSample.length) {
    console.log('\nSample Unmatched ISBNs:', unmatchedSample);
  }
}

run().catch(console.error);
