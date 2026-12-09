import fs from 'fs';
import { S3Client, ListObjectsV2Command, CopyObjectCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3';

const cfg = JSON.parse(fs.readFileSync('backend/config.json', 'utf8'));
const jag = cfg.clientProfiles?.Jaguar || cfg;

const s3 = new S3Client({
  region: jag.s3Region || 'ap-southeast-1',
  credentials: {
    accessKeyId: jag.s3AccessKeyId,
    secretAccessKey: jag.s3SecretAccessKey
  }
});

const BUCKET = 'innoscanjagjx1-s3';
const PREFIX = 'Phase-09/';

const manifest = JSON.parse(fs.readFileSync('backend/manifest.json', 'utf8'));
// Map ISBN -> Set of normalized Jaguar lot names (e.g. 'Lot-156J', 'Lot-159J', 'Lot-160J')
function normalizeLotName(lot) {
  const s = String(lot || '').trim();
  const m = s.match(/(\d+)\s*j/i);
  if (m) return `Lot-${m[1]}J`;
  return s;
}

const manifestLotsByIsbn = new Map();
for (const it of (manifest.items || [])) {
  const isbn = String(it.isbn || '').trim();
  if (!isbn) continue;
  const lot = normalizeLotName(it.lotNumber);
  const client = String(it.client || '').toLowerCase();
  if (!manifestLotsByIsbn.has(isbn)) manifestLotsByIsbn.set(isbn, []);
  manifestLotsByIsbn.get(isbn).push({ lot, client, rawLot: it.lotNumber });
}

async function listAll(prefix) {
  let token = undefined;
  const objs = [];
  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: BUCKET,
      Prefix: prefix,
      ContinuationToken: token
    }));
    if (res.Contents) objs.push(...res.Contents);
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return objs;
}

async function deleteKeys(keys) {
  let deleted = 0;
  let errors = 0;
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000);
    const res = await s3.send(new DeleteObjectsCommand({
      Bucket: BUCKET,
      Delete: { Objects: batch.map(Key => ({ Key })), Quiet: false }
    }));
    deleted += (res.Deleted || []).length;
    if (res.Errors?.length) {
      errors += res.Errors.length;
      console.error('Delete errors:', res.Errors.slice(0, 5));
    }
  }
  return { deleted, errors };
}

async function copyFolder(keys, fromPrefix, toPrefix) {
  for (const srcKey of keys) {
    const filename = srcKey.slice(fromPrefix.length);
    const destKey = `${toPrefix}${filename}`;
    const encodedSource = `${BUCKET}/${srcKey.split('/').map(encodeURIComponent).join('/')}`;
    await s3.send(new CopyObjectCommand({
      Bucket: BUCKET,
      CopySource: encodedSource,
      Key: destKey
    }));
  }
}

