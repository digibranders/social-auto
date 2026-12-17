/**
 * Turns a PNG into a JPEG using Chrome alone, so a server needs nothing but the Chrome it already has (no ImageMagick, no sips). The page draws the picture on a white
 * canvas and writes the JPEG into itself; the dumped page is read here. The picture goes in as a data address, so the canvas is never blocked from reading it back.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { measureHtml } from './chrome-render.ts';

export async function pngToJpeg(pngPath: string, jpgPath: string, quality = 0.92): Promise<void> {
  const png = await readFile(pngPath);
  const page = `<!doctype html><meta charset="utf-8"><body><script>
const img=new Image();
img.onload=()=>{const c=document.createElement('canvas');c.width=img.naturalWidth;c.height=img.naturalHeight;const x=c.getContext('2d');x.fillStyle='#fff';x.fillRect(0,0,c.width,c.height);x.drawImage(img,0,0);
 const pre=document.createElement('pre');pre.id='jpeg';pre.textContent=c.toDataURL('image/jpeg',${quality});document.body.append(pre)};
img.onerror=()=>{const pre=document.createElement('pre');pre.id='jpeg-failed';pre.textContent='x';document.body.append(pre)};
img.src='data:image/png;base64,${png.toString('base64')}';
</script></body>`;
  const dump = await measureHtml(page);
  const found = /<pre id="jpeg">data:image\/jpeg;base64,([A-Za-z0-9+/=]+)<\/pre>/.exec(dump);
  if (!found) throw new Error(`could not turn ${pngPath} into a JPEG`);
  await writeFile(jpgPath, Buffer.from(found[1] as string, 'base64'));
}
