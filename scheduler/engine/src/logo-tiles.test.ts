// The blank tiles a painting leaves for the logos: found where they were painted, and turned into the real logos there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureSettled } from './chrome-render.ts';
import { blankTiles, MASK_SIZE, tiledHtml, tilesIn, type Point } from './logo-tiles.ts';

/** A mask with these four-sided shapes filled in. */
function maskOf(...shapes: Point[][]): string {
  const inside = (x: number, y: number, s: Point[]): boolean => s.every((a, i) => { const b = s[(i + 1) % s.length]!; return (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) >= 0; });
  let out = '';
  for (let y = 0; y < MASK_SIZE; y += 1) for (let x = 0; x < MASK_SIZE; x += 1) out += shapes.some((s) => inside(x * 2, y * 2, s)) ? '1' : '0';
  return out;
}
const box = (x: number, y: number, size: number): Point[] => [[x, y], [x + size, y], [x + size, y + size], [x, y + size]];
const near = (a: Point, b: Point): boolean => Math.hypot(a[0] - b[0], a[1] - b[1]) <= 6;

test('each tile is found where it was painted, also a tilted one, in reading order; what is too small to read and long bars are none', () => {
  const tilted: Point[] = [[600, 400], [730, 420], [712, 548], [582, 530]];
  const tiles = tilesIn(maskOf(tilted, box(300, 410, 120), box(100, 100, 14), box(800, 100, 46), box(200, 800, 110)));
  assert.equal(tiles.length, 3);
  assert.ok(near(tiles[0]![0], [300, 410]) && near(tiles[1]![0], [600, 400]) && near(tiles[2]![0], [200, 800]), JSON.stringify(tiles));
  tilted.forEach((corner, i) => assert.ok(near(tiles[1]![i]!, corner), `${tiles[1]![i]} is not ${corner}`));
  assert.deepEqual(tilesIn(maskOf([[100, 100], [700, 100], [700, 190], [100, 190]])), [], 'a bar is no tile');
  const flat: Point[] = [[300, 900], [400, 900], [390, 960], [285, 960]];
  assert.equal(tilesIn(maskOf(flat)).length, 1, 'a sticker that lies flat is one too');
  assert.deepEqual(tilesIn('0'.repeat(MASK_SIZE * MASK_SIZE)), []);
});

test('real Chrome: the painted tiles become the real logos in their place, nothing of the marking colour is left, and a pink thing is left alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'logo-tiles-'));
  try {
    const painting = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><rect width="1024" height="1024" fill="#7a9a80"/><rect x="200" y="300" width="130" height="130" rx="24" fill="#f808f0"/><rect x="420" y="300" width="130" height="130" rx="24" fill="#ff00ff"/><rect x="700" y="700" width="160" height="160" fill="#e9a0b4"/></svg>').toString('base64')}`;
    const { tiles, picture } = await blankTiles(painting, 2);
    assert.equal(tiles.length, 2);
    const html = tiledHtml(picture, tiles, [{ name: 'Python', logo: { colour: '#3776AB', path: 'M2 2h20v20H2z' } }, { name: '<AWS>' }]);
    assert.ok(html.includes('#3776AB') && html.includes('&lt;AWS&gt;') && !/https?:|<script/.test(html), 'a finished page: nothing is left to run or to load');
    const png = join(dir, 'out.png');
    await captureSettled(html, png);
    assert.deepEqual((await blankTiles(`data:image/png;base64,${readFileSync(png).toString('base64')}`, 2)).tiles, []);
    assert.equal((await blankTiles(painting, 3)).picture, painting, 'a painting with too few tiles is not touched');
    assert.notEqual((await blankTiles(painting, 1)).picture, painting, 'one logo may stand on each of several things');
    assert.equal(tiledHtml(picture, tiles, [{ name: 'Python', logo: { colour: '#3776AB', path: 'M2 2h20v20H2z' } }]).match(/#3776AB/g)?.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