async function run() {
  const doClean = process.argv.includes('--clean');
  console.log(`Scanning ENTIRE s3://${BUCKET}/${PREFIX} (mode: ${doClean ? 'CLEAN' : 'AUDIT ONLY'})...`);

  // Discover all top-level lot prefixes under Phase-09/
  const topRes = await s3.send(new ListObjectsV2Command({
    Bucket: BUCKET,
    Prefix: PREFIX,
    Delimiter: '/'
  }));
  const lotPrefixes = (topRes.CommonPrefixes || []).map(p => p.Prefix).sort();
  console.log('Lots under Phase-09/:', lotPrefixes);

  // Build complete map of every ISBN folder across ALL lots under Phase-09/
  // isbn -> Array<{ lotName, lotPrefix, dateDir, isbnDir, folderPrefix, keys: [] }>
  const foldersByFullPrefix = new Map();
  const occurrencesByIsbn = new Map();
  const occurrencesByLotIsbn = new Map(); // `${lotName}::${isbnDir}` -> Array<folderEntry>

  for (const lotPrefix of lotPrefixes) {
    const lotName = lotPrefix.slice(PREFIX.length).replace(/\/$/, '');
    const objs = await listAll(lotPrefix);
    let folderCount = 0;

    for (const obj of objs) {
      const key = obj.Key || '';
      if (!key || key.endsWith('/')) continue;
      const rel = key.slice(lotPrefix.length);
      const parts = rel.split('/').filter(Boolean);
      if (parts.length < 3) continue; // expect YYYY-MM-DD/ISBN/filename
      const [dateDir, isbnDir] = parts;
      const folderPrefix = `${lotPrefix}${dateDir}/${isbnDir}/`;

      if (!foldersByFullPrefix.has(folderPrefix)) {
        folderCount++;
        const entry = { lotName, lotPrefix, dateDir, isbnDir, folderPrefix, keys: [] };
        foldersByFullPrefix.set(folderPrefix, entry);

        if (!occurrencesByIsbn.has(isbnDir)) occurrencesByIsbn.set(isbnDir, []);
        occurrencesByIsbn.get(isbnDir).push(entry);

        const lotKey = `${lotName}::${isbnDir}`;
        if (!occurrencesByLotIsbn.has(lotKey)) occurrencesByLotIsbn.set(lotKey, []);
        occurrencesByLotIsbn.get(lotKey).push(entry);
      }
      foldersByFullPrefix.get(folderPrefix).keys.push(key);
    }
    console.log(`  ${lotName}: ${folderCount} folders (${objs.length} objects)`);
  }

  // Check 3480121881 specifically
  console.log('\nSample check 3480121881:');
  console.log('  Manifest:', manifestLotsByIsbn.get('3480121881'));
  console.log('  S3:', (occurrencesByIsbn.get('3480121881') || []).map(e => `${e.folderPrefix} (${e.keys.length} files)`));

  // Plan cleanup:
  // A) Wrong-Lot folders (ISBN belongs to a different Jaguar Lot in manifest)
  const wrongLotActions = [];
  const keysToDelete = [];
  const deletedFolderPrefixes = new Set();

  for (const [isbn, entries] of occurrencesByIsbn.entries()) {
    const mMatches = manifestLotsByIsbn.get(isbn) || [];
    const jagManifestLots = Array.from(new Set(
      mMatches
        .filter(m => m.client === 'jaguar' || /j$/i.test(m.lot))
        .map(m => m.lot)
    ));

    if (jagManifestLots.length === 1) {
      const correctLot = jagManifestLots[0];
      const inCorrectLot = entries.filter(e => e.lotName.toLowerCase() === correctLot.toLowerCase());
      const inWrongLot = entries.filter(e => e.lotName.toLowerCase() !== correctLot.toLowerCase());

      if (inWrongLot.length > 0) {
        if (inCorrectLot.length > 0) {
          // Already exists in the correct Lot -> delete the wrong-lot copy(s)
          for (const w of inWrongLot) {
            wrongLotActions.push({
              isbn,
              action: 'delete_wrong_lot_duplicate',
              wrongFolder: w.folderPrefix,
              correctLot,
              existingCorrectFolders: inCorrectLot.map(c => c.folderPrefix),
              fileCount: w.keys.length
            });
            keysToDelete.push(...w.keys);
            deletedFolderPrefixes.add(w.folderPrefix);
          }
        } else {
          // Does NOT exist in correct Lot yet -> move earliest wrong-lot copy to correct Lot, delete rest
          const sortedWrong = [...inWrongLot].sort((a, b) => a.dateDir.localeCompare(b.dateDir));
          const toMove = sortedWrong[0];
          const destPrefix = `${PREFIX}${correctLot}/${toMove.dateDir}/${isbn}/`;
          wrongLotActions.push({
            isbn,
            action: 'move_to_correct_lot',
            wrongFolder: toMove.folderPrefix,
            destPrefix,
            correctLot,
            fileCount: toMove.keys.length,
            keys: toMove.keys
          });
          keysToDelete.push(...toMove.keys);
          deletedFolderPrefixes.add(toMove.folderPrefix);
          for (let i = 1; i < sortedWrong.length; i++) {
            wrongLotActions.push({
              isbn,
              action: 'delete_extra_wrong_lot',
              wrongFolder: sortedWrong[i].folderPrefix,
              correctLot,
              fileCount: sortedWrong[i].keys.length
            });
            keysToDelete.push(...sortedWrong[i].keys);
            deletedFolderPrefixes.add(sortedWrong[i].folderPrefix);
          }
        }
      }
    }
  }

  // B) Within-Lot Cross-Date Duplicates (keep EARLIEST date folder = original Shots 3-7 capture date!)
  const crossDateActions = [];
  for (const [lotKey, entries] of occurrencesByLotIsbn.entries()) {
    const remaining = entries.filter(e => !deletedFolderPrefixes.has(e.folderPrefix));
    if (remaining.length > 1) {
      const sorted = [...remaining].sort((a, b) => a.dateDir.localeCompare(b.dateDir));
      // Pick earliest date folder that has >= 7 files, else earliest overall
      let kept = sorted[0];
      for (const s of sorted) {
        if (s.keys.length >= 7) {
          kept = s;
          break;
        }
      }
      for (const s of sorted) {
        if (s.folderPrefix === kept.folderPrefix) continue;
        crossDateActions.push({
          lot: s.lotName,
          isbn: s.isbnDir,
          keptFolder: kept.folderPrefix,
          deletedFolder: s.folderPrefix,
          fileCount: s.keys.length
        });
        keysToDelete.push(...s.keys);
        deletedFolderPrefixes.add(s.folderPrefix);
      }
    }
  }

  console.log('\n=== PHASE-09 FULL AUDIT SUMMARY ===');
  console.log(`Wrong-Lot folders found: ${wrongLotActions.length}`);
  const wrongBreakdown = {};
  for (const a of wrongLotActions) {
    const fromLot = a.wrongFolder.split('/')[1];
    const k = `${fromLot} -> belongs to ${a.correctLot} (${a.action})`;
    wrongBreakdown[k] = (wrongBreakdown[k] || 0) + 1;
  }
  console.log('  Wrong-Lot breakdown:', wrongBreakdown);

  console.log(`Within-Lot Cross-Date duplicate folders found: ${crossDateActions.length}`);
  const crossDateByLot = {};
  for (const a of crossDateActions) {
    crossDateByLot[a.lot] = (crossDateByLot[a.lot] || 0) + 1;
  }
  console.log('  Cross-Date duplicates by Lot:', crossDateByLot);
  console.log(`Total S3 objects queued for deletion: ${keysToDelete.length}`);

  if (!doClean) {
    fs.writeFileSync('backend/data/phase09_full_audit.json', JSON.stringify({
      auditedAt: new Date().toISOString(),
      wrongLotCount: wrongLotActions.length,
      wrongBreakdown,
      crossDateCount: crossDateActions.length,
      crossDateByLot,
      wrongLotActions: wrongLotActions.slice(0, 200),
      crossDateActions: crossDateActions.slice(0, 200)
    }, null, 2));
    return;
  }

  // Execute moves first (for any ISBN not yet in its correct Lot)
  const moves = wrongLotActions.filter(a => a.action === 'move_to_correct_lot');
  for (const m of moves) {
    await copyFolder(m.keys, m.wrongFolder, m.destPrefix);
    console.log(`  Moved ${m.wrongFolder} -> ${m.destPrefix} (${m.fileCount} files)`);
  }

  // Delete all queued wrong-lot & cross-date duplicate objects
  if (keysToDelete.length > 0) {
    const { deleted, errors } = await deleteKeys(keysToDelete);
    console.log(`\nCLEANUP COMPLETE: Moved ${moves.length} folders | Deleted ${deleted} objects | Errors: ${errors}`);
  } else {
    console.log('\nCLEANUP COMPLETE: Nothing to delete — Phase-09/ is 100% clean!');
  }

  fs.writeFileSync('backend/data/phase09_cleanup_receipt.json', JSON.stringify({
    cleanedAt: new Date().toISOString(),
    wrongLotActionsCount: wrongLotActions.length,
    wrongBreakdown,
    crossDateActionsCount: crossDateActions.length,
    crossDateByLot,
    totalObjectsDeleted: keysToDelete.length,
    wrongLotActions,
    crossDateActions
  }, null, 2));
}

run().catch(err => {
  console.error('Phase-09 Audit/Clean Error:', err);
  process.exit(1);
});
