import fs from 'fs';
import path from 'path';
import { S3Client, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';

const TARGET_ISBNS = new Set([
  '6381863403', '4495327132', '2998958004', '5056145989', '4730795969',
  '3001924746', '7972096859', '8169599293', '3024695193', '2287458734',
  '5335299538', '2870119233', '5869236483', '3961097333', '5076522654',
  '4984270290', '3515915145', '5327309353', '4312731741', '3651231260',
  '4380002034', '2009448759', '5633605438', '8515755327', '6250096595',
  '2382741979', '6101795419', '8157129123', '4087968724', '2787853801',
  '7642404476', '3532892173', '6953761658', '2390432321', '8361322948',
  '5579218495', '5080959114', '6236578305', '7685312604', '8317612137',
  '8420739615', '5197832905', '5793772656', '7102725454', '7295844320',
  '5076239394', '6095993145', '8126376969', '4817410492', '7749433207',
  '2021554732', '6417793224', '6924435218', '2493971359', '4891917834',
  '3557571876', '7197824374', '7114849632', '5058096160', '7351240690',
  '6478487067', '6604819880', '7933517890', '6034393479', '7870626511',
  '7034034546', '3147843517', '5233015550', '5347030940', '5293220183',
  '6945556085', '5867523351', '5319293577', '8012966241'
]);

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

async function run() {
  console.log(`Target ISBNs to delete from s3://${BUCKET}/${PREFIX}: ${TARGET_ISBNS.size}`);
  let token = undefined;
  const keysToDelete = [];
  const foundByIsbn = new Map(); // isbn -> Set(lot/date)
  const affectedLots = new Set();

  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: BUCKET,
      Prefix: PREFIX,
      ContinuationToken: token
    }));
    for (const obj of (res.Contents || [])) {
      const key = obj.Key || '';
      if (!key) continue;
      const parts = key.split('/').filter(Boolean);
      // Expected: Phase-09/<Lot>/<YYYY-MM-DD>/<ISBN>/<file> (or <ISBN>/)
      if (parts.length < 4) continue;
      const lotDir = parts[1];
      const dateDir = parts[2];
      const isbnDir = parts[3];
      const base = isbnDir.replace(/(_Copy\d+|_Part\d+)+$/i, '').trim();

      if (TARGET_ISBNS.has(isbnDir) || TARGET_ISBNS.has(base)) {
        keysToDelete.push(key);
        const matched = TARGET_ISBNS.has(isbnDir) ? isbnDir : base;
        if (!foundByIsbn.has(matched)) foundByIsbn.set(matched, new Set());
        foundByIsbn.get(matched).add(`${lotDir}/${dateDir}/${isbnDir}`);
        affectedLots.add(lotDir);
      }
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  console.log(`Matched ISBNs found on S3: ${foundByIsbn.size} / ${TARGET_ISBNS.size}`);
  console.log(`Total S3 objects to delete: ${keysToDelete.length}`);
  console.log(`Affected Lots: ${Array.from(affectedLots).join(', ') || 'None'}`);

  const notFound = Array.from(TARGET_ISBNS).filter(i => !foundByIsbn.has(i));
  if (notFound.length > 0) {
    console.log(`Not found on Jaguar S3 (${notFound.length}):`, notFound);
  }

  if (keysToDelete.length > 0) {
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
    console.log(`Deleted ${deleted} objects from s3://${BUCKET}/${PREFIX} (Errors: ${errors})`);
  }

  // Clear local S3 Explorer disk caches for affected Jaguar lots
  const dataDir = path.join('backend', 'data');
  if (fs.existsSync(dataDir)) {
    for (const f of fs.readdirSync(dataDir)) {
      if (f.includes('innoscanjagjx1-s3') && f.endsWith('.json')) {
        for (const lot of affectedLots) {
          if (f.includes(lot)) {
            fs.unlinkSync(path.join(dataDir, f));
            console.log(`[Cache] Removed stale cache: ${f}`);
          }
        }
      }
    }
  }
}

run().catch(console.error);
