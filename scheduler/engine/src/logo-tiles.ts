/**
 * Logos that belong to the painting. The picture model cannot draw a logo right, and one laid over a finished picture looks stuck on. So it paints blank tiles of one marking colour on the thing itself, where
 * logos would really be (icons on a screen, stickers on a cover). Here they are found, their paint is turned white with its edges and brush marks kept, and each real logo is set on its tile at the tile's own slant.
 */
import { measureHtml } from './chrome-render.ts';
import { escapeHtml } from './content.ts';
import { logoFace, type NamedTool } from './tool-logos.ts';

export type Point = readonly [number, number];
/** The corners of a tile in pixels of 1080: top left, top right, bottom right, bottom left. */
export type Tile = readonly [Point, Point, Point, Point];

/** What the painter is asked for: no thing of an ordinary scene has this colour. */
export const MARKING = 'pure bright magenta (#FF00FF)';
export const MASK_SIZE = 540;
const SCALE = 1080 / MASK_SIZE;
/** Smaller than this, in pixels of 1080, a logo cannot be read on a phone. */
const SMALLEST_SIDE = 60;
/** Larger than this it is the subject of the picture and no longer a logo on it. */
const LARGEST_SIDE = 230;

/** How much of the marking colour is in a point: 0 to 255. Used in the pages below. */
const MARKED = 'const marked = (d, i) => Math.min(d[i], d[i + 2]) - d[i + 1];';

/**
 * Runs a script over the picture in Chrome and gives back what it wrote. The script starts when the picture has loaded, which Chrome waits for; a page that was closed too early has written nothing and is opened again.
 */
async function overPicture(picture: string, size: number, script: string): Promise<string> {
  const html = `<!doctype html><html><body><pre id="out"></pre><img id="p" src="${escapeHtml(picture)}"><script>
window.onload = () => {
  const c = document.createElement('canvas');
  c.width = c.height = ${size};
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(document.getElementById('p'), 0, 0, ${size}, ${size});
  ${MARKED}
  const run = () => { ${script} };
  document.getElementById('out').textContent = run() + ';';
  document.getElementById('p').remove();
};
</script></body></html>`;
  for (let n = 0; n < 3; n += 1) {
    const out = /<pre id="out">([^<]+);<\/pre>/.exec(await measureHtml(html))?.[1];
    if (out !== undefined) return out;
  }
  throw new Error('the painting could not be looked over for its tiles');
}

/** Which points of the picture have the marking colour, as a text of 0 and 1. */
const maskOf = (picture: string): Promise<string> => overPicture(picture, MASK_SIZE, `
  const d = g.getImageData(0, 0, ${MASK_SIZE}, ${MASK_SIZE}).data;
  let out = '';
  for (let i = 0; i < d.length; i += 4) out += marked(d, i) > 95 && d[i] > 150 && d[i + 2] > 130 ? '1' : '0';
  return out;`);

/** The tiles in a mask, in reading order. Whatever is too small, too large or not a tile in shape is left out. */
export function tilesIn(mask: string): Tile[] {
  const seen = new Uint8Array(mask.length);
  const tiles: Tile[] = [];
  for (let start = 0; start < mask.length; start += 1) {
    if (seen[start] === 1 || mask[start] !== '1') continue;
    const stack = [start];
    seen[start] = 1;
    const points: Point[] = [];
    while (stack.length > 0) {
      const at = stack.pop() as number;
      const x = at % MASK_SIZE;
      const y = (at - x) / MASK_SIZE;
      points.push([x, y]);
      for (const next of [x > 0 ? at - 1 : -1, x < MASK_SIZE - 1 ? at + 1 : -1, at - MASK_SIZE, at + MASK_SIZE]) {
        if (next < 0 || next >= mask.length || seen[next] === 1 || mask[next] !== '1') continue;
        seen[next] = 1;
        stack.push(next);
      }
    }
    const tile = tileOf(points);
    if (tile !== null) tiles.push(tile);
  }
  const middle = (t: Tile): Point => [(t[0][0] + t[2][0]) / 2, (t[0][1] + t[2][1]) / 2];
  // Two tiles stand in one row when the middle of one is within half a tile of the other's.
  const height = Math.max(0, ...tiles.map((t) => t[3][1] - t[0][1]));
  const rows: Tile[][] = [];
  for (const tile of tiles.sort((a, b) => middle(a)[1] - middle(b)[1])) {
    const row = rows.at(-1);
    if (row?.[0] !== undefined && middle(tile)[1] - middle(row[0])[1] < height / 2) row.push(tile);
    else rows.push([tile]);
  }
  return rows.flatMap((row) => row.sort((a, b) => middle(a)[0] - middle(b)[0]));
}

