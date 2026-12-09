import fs from 'fs';

const manifest = JSON.parse(fs.readFileSync('backend/manifest.json', 'utf8'));
const deepAudit = JSON.parse(fs.readFileSync('backend/data/lot160j_deep_audit.json', 'utf8'));
const cachePath = 'backend/data/s3_cache_innoscanjagjx1-s3_Phase-09_Lot-160J_.json';

// Build lookup of all manifest items by ISBN
const manifestByIsbn = new Map();
const lotCountsInManifest = {};
for (const it of (manifest.items || [])) {
  const isbn = String(it.isbn || '').trim();
  const lot = String(it.lotNumber || 'Unknown').trim();
  const client = String(it.client || 'Unknown').trim();
  lotCountsInManifest[`${client} | ${lot}`] = (lotCountsInManifest[`${client} | ${lot}`] || 0) + 1;
  if (!manifestByIsbn.has(isbn)) manifestByIsbn.set(isbn, []);
  manifestByIsbn.get(isbn).push({ lot, client, box: it.boxNumber || '', title: it.title || '', filename: it.manifestFilename || '' });
}

console.log('=== MANIFEST LOTS LOADED ===');
console.log(lotCountsInManifest);

console.log('\n=== CHECKING THE 23 INCOMPLETE ISBNs ===');
const inc23 = (deepAudit.incompleteFolders || []).map(f => ({ isbn: f.path.split('/')[1], path: f.path, count: f.count }));
for (const item of inc23) {
  const matches = manifestByIsbn.get(item.isbn) || [];
  console.log(`  ${item.path} (${item.count} files) ->`, matches.length > 0 ? matches.map(m => `[${m.client} | ${m.lot} | Box ${m.box} | ${m.title}]`).join(', ') : 'NOT IN MANIFEST');
}

// Check ALL 7,111 ISBNs in Lot-160J S3 cache if available
if (fs.existsSync(cachePath)) {
  const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  const entries = cache.isbns || [];
  let in160J = 0;
  let inOtherLot = [];
  let notInAnyManifest = [];
  const otherLotBreakdown = {};

  for (const [isbn, data] of entries) {
    const matches = manifestByIsbn.get(isbn) || [];
    if (matches.length === 0) {
      notInAnyManifest.push({ isbn, date: data.date, s3Path: data.s3Path });
    } else if (matches.some(m => m.lot.toLowerCase().replace(/[^a-z0-9]/g, '').includes('160'))) {
      in160J++;
    } else {
      const m0 = matches[0];
      const key = `${m0.client} | ${m0.lot}`;
      otherLotBreakdown[key] = (otherLotBreakdown[key] || 0) + 1;
      inOtherLot.push({ isbn, date: data.date, s3Path: data.s3Path, belongsTo: key, box: m0.box, title: m0.title });
    }
  }

  console.log('\n=== FULL 7,111 LOT-160J S3 CROSS-CHECK ===');
  console.log(`Total S3 ISBNs in Phase-09/Lot-160J/: ${entries.length}`);
  console.log(`  Confirmed in Lot-160J manifest: ${in160J}`);
  console.log(`  Belong to OTHER Lot/Client in manifest: ${inOtherLot.length}`);
  console.log(`  Other Lot/Client breakdown:`, otherLotBreakdown);
  console.log(`  Not in any loaded manifest: ${notInAnyManifest.length}`);
  if (inOtherLot.length > 0) {
    console.log('\nSample wrong-lot ISBNs in Phase-09/Lot-160J/:');
    console.log(inOtherLot.slice(0, 30));
  }
} else {
  console.log('\nNo local Lot-160J cache file found at', cachePath);
}
