import fs from 'fs';
import path from 'path';
import { S3Client, ListObjectsV2Command } from '@aws-sdk/client-s3';

const configPath = path.resolve('backend/config.json');
const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const jag = cfg.clientProfiles?.Jaguar || cfg;

const s3 = new S3Client({
  region: jag.s3Region || 'ap-southeast-1',
  credentials: {
    accessKeyId: jag.s3AccessKeyId,
    secretAccessKey: jag.s3SecretAccessKey
  }
});

const BUCKET = 'innoscanjagjx1-s3';
const PREFIX = 'Phase-09/Lot-160J/';

async function run() {
  console.log(`Scanning s3://${BUCKET}/${PREFIX} ...`);
  let continuationToken = undefined;
  let totalObjects = 0;
  let pages = 0;

  // Track exact folder paths, date subfolders, base ISBNs, and raw folder names
  const dateFolders = new Map(); // date -> Set(folderName)
  const exactFolders = new Map(); // fullFolderPath -> { count, files: [] }
  const folderNameOccurrences = new Map(); // folderName -> Set(fullFolderPath)
  const baseIsbnOccurrences = new Map(); // baseIsbn -> Set(fullFolderPath)
  const normalizedFolderOccurrences = new Map(); // lower/trimmed folderName -> Set(fullFolderPath)
  const topLevelEntries = new Set();

  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: BUCKET,
      Prefix: PREFIX,
      ContinuationToken: continuationToken
    }));
    pages++;
    const contents = res.Contents || [];
    for (const obj of contents) {
      const key = obj.Key || '';
      if (!key || key === PREFIX) continue;
      totalObjects++;

      const rel = key.slice(PREFIX.length);
      const parts = rel.split('/').filter(Boolean);
      if (parts.length > 0) topLevelEntries.add(parts[0]);

      // Determine folder path (everything except filename if it ends with file, or full path if trailing slash)
      const isDirMarker = key.endsWith('/');
      const dirParts = isDirMarker ? parts : parts.slice(0, -1);
      if (dirParts.length === 0) continue;

      const fullDir = dirParts.join('/');
      const leafFolder = dirParts[dirParts.length - 1];
      const topDir = dirParts[0];

      if (!exactFolders.has(fullDir)) {
        exactFolders.set(fullDir, { count: 0, files: [], isDirMarkerOnly: isDirMarker });
      }
      const entry = exactFolders.get(fullDir);
      if (!isDirMarker) {
        entry.count++;
        entry.isDirMarkerOnly = false;
        entry.files.push(parts[parts.length - 1]);
      }

      if (!dateFolders.has(topDir)) dateFolders.set(topDir, new Set());
      if (dirParts.length >= 2) {
        dateFolders.get(topDir).add(dirParts.slice(1).join('/'));
      }

      if (!folderNameOccurrences.has(leafFolder)) folderNameOccurrences.set(leafFolder, new Set());
      folderNameOccurrences.get(leafFolder).add(fullDir);

      const normLeaf = leafFolder.toLowerCase().trim();
      if (!normalizedFolderOccurrences.has(normLeaf)) normalizedFolderOccurrences.set(normLeaf, new Set());
      normalizedFolderOccurrences.get(normLeaf).add(fullDir);

      const baseIsbn = leafFolder.replace(/(_Copy\d+|_Part\d+)+$/i, '').trim();
      // Only group as ISBN if it's not a date folder itself
      if (!/^\d{4}-\d{2}-\d{2}$/.test(baseIsbn) && dirParts.length >= 2) {
        if (!baseIsbnOccurrences.has(baseIsbn)) baseIsbnOccurrences.set(baseIsbn, new Set());
        baseIsbnOccurrences.get(baseIsbn).add(fullDir);
      } else if (dirParts.length === 1 && !/^\d{4}-\d{2}-\d{2}$/.test(baseIsbn)) {
        // Direct ISBN folder directly under Lot-160J/ without a date folder!
        if (!baseIsbnOccurrences.has(baseIsbn)) baseIsbnOccurrences.set(baseIsbn, new Set());
        baseIsbnOccurrences.get(baseIsbn).add(fullDir);
      }
    }

    continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (continuationToken);

  console.log('\n=== SUMMARY ===');
  console.log(`Pages scanned: ${pages}`);
  console.log(`Total S3 objects: ${totalObjects}`);
  console.log(`Top-level folders/entries under ${PREFIX} (${topLevelEntries.size}):`);
  for (const t of Array.from(topLevelEntries).sort()) {
    const subCount = dateFolders.get(t)?.size || 0;
    console.log(`  - ${t} (subfolders: ${subCount})`);
  }

  // 1. Exact duplicate folder names across different paths (e.g. same ISBN in two different date folders, or root + date folder)
  const dupExactName = [];
  for (const [name, paths] of folderNameOccurrences.entries()) {
    if (paths.size > 1) {
      dupExactName.push({ name, paths: Array.from(paths).sort() });
    }
  }

  // 2. Duplicate base ISBNs across different folders (e.g. same ISBN across dates OR base ISBN + _Part1/_Copy2 folders)
  const dupBaseIsbn = [];
  for (const [base, paths] of baseIsbnOccurrences.entries()) {
    if (paths.size > 1) {
      dupBaseIsbn.push({ base, paths: Array.from(paths).sort() });
    }
  }

  // 3. Case-insensitive / whitespace duplicate folder names
  const dupNorm = [];
  for (const [norm, paths] of normalizedFolderOccurrences.entries()) {
    if (paths.size > 1) {
      dupNorm.push({ norm, paths: Array.from(paths).sort() });
    }
  }

  console.log(`\n=== 1. DUPLICATE IDENTICAL FOLDER NAMES ACROSS PATHS: ${dupExactName.length} ===`);
  for (const d of dupExactName.slice(0, 50)) {
    console.log(`  ISBN/Folder: ${d.name}`);
    for (const p of d.paths) {
      const info = exactFolders.get(p);
      console.log(`    -> ${PREFIX}${p}/ (${info?.count || 0} files)`);
    }
  }
  if (dupExactName.length > 50) console.log(`  ... and ${dupExactName.length - 50} more`);

  console.log(`\n=== 2. DUPLICATE BASE ISBNs (INCLUDING _Part/_Copy OR CROSS-DATE): ${dupBaseIsbn.length} ===`);
  for (const d of dupBaseIsbn.slice(0, 50)) {
    console.log(`  Base ISBN: ${d.base}`);
    for (const p of d.paths) {
      const info = exactFolders.get(p);
      console.log(`    -> ${PREFIX}${p}/ (${info?.count || 0} files)`);
    }
  }
  if (dupBaseIsbn.length > 50) console.log(`  ... and ${dupBaseIsbn.length - 50} more`);

  // 4. Empty folder markers
  const emptyFolders = [];
  for (const [p, info] of exactFolders.entries()) {
    if (info.count === 0) emptyFolders.push(p);
  }
  console.log(`\n=== 3. EMPTY FOLDER MARKERS: ${emptyFolders.length} ===`);
  for (const e of emptyFolders.slice(0, 30)) {
    console.log(`  - ${PREFIX}${e}/`);
  }

  // Save full report JSON for inspection/cleanup if needed
  const outPath = path.resolve('backend/data/lot160j_s3_duplicate_audit.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({
    bucket: BUCKET,
    prefix: PREFIX,
    scannedAt: new Date().toISOString(),
    totalObjects,
    topLevelEntries: Array.from(topLevelEntries).sort(),
    duplicateExactFolderCount: dupExactName.length,
    duplicateExactFolders: dupExactName.map(d => ({
      name: d.name,
      paths: d.paths.map(p => ({ path: PREFIX + p + '/', fileCount: exactFolders.get(p)?.count || 0, files: exactFolders.get(p)?.files || [] }))
    })),
    duplicateBaseIsbnCount: dupBaseIsbn.length,
    duplicateBaseIsbns: dupBaseIsbn.map(d => ({
      base: d.base,
      paths: d.paths.map(p => ({ path: PREFIX + p + '/', fileCount: exactFolders.get(p)?.count || 0, files: exactFolders.get(p)?.files || [] }))
    })),
    emptyFolders
  }, null, 2));
  console.log(`\nFull audit saved to ${outPath}`);
}

run().catch(err => {
  console.error('S3 Audit Error:', err);
  process.exit(1);
});
