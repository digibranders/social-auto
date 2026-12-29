import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanMaterial, factsOfMaterial, isPersonFact, readMaterialText, suggestFromResume } from './person-material.ts';

const fixture = (name: string): string => readFileSync(join(import.meta.dirname, 'fixtures', 'person', name), 'utf8');
const have = (tool: string): boolean => { try { execFileSync('which', [tool], { stdio: 'ignore' }); return true; } catch { return false; } };

test('contact details, address, ID and personal details, salary and references never reach a fact', () => {
  const { lines, dropped } = cleanMaterial(fixture('resume-engineer.txt'));
  const all = lines.map((l) => l.text).join('\n');
  for (const secret of ['asha.verma@example.com', '98765', 'linkedin.com', 'Lake View', '411001', '12 March 1991', 'Nationality', 'Married', 'Available on request']) assert.ok(!all.includes(secret), `${secret} must not be kept`);
  assert.ok(dropped.some((d) => d.reason === 'contact'));
  assert.ok(dropped.some((d) => d.reason === 'personal_detail'));
  assert.ok(dropped.some((d) => d.reason === 'private_section'));
  const salary = cleanMaterial(fixture('resume-designer.txt'));
  assert.ok(!salary.lines.some((l) => /salary|ctc|LPA/i.test(l.text)), 'salary is never kept');
});

test('a year range is not mistaken for a phone number', () => {
  const { lines } = cleanMaterial(fixture('resume-designer.txt'));
  assert.ok(lines.some((l) => l.text.startsWith('Designer at Finlo, 2019 - 2022')));
  assert.ok(lines.some((l) => l.text.startsWith('Lead Designer at Plumb Health, 2022 - now')));
});

test('lines are kept under their section, bullets are stripped and wrapped lines are joined', () => {
  const { lines } = cleanMaterial(fixture('resume-engineer.txt'));
  const summary = lines.filter((l) => l.section === 'summary').map((l) => l.text).join(' ');
  assert.match(summary, /nine years of experience building payment and logistics systems for growing product companies/);
  const bullet = lines.find((l) => l.text.includes('event-driven design'));
  assert.equal(bullet?.section, 'experience');
  assert.ok(!bullet?.text.startsWith('•'));
  assert.ok(lines.some((l) => l.section === 'interests' && l.text.includes('Trail running')));
});

test('every fact quotes the person\'s own words and comes from person material', () => {
  const { lines } = cleanMaterial(fixture('resume-engineer.txt'));
  const facts = factsOfMaterial('p1', lines, '2026-12-21T00:00:00Z');
  assert.ok(facts.length >= 10);
  const material = lines.map((l) => l.text).join('\n');
  for (const f of facts) {
    assert.ok(isPersonFact(f));
    assert.ok(material.includes(f.source.quote), `quote not from the material: ${f.source.quote}`);
    assert.equal(f.source.url, 'person-material:p1');
  }
  assert.equal(new Set(facts.map((f) => f.id)).size, facts.length, 'fact ids are unique');
});

test('an award, a result and a count are kept but held until the person confirms them', () => {
  const { lines } = cleanMaterial(fixture('resume-engineer.txt'));
  const facts = factsOfMaterial('p1', lines, '2026-12-21T00:00:00Z');
  const status = (needle: string): string | undefined => facts.find((f) => f.text.includes(needle))?.status;
  assert.equal(status('Best Engineer award'), 'needs_review');
  assert.equal(status('Reduced checkout errors by 38%'), 'needs_review');
  assert.equal(status('1,200 delivery partners'), 'needs_review');
  assert.equal(status('Mentored four junior engineers'), 'usable');
  assert.equal(status('Speaker at GopherCon'), 'usable');
});

test('a short about-me text with no headings is read as the person\'s own sentences', () => {
  const { lines, dropped } = cleanMaterial(fixture('about-founder.txt'));
  assert.equal(dropped.length, 0);
  assert.ok(lines.length >= 2 && lines.every((l) => l.section === 'other'));
});

