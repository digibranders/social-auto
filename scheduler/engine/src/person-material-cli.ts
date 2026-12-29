/** Shows what would be kept and dropped from a person's material: `node src/person-material-cli.ts <file or "-" for stdin>`. Nothing is saved. */
import { readFileSync } from 'node:fs';
import { cleanMaterial, factsOfMaterial, readMaterialText } from './person-material.ts';

const arg = process.argv[2];
if (arg === undefined) {
  console.error('usage: node src/person-material-cli.ts <file | ->');
  process.exit(2);
}
const raw = await readMaterialText(arg === '-' ? { text: readFileSync(0, 'utf8') } : { path: arg });
const { lines, dropped } = cleanMaterial(raw);
const facts = factsOfMaterial('demo', lines, new Date().toISOString());
console.log(`\nKEPT ${facts.length} facts (from ${lines.length} lines)\n`);
for (const f of facts) console.log(`  [${f.source.heading.padEnd(12)}] ${f.status === 'usable' ? 'usable      ' : 'CONFIRM FIRST'}  ${f.text}`);
console.log(`\nDROPPED ${dropped.length} lines (never used, never shown to the writer)\n`);
for (const d of dropped) console.log(`  [${d.reason.padEnd(16)}] ${d.text.slice(0, 90)}`);
