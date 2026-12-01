import fs from 'node:fs';
import path from 'node:path';
import { syncAndMergeClients } from '../src/merger.js';

const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envPath);
}

const outDir = path.resolve(process.cwd(), 'dist');
fs.mkdirSync(outDir, { recursive: true });

const result = await syncAndMergeClients();
const json = JSON.stringify(result, null, 2);

fs.writeFileSync(path.join(outDir, 'result.json'), `${json}\n`, 'utf8');
fs.writeFileSync(path.join(outDir, '.nojekyll'), '', 'utf8');

console.log('Generated dist/result.json:', result.stats);