test('a file that is not a PDF, Word or text file is refused with a plain sentence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pm-'));
  try {
    const file = join(dir, 'resume.pages');
    writeFileSync(file, 'x');
    await assert.rejects(readMaterialText({ path: file }), /cannot be read: use a PDF, a Word/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a Word file is read to the same lines as the text', { skip: have('zip') && have('unzip') ? false : 'zip or unzip is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pm-'));
  try {
    const xml = `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${['SKILLS', 'Go, Python &amp; PostgreSQL, system design', 'INTERESTS', 'Trail running and chess at weekends'].map((t) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`;
    execFileSync('mkdir', ['-p', join(dir, 'x', 'word')]);
    writeFileSync(join(dir, 'x', 'word', 'document.xml'), xml);
    execFileSync('zip', ['-qr', join(dir, 'resume.docx'), 'word'], { cwd: join(dir, 'x') });
    const { lines } = cleanMaterial(await readMaterialText({ path: join(dir, 'resume.docx') }));
    assert.deepEqual(lines.map((l) => [l.section, l.text]), [['skills', 'Go, Python & PostgreSQL, system design'], ['interests', 'Trail running and chess at weekends']]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a PDF is read to text', { skip: have('pdftotext') && existsSync('/usr/sbin/cupsfilter') ? false : 'pdftotext or cupsfilter is not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pm-'));
  try {
    writeFileSync(join(dir, 'r.txt'), 'SKILLS\nGo, Python, PostgreSQL, system design\n');
    writeFileSync(join(dir, 'r.pdf'), execFileSync('cupsfilter', [join(dir, 'r.txt')], { stdio: ['ignore', 'pipe', 'ignore'] }));
    const { lines } = cleanMaterial(await readMaterialText({ path: join(dir, 'r.pdf') }));
    assert.deepEqual(lines.map((l) => l.section), ['skills']);
    assert.match(lines[0]?.text ?? '', /PostgreSQL/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a resume fills the name, the title, what they are known for and their interests, and nothing private', () => {
  const engineer = suggestFromResume(fixture('resume-engineer.txt'));
  assert.equal(engineer.name, 'Asha Verma');
  assert.equal(engineer.role, 'Senior Backend Engineer');
  assert.match(engineer.knownFor, /^Backend engineer with nine years/);
  assert.match(engineer.about, /Trail running/);
  for (const value of Object.values(engineer)) assert.doesNotMatch(value, /@|98765|Lake View|1991|linkedin/);
  const designer = suggestFromResume(fixture('resume-designer.txt'));
  assert.deepEqual([designer.name, designer.role], ['Rohan Mehta', 'Product Designer']);
  assert.ok(designer.knownFor.length <= 240);
  // Nothing is made up for a text that does not say it.
  assert.deepEqual(suggestFromResume(fixture('about-founder.txt')).name, '');
});

test('a link is never kept, but the words around it are; a company or a tool with a dot in its name is not a link', () => {
  const { lines, dropped } = cleanMaterial(['Portfolio: ashaverma.dev | github.com/asha', '', 'EXPERIENCE', '• Backend Engineer at Booking.com, 2019 to 2022', '• Built a retry library used by our team (https://github.com/asha/retry)', '• Wrote a guide on payments, see www.ashaverma.dev/payments for more', '• Spoke at a meetup about queues - medium.com/@asha/queues', '• Website: ashaverma.dev', 'SKILLS', 'Node.js, Socket.io, ASP.NET, CI/CD, PostgreSQL'].join('\n'));
  assert.deepEqual(lines.map((l) => l.text), ['Backend Engineer at Booking.com, 2019 to 2022', 'Built a retry library used by our team', 'Wrote a guide on payments', 'Spoke at a meetup about queues', 'Node.js, Socket.io, ASP.NET, CI/CD, PostgreSQL']);
  assert.equal(dropped.filter((d) => d.reason === 'link').length, 5);
  // An email address still takes the whole line with it.
  assert.equal(cleanMaterial('Write to me about payments at asha@example.com').lines.length, 0);
});

test('a broken PDF or Word file, or a server without the reader, gets a plain sentence and never a command or a path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pm-'));
  const path = process.env['PATH'];
  try {
    for (const name of ['resume.pdf', 'resume.docx']) {
      const file = join(dir, name);
      writeFileSync(file, 'not really that kind of file');
      const plain = async (): Promise<string> => readMaterialText({ path: file }).then(() => 'read', (error: Error) => error.message);
      const broken = await plain();
      process.env['PATH'] = dir;
      const missing = await plain();
      process.env['PATH'] = path;
      for (const words of [broken, missing]) assert.doesNotMatch(words, /Command|ENOENT|spawn|\/tmp|\/var|pdftotext|unzip/);
      assert.match(missing, /cannot be read just now/);
    }
  } finally { process.env['PATH'] = path; rmSync(dir, { recursive: true, force: true }); }
});
