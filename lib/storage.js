import os from 'node:os';
import path from 'node:path';

export function getDataDir(...subpaths) {
  const base = process.env.VERCEL
    ? path.join(os.tmpdir(), 'pulsewave-data')
    : path.resolve('data');
  return path.join(base, ...subpaths);
}