/** The four corners of one patch of the marking colour, or null when it is no tile. */
function tileOf(points: readonly Point[]): Tile | null {
  if (points.length * SCALE ** 2 < SMALLEST_SIDE ** 2 * 0.8) return null;
  // A corner is the point farthest out to it; a rounded one has several, and their middle is taken.
  const corner = (dx: number, dy: number): Point => {
    let far = -Infinity;
    for (const [x, y] of points) far = Math.max(far, x * dx + y * dy);
    const out = points.filter(([x, y]) => x * dx + y * dy >= far - 0.5);
    return [(out.reduce((sum, p) => sum + p[0], 0) / out.length + 0.5) * SCALE, (out.reduce((sum, p) => sum + p[1], 0) / out.length + 0.5) * SCALE];
  };
  const tile: Tile = [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)];
  const side = (a: number, b: number): number => Math.hypot(tile[a]![0] - tile[b]![0], tile[a]![1] - tile[b]![1]);
  const sides = [side(0, 1), side(1, 2), side(2, 3), side(3, 0)];
  const [low, high] = [Math.min(...sides), Math.max(...sides)];
  if (low < SMALLEST_SIDE * 0.75 || high > LARGEST_SIDE || high / low > 2) return null;
  // The patch must fill its corners: something in front of a tile, or two that run together, does not.
  const area = Math.abs(tile.reduce((sum, p, i) => { const q = tile[(i + 1) % 4]!; return sum + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;
  const filled = (points.length * SCALE ** 2) / area;
  return filled > 0.85 && filled < 1.5 ? tile : null;
}

/** The picture with the paint of its tiles turned white. The rim, where the marking has run into the paint around it, is first painted over with that paint, so nothing of it is left. */
function whitened(picture: string, tiles: readonly Tile[]): Promise<string> {
  const areas = tiles.map((t) => { const [xs, ys] = [t.map((p) => p[0]), t.map((p) => p[1])]; return [Math.min(...xs) - 30, Math.min(...ys) - 30, Math.max(...xs) + 30, Math.max(...ys) + 30].map((v) => Math.round(Math.min(1080, Math.max(0, v)))); });
  return overPicture(picture, 1080, `
  for (const [x0, y0, x1, y1] of ${JSON.stringify(areas)}) {
    const [w, h] = [x1 - x0, y1 - y0];
    const part = g.getImageData(x0, y0, w, h);
    const d = part.data;
    const around = (at, reach, see) => { const x = at % w, y = (at - x) / w; for (let b = Math.max(0, y - reach); b <= Math.min(h - 1, y + reach); b++) for (let a = Math.max(0, x - reach); a <= Math.min(w - 1, x + reach); a++) see(b * w + a); };
    const tile = new Float32Array(w * h), dirty = new Uint8Array(w * h);
    for (let at = 0; at < tile.length; at++) if (marked(d, at * 4) > 70) { tile[at] = 1; around(at, 5, (n) => { dirty[n] = 1; }); }
    const light = new Float32Array(w * h);
    for (let at = 0; at < tile.length; at++) light[at] = Math.max(d[at * 4], d[at * 4 + 2]) / 255;
    // The paint around it grows inward over the rim.
    for (let ring = 0; ring < 14; ring++) {
      const now = [];
      for (let at = 0; at < dirty.length; at++) {
        if (!dirty[at]) continue;
        let n = 0; const sum = [0, 0, 0];
        around(at, 1, (o) => { if (!dirty[o]) { n++; for (let k = 0; k < 3; k++) sum[k] += d[o * 4 + k]; } });
        if (n > 0) now.push([at, sum.map((s) => s / n)]);
      }
      for (const [at, colour] of now) { dirty[at] = 0; for (let k = 0; k < 3; k++) d[at * 4 + k] = colour[k]; }
    }
    const soft = new Float32Array(w * h), shade = new Float32Array(w * h);
    for (let at = 0; at < tile.length; at++) { let n = 0, s = 0; around(at, 1, (o) => { n++; s += tile[o]; }); soft[at] = s / n; }
    for (let at = 0; at < tile.length; at++) { let n = 0, s = 0; around(at, 4, (o) => { n++; s += o >= 3 * w ? tile[o - 3 * w] : 0; }); shade[at] = s / n; }
    for (let at = 0; at < tile.length; at++) {
      const paint = tile[at] ? 0.93 + 0.07 * light[at] : 0.98;
      [253, 251, 246].forEach((white, k) => { d[at * 4 + k] = white * paint * soft[at] + d[at * 4 + k] * (1 - 0.3 * shade[at]) * (1 - soft[at]); });
    }
    g.putImageData(part, x0, y0);
  }
  return c.toDataURL('image/jpeg', 0.95);`);
}

/** Whether each logo has its place. One logo alone may stand on several things, as on the three phones that all run the same app. */
export const enough = (found: number, wanted: number): boolean => found === wanted || (wanted === 1 && found > 1 && found <= 4);

/** The blank tiles painted on a picture, and the picture with them turned white when they are enough. */
export async function blankTiles(picture: string, wanted: number): Promise<{ tiles: Tile[]; picture: string }> {
  const tiles = tilesIn(await maskOf(picture));
  return { tiles, picture: enough(tiles.length, wanted) ? await whitened(picture, tiles) : picture };
}

/** The side of the square a logo is drawn on before it is laid on its tile. */
const FACE = 200;

/** The CSS that lays a square of FACE on the four corners. */
function slant(tile: Tile): string {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = tile;
  const [dx1, dx2, dx3] = [x1 - x2, x3 - x2, x0 - x1 + x2 - x3];
  const [dy1, dy2, dy3] = [y1 - y2, y3 - y2, y0 - y1 + y2 - y3];
  const det = dx1 * dy2 - dx2 * dy1;
  const g = (dx3 * dy2 - dx2 * dy3) / det;
  const h = (dx1 * dy3 - dx3 * dy1) / det;
  const m = [x1 - x0 + g * x1, y1 - y0 + g * y1, 0, g, x3 - x0 + h * x3, y3 - y0 + h * y3, 0, h, 0, 0, FACE, 0, x0 * FACE, y0 * FACE, 0, FACE].map((v) => Number((v / FACE).toFixed(7)));
  return `matrix3d(${m.join(',')})`;
}

/** The finished picture: the logos on its white tiles, in the order of the post. */
export function tiledHtml(picture: string, tiles: readonly Tile[], tools: readonly NamedTool[]): string {
  const faces = tiles.map((tile, i) => { const tool = tools[i] ?? tools[0]; return tool === undefined ? '' : `<div role="img" aria-label="${escapeHtml(tool.name)}" style="position:absolute;left:0;top:0;width:${FACE}px;height:${FACE}px;transform-origin:0 0;transform:${slant(tile)};display:flex;align-items:center;justify-content:center">${logoFace(tool, FACE)}</div>`; });
  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{margin:0;padding:0}html,body{width:1080px;height:1080px;overflow:hidden}img{display:block;width:1080px;height:1080px;object-fit:cover}
</style></head><body><img src="${escapeHtml(picture)}" alt="">${faces.join('')}</body></html>`;
}
