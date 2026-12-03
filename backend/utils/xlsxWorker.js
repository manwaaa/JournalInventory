import { parentPort, workerData } from 'worker_threads';
import XLSX from 'xlsx';

try {
  const { workbook } = workerData;
  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  parentPort.postMessage({ ok: true, buffer });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err?.message || String(err) });
}
