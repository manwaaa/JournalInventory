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
const PREFIX = 'Phase-09/Lot-160J/';

const lot160jIsbns = new Set();
const otherLotMap = new Map();
for (const it of (manifest.items || [])) {
  const isbn = String(it.isbn || '').trim();
  if (!isbn) continue;
  const lot = String(it.lotNumber || '').trim();
  const client = String(it.client || '').trim();
  if (client.toLowerCase() === 'jaguar' && /160\s*j/i.test(lot)) {
    lot160jIsbns.add(isbn);
  } else if (!otherLotMap.has(isbn)) {
    otherLotMap.set(isbn, `${client} | ${lot}`);
  }
}

function getShotType(filename) {
  const fn = (filename || '').toLowerCase();
  if (fn.includes('front cover') || fn.includes('front_cover') || fn.includes('shot_3') || fn.includes('shot3') || /(?:^|[^0-9])3_front/i.test(fn) || (fn.includes('front') && !fn.includes('matter'))) return 'frontCover';
  if (fn.includes('back cover') || fn.includes('back_cover') || fn.includes('shot_7') || fn.includes('shot7') || /(?:^|[^0-9])7_back/i.test(fn) || fn.includes('back')) return 'backCover';
  if (fn.includes('title page') || fn.includes('title_page') || fn.includes('shot_5') || fn.includes('shot5') || /(?:^|[^0-9])5_title/i.test(fn) || fn.includes('title')) return 'titlePage';
  if (fn.includes('spine') || fn.includes('shot_4') || fn.includes('shot4') || /(?:^|[^0-9])4_spine/i.test(fn)) return 'spine';
  if (fn.includes('edition notice') || fn.includes('edition_notice') || fn.includes('front_matter') || fn.includes('front matter') || fn.includes('shot_6') || fn.includes('shot6') || /(?:^|[^0-9])6_edition/i.test(fn) || fn.includes('edition')) return 'editionNotice';
  if (fn.includes('box b') || fn.includes('box_b') || fn.includes('shot_2') || fn.includes('shot2') || /(?:^|[^0-9])2_box/i.test(fn) || fn.includes('unbox')) return 'boxB';
  if (fn.includes('box a') || fn.includes('box_a') || fn.includes('shot_1') || fn.includes('shot1') || /(?:^|[^0-9])1_box/i.test(fn) || fn.endsWith('box.jpg') || fn.includes('_box.jpg')) return 'boxA';
  return 'other';
}

const REQUIRED = ['frontCover', 'backCover', 'titlePage', 'spine', 'editionNotice', 'boxA', 'boxB'];

async function run() {
  let token = undefined;
  let totalObjects = 0;
  let strayRootObjects = [];
  const folders = new Map(); // date/isbn -> { date, isbn, base, files: [] }
  const isbnToDates = new Map();
  const dateStats = new Map();

  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: BUCKET,
      Prefix: PREFIX,
      ContinuationToken: token
    }));
    for (const obj of (res.Contents || [])) {
      const key = obj.Key || '';
      if (!key || key === PREFIX || key.endsWith('/')) continue;
      totalObjects++;
      const rel = key.slice(PREFIX.length);
      const parts = rel.split('/').filter(Boolean);
      if (parts.length < 3 || !/^\d{4}-\d{2}-\d{2}$/.test(parts[0])) {
        strayRootObjects.push(key);
        continue;
      }
      const [dateDir, isbnDir] = parts;
      const filename = parts.slice(2).join('/');
      const fullPath = `${dateDir}/${isbnDir}`;
      const base = isbnDir.replace(/(_Copy\d+|_Part\d+)+$/i, '').trim();

      if (!folders.has(fullPath)) {
        folders.set(fullPath, { date: dateDir, isbn: isbnDir, base, files: [] });
        dateStats.set(dateDir, (dateStats.get(dateDir) || 0) + 1);
      }
      folders.get(fullPath).files.push({
        filename,
        size: obj.Size || 0,
        key
      });

      if (!isbnToDates.has(isbnDir)) isbnToDates.set(isbnDir, new Set());
      isbnToDates.get(isbnDir).add(dateDir);
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  const excess = [];
  const crossDateDups = [];
  const incomplete = [];
  const zeroByteFiles = [];
  const junkFiles = [];
  const extraFilesFolders = [];

  for (const [fullPath, info] of folders.entries()) {
    if (!lot160jIsbns.has(info.isbn) && !lot160jIsbns.has(info.base)) {
      excess.push({ path: fullPath, isbn: info.isbn, files: info.files.length, belongsTo: otherLotMap.get(info.isbn) || otherLotMap.get(info.base) || 'Unknown' });
    }

    const shotCounts = {};
    for (const f of info.files) {
      if (f.size === 0) zeroByteFiles.push(f.key);
      if (f.filename.startsWith('.') || f.filename.includes('.bak') || f.filename.endsWith('.json')) {
        junkFiles.push(f.key);
        continue;
      }
      const st = getShotType(f.filename);
      shotCounts[st] = (shotCounts[st] || 0) + 1;
    }

    const missing = REQUIRED.filter(r => !shotCounts[r]);
    if (missing.length > 0) {
      incomplete.push({ path: fullPath, isbn: info.isbn, fileCount: info.files.length, missing });
    }

    const dupShots = Object.entries(shotCounts).filter(([k, v]) => k !== 'other' && v > 1);
    if (dupShots.length > 0) {
      extraFilesFolders.push({ path: fullPath, fileCount: info.files.length, dupShots });
    }
  }

  for (const [isbn, dates] of isbnToDates.entries()) {
    if (dates.size > 1) {
      crossDateDups.push({ isbn, dates: Array.from(dates).sort() });
    }
  }

  console.log('=== FULL LIVE AUDIT: s3://innoscanjagjx1-s3/Phase-09/Lot-160J/ ===');
  console.log(`Total Objects: ${totalObjects}`);
  console.log(`Total Folders: ${folders.size}`);
  console.log(`Unique ISBNs: ${isbnToDates.size}`);
  console.log(`Stray/Non-date-folder Objects: ${strayRootObjects.length}`);
  if (strayRootObjects.length) console.log('  Sample stray:', strayRootObjects.slice(0, 10));
  console.log(`Excess (Non-Lot-160J) Folders: ${excess.length}`);
  if (excess.length) console.log('  Sample excess:', excess.slice(0, 15));
  console.log(`Cross-Date Duplicate ISBNs: ${crossDateDups.length}`);
  if (crossDateDups.length) console.log('  Sample dups:', crossDateDups.slice(0, 20));
  console.log(`Incomplete Folders (missing any of 7 shots): ${incomplete.length}`);
  if (incomplete.length) console.log('  Sample incomplete:', incomplete.slice(0, 20));
  console.log(`Zero-Byte Files: ${zeroByteFiles.length}`);
  if (zeroByteFiles.length) console.log('  Sample zero-byte:', zeroByteFiles.slice(0, 10));
  console.log(`Junk Files (.bak/.json/hidden): ${junkFiles.length}`);
  if (junkFiles.length) console.log('  Sample junk:', junkFiles.slice(0, 10));
  console.log(`Folders with duplicate shot types (or multi-part): ${extraFilesFolders.length}`);
  if (extraFilesFolders.length) console.log('  Sample extra:', extraFilesFolders.slice(0, 15));
  console.log('\nDate Breakdown:');
  for (const [d, c] of Array.from(dateStats.entries()).sort()) {
    console.log(`  ${d}: ${c} folders`);
  }
}

run().catch(console.error);
