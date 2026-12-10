import fs from 'fs';
import path from 'path';
import { S3Client, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';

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
const keys = [
  'innoscanmussgp1/JournalVerificationImages/2026-12-09/6379688463/6379688463_front cover.jpg',
  'innoscanmussgp1/JournalVerificationImages/2026-12-09/6379688463/6379688463_box a.jpg'
];

async function run() {
  const outDir = path.resolve('C:/Users/2PH3776/.gemini/antigravity/brain/90b309ef-3417-43a7-924d-86b7b1cba3b8/scratch');
  fs.mkdirSync(outDir, { recursive: true });

  for (const key of keys) {
    const head = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    console.log('HEAD:', key, '| LastModified:', head.LastModified, '| Metadata:', head.Metadata);

    const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    const chunks = [];
    for await (const c of res.Body) chunks.push(c);
    const outPath = path.join(outDir, path.basename(key));
    fs.writeFileSync(outPath, Buffer.concat(chunks));
    console.log('Saved sample image:', outPath);
  }
}

run().catch(console.error);
