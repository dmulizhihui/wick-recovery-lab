import { cp, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const input = path.join(root, 'web');
const output = path.join(root, 'dist');
await stat(path.join(input, 'data/index.json'));
await mkdir(output, {recursive:true});
await cp(input, output, {recursive:true});
console.log('Built public website in dist/');
