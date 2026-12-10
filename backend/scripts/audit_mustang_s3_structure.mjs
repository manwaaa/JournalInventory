import fs from 'fs';
import { S3Client, ListObjectsV2Command } from '@aws-sdk/client-s3';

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

async function run() {
  console.log(`Auditing s3://${BUCKET}/${PREFIX} ...`);
  let token = undefined;
  let totalObjects = 0;

  const dateFolders = new Map(); // YYYY-MM-DD -> Set(isbn)
  const looseFolders = new Map(); // isbn (directly under JournalVerificationImages/ISBN/) -> { count, earliestLastMod, keys: [] }
  const otherPaths = [];
  const isbnLocations = new Map(); // isbn -> Set(location: 'YYYY-MM-DD' or 'ROOT')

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
      if (parts.length === 3 && /^\d{4}-\d{2}-\d{2}$/.test(parts[0])) {
        // Properly inside YYYY-MM-DD/ISBN/file
        const [dateDir, isbnDir] = parts;
        if (!dateFolders.has(dateDir)) dateFolders.set(dateDir, new Set());
        dateFolders.get(dateDir).add(isbnDir);
        if (!isbnLocations.has(isbnDir)) isbnLocations.set(isbnDir, new Set());
        isbnLocations.get(isbnDir).add(dateDir);
      } else if (parts.length === 2 && !/^\d{4}-\d{2}-\d{2}$/.test(parts[0])) {
        // Loose ISBN directly under JournalVerificationImages/ISBN/file !
        const [isbnDir, filename] = parts;
        if (!looseFolders.has(isbnDir)) {
          looseFolders.set(isbnDir, { count: 0, earliestBookMod: null, earliestAnyMod: null, sampleFiles: [] });
        }
        const entry = looseFolders.get(isbnDir);
        entry.count++;
        if (entry.sampleFiles.length < 3) entry.sampleFiles.push(filename);
        const modDate = fmtLocal(obj.LastModified);
        if (modDate) {
          if (!entry.earliestAnyMod || modDate < entry.earliestAnyMod) entry.earliestAnyMod = modDate;
          const fn = filename.toLowerCase();
          if (fn.includes('front') || fn.includes('back') || fn.includes('title') || fn.includes('spine') || fn.includes('edition')) {
            if (!entry.earliestBookMod || modDate < entry.earliestBookMod) entry.earliestBookMod = modDate;
          }
        }
        if (!isbnLocations.has(isbnDir)) isbnLocations.set(isbnDir, new Set());
        isbnLocations.get(isbnDir).add('ROOT');
      } else {
        otherPaths.push(key);
      }
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  let dupAcrossLocs = 0;
  let looseAlsoInDate = 0;
  let looseOnlyInRoot = 0;
  const looseByTargetDate = {};

  for (const [isbn, locs] of isbnLocations.entries()) {
    if (locs.size > 1) dupAcrossLocs++;
    if (locs.has('ROOT')) {
      if (locs.size > 1) looseAlsoInDate++;
      else {
        looseOnlyInRoot++;
        const info = looseFolders.get(isbn);
        const targetDate = info.earliestBookMod || info.earliestAnyMod || 'unknown';
        looseByTargetDate[targetDate] = (looseByTargetDate[targetDate] || 0) + 1;
      }
    }
  }

  console.log('\n=== MUSTANG S3 STRUCTURE AUDIT ===');
  console.log(`Total Objects: ${totalObjects}`);
  console.log(`Existing YYYY-MM-DD Date Folders (${dateFolders.size}):`);
  for (const d of Array.from(dateFolders.keys()).sort()) {
    console.log(`  - ${d}: ${dateFolders.get(d).size} ISBNs`);
  }
  console.log(`\nLoose ISBN folders directly under JournalVerificationImages/ (NOT in a date folder): ${looseFolders.size}`);
  console.log(`  - Already ALSO exist inside a date folder (duplicates): ${looseAlsoInDate}`);
  console.log(`  - ONLY at root (need moving into YYYY-MM-DD/ folder): ${looseOnlyInRoot}`);
  console.log(`  - Target dates (from Shots 3-7 S3 LastModified) for root-only loose folders:`, looseByTargetDate);
  console.log(`\nTotal ISBNs appearing in >1 location (cross-date or root+date): ${dupAcrossLocs}`);
  console.log(`Other unexpected paths: ${otherPaths.length}`);
  if (otherPaths.length > 0) console.log('Sample other paths:', otherPaths.slice(0, 10));

  fs.writeFileSync('backend/data/mustang_s3_structure_audit.json', JSON.stringify({
    auditedAt: new Date().toISOString(),
    totalObjects,
    dateFoldersCount: dateFolders.size,
    looseFoldersCount: looseFolders.size,
    looseAlsoInDate,
    looseOnlyInRoot,
    looseByTargetDate,
    dupAcrossLocs,
    otherPathsCount: otherPaths.length,
    sampleOtherPaths: otherPaths.slice(0, 30)
  }, null, 2));
}

run().catch(err => {
  console.error('Audit error:', err);
  process.exit(1);
});
