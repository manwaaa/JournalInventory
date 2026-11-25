const http = require('http');

function test(query) {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:3001/api/s3/explorer/items?' + query, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          const it = json.items && json.items[0];
          console.log('\n========================================');
          console.log('Query:', query);
          if (!it) {
            console.log('No item found!');
            return resolve();
          }
          console.log(`ISBN: ${it.isbn} | Parts: ${it.parts} | Files: ${it.files?.length} | Status: ${it.status}`);
          console.log('Files:');
          it.files.forEach(f => {
            const fn = typeof f === 'string' ? f : f.filename;
            console.log(` - ${fn}`);
          });
          resolve();
        } catch (e) {
          console.error('Error parsing response:', e.message);
          resolve();
        }
      });
    }).on('error', err => {
      console.error('Request failed:', err.message);
      resolve();
    });
  });
}

function testSingles() {
  return new Promise((resolve) => {
    http.get('http://127.0.0.1:3001/api/s3/explorer/items?bucket=innoscanjagjx1-s3&lotNumber=Lot-156J&limit=10', res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          const singles = json.items.filter(it => it.parts === 1);
          console.log('\n========================================');
          console.log('Singles verified:', singles.length);
          singles.slice(0, 2).forEach(it => {
            console.log(`Single ISBN: ${it.isbn} | Parts: ${it.parts} | Files: ${it.files?.length}`);
            it.files.forEach(f => console.log('   *', typeof f === 'string' ? f : f.filename));
          });
          resolve();
        } catch(e) {
          resolve();
        }
      });
    });
  });
}

async function run() {
  await test('bucket=innoscanjagjx1-s3&lotNumber=Lot-156J&search=2007079157');
  await test('bucket=innoscanjagjx1-s3&lotNumber=Lot-159J&search=5080128790');
  await test('bucket=innoscanjagjx1-s3&lotNumber=Lot-156J&search=2175738935');
  await testSingles();
}

run();
