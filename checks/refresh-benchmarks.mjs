import { writeFile } from 'node:fs/promises';
import { readLeaderboard } from '../src/terminal-bench.js';

const results = await readLeaderboard();
const file = new URL('../src/terminal-bench.json', import.meta.url);
await writeFile(file, JSON.stringify(results, null, 2) + '\n');
console.log('Saved Terminal-Bench scores for %d models.', Object.keys(results.models).length);
