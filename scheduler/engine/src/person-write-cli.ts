/** Writes first-person LinkedIn posts from a person's material and profile, to look at: `node src/person-write-cli.ts <material> <profile.json> [count]`. Text only, nothing is saved or posted. */
import { readFileSync } from 'node:fs';
import { aiConfigFromEnv } from './ai.ts';
import { cleanMaterial, factsOfMaterial, readMaterialText } from './person-material.ts';
import { assignPersonFacts, writePersonPosts, type PersonProfile } from './person-writer.ts';

const [materialPath, profilePath, countArg] = process.argv.slice(2);
if (materialPath === undefined || profilePath === undefined) {
  console.error('usage: node src/person-write-cli.ts <material> <profile.json> [count]');
  process.exit(2);
}
const profile = JSON.parse(readFileSync(profilePath, 'utf8')) as PersonProfile;
const { lines } = cleanMaterial(await readMaterialText({ path: materialPath }));
const facts = factsOfMaterial('demo', lines, new Date().toISOString());
const assignments = assignPersonFacts(facts, Number(countArg ?? 5));
console.log(`\n${facts.filter((f) => f.status === 'usable').length} usable facts; writing ${assignments.length} posts (held facts are not used until confirmed)\n`);
const result = await writePersonPosts({ ai: aiConfigFromEnv(process.env), profile, assignments });
for (const p of result.posts) {
  console.log(`--- ${p.id} | ${p.pillar} | ${p.headline}`);
  console.log(`    from: ${assignments.find((a) => a.id === p.id)?.facts[0]?.text}`);
  console.log(`\n${p.caption}\n    ${p.hashtags.join(' ')}\n`);
}
for (const l of result.left) console.log(`NOT WRITTEN ${l.id}: ${l.reason}`);
