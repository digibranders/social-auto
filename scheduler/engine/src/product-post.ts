/** A product post made without any AI: the store's own photo in a fixed layout, with name and price set by code. */
import { CANVAS_SIZE } from './layout.ts';
import { escapeHtml } from './content.ts';
import { eligibility, priceLabel, type Product } from './store-products.ts';

const SIZE_IN_NAME = /\s*\(([^)]*\d\s?(?:g|gm|kg|ml|l)\b[^)]*)\)/i;
const MAX_NAME = 30;

/** The name shown on a poster: a size written in brackets is taken out (it is shown as the size), and a long title is cut at the store's own separator, never reworded. */
export function displayName(product: Pick<Product, 'title'>): { name: string; size: string } {
  const bracket = product.title.match(SIZE_IN_NAME);
  const clean = product.title.replace(SIZE_IN_NAME, '').trim();
  const cut = clean.length <= MAX_NAME ? clean : (clean.split(/\s\|\s|\s?-\s|\swith\s/i)[0] ?? clean).trim();
  // A cut that leaves almost nothing is worse than the whole title.
  const name = cut.length >= 8 ? cut : clean;
  return { name, size: bracket?.[1]?.trim() ?? '' };
}

/** What the price block says: the amount without the rupee sign, whether it starts at that amount, and the pack size of the cheapest option when it is a weight or volume. */
export function priceParts(product: Product): { amount: string; from: boolean; size: string } {
  const label = priceLabel(product);
  const priced = product.variants.filter((v) => v.price === label.minor && v.available);
  const option = (priced[0] ?? product.variants.find((v) => v.price === label.minor))?.name ?? '';
  const size = /\d\s?(?:g|gm|kg|ml|l)\b/i.test(option) ? option : displayName(product).size;
  return { amount: label.text.replace(/^From /, '').replace(/^\D+/, ''), from: label.text.startsWith('From '), size };
}

/**
 * The finished post: the store's photo above, a white strip below with the name on the left and the price on the right. Words are always on a flat colour,
 * never on the photo. System fonts only (a render never fetches anything). A script in the page shrinks text that does not fit, shows a photo on a plain
 * light background whole on that colour, and otherwise fills the space, choosing the part of the photo with the most detail.
 */
export function posterHtml(product: Product, photo: string): string {
  const { name } = displayName(product);
  const { amount, from, size } = priceParts(product);
  const sub = size ? `<div class="flow muted">${escapeHtml(size)}</div>` : '';
  return `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;width:${CANVAS_SIZE}px;height:${CANVAS_SIZE}px;overflow:hidden;position:relative;background:#fff;color:#141414;font-family:-apple-system,"Segoe UI",Roboto,"Noto Sans","Helvetica Neue",Arial,sans-serif;font-variant-numeric:lining-nums tabular-nums}
*{box-sizing:border-box;margin:0}div,img{position:absolute}.pw{left:0;top:0;width:1080px;height:850px;overflow:hidden}.pw img{width:100%;height:100%;object-fit:cover;object-position:center 30%}
.strip{left:0;top:850px;width:1080px;height:230px;background:#fff}.flow{position:static;display:block}.muted{font-size:34px;font-weight:500;color:#5b5b5b}
</style><body><div class="pw"><img src="${escapeHtml(photo)}" alt=""></div>
<div class="strip"><div style="left:56px;top:0;bottom:0;width:560px;display:flex;flex-direction:column;justify-content:center;gap:8px"><div class="flow fit" data-fit="112" data-min="38" style="font-size:48px;line-height:1.15;font-weight:600">${escapeHtml(name).replace(/(\w)-(\w)/g, '$1&#8209;$2')}</div>${sub}</div>
<div style="right:56px;top:0;bottom:0;width:380px;display:flex;flex-direction:column;justify-content:center;align-items:flex-end">${from ? '<div class="flow muted">From</div>' : ''}<div class="flow fit" data-fit="130" data-min="64" style="width:380px;text-align:right;white-space:nowrap;font-size:104px;line-height:1.05;font-weight:800;letter-spacing:-.02em">₹${escapeHtml(amount)}</div></div></div>
${FIT_SCRIPT}</body>`;
}

const FIT_SCRIPT = `<script>addEventListener('load',async()=>{try{
const img=document.querySelector('.pw img');await img.decode();
const N=64,c=document.createElement('canvas');c.width=N;c.height=N;const x=c.getContext('2d');x.drawImage(img,0,0,N,N);const g=x.getImageData(0,0,N,N).data;
const at=(a,b)=>{const i=(b*N+a)*4;return[g[i],g[i+1],g[i+2]]};const cs=[at(0,0),at(N-1,0),at(0,19),at(N-1,19)];
const spread=Math.max(...[0,1,2].map(k=>Math.max(...cs.map(v=>v[k]))-Math.min(...cs.map(v=>v[k]))));const bg=[0,1,2].map(k=>Math.round(cs.reduce((s,v)=>s+v[k],0)/4));
const box=img.parentElement.getBoundingClientRect();const ar=img.naturalWidth/img.naturalHeight,br=box.width/box.height;
if(spread<14&&(bg[0]+bg[1]+bg[2])/3>200){img.parentElement.style.background='rgb('+bg+')';img.style.objectFit='contain';img.style.objectPosition='center'}
else if(Math.abs(ar-br)>.03){const lum=(a,b)=>{const i=(b*N+a)*4;return .3*g[i]+.59*g[i+1]+.11*g[i+2]};const vertical=ar<br;const energy=new Array(N).fill(0);
 for(let a=1;a<N-1;a++)for(let b=1;b<N-1;b++){energy[vertical?b:a]+=Math.abs(lum(a+1,b)-lum(a-1,b))+Math.abs(lum(a,b+1)-lum(a,b-1))}
 const shown=Math.round(N*(vertical?ar/br:br/ar));let best=0,bv=-1;for(let o=0;o<=N-shown;o++){let t=0;for(let k=o;k<o+shown;k++)t+=energy[k];if(t>bv){bv=t;best=o}}
 const pct=N-shown>0?Math.round(best/(N-shown)*85):50;img.style.objectPosition=vertical?'center '+pct+'%':pct+'% center'}
for(const el of document.querySelectorAll('.fit')){let s=parseFloat(getComputedStyle(el).fontSize);const min=Number(el.dataset.min||30);while((el.scrollWidth>el.clientWidth+1||el.scrollHeight>Number(el.dataset.fit))&&s>min){s-=2;el.style.fontSize=s+'px'}}
}catch(e){}});</script>`;

/** The store's own words only: its name for the product and the first sentence of its description. */
export function caption(product: Product): string {
  const first = product.description.match(/^.{10,180}?[.!?](?=\s|$)/)?.[0] ?? '';
  const name = product.by ? `${product.title} by ${product.by}` : product.title;
  return `${[name, first].filter(Boolean).join('\n')}\n\n${priceLabel(product).text} · ${product.url}`;
}

/** Products to post next: one from each category before a second from any. */
export function pickProducts(products: Product[], count: number, options: { minImage?: number } = {}): Product[] {
  const groups = new Map<string, Product[]>();
  for (const product of products) {
    if (eligibility(product, options) !== null) continue;
    groups.set(product.category, [...(groups.get(product.category) ?? []), product]);
  }
  const picked: Product[] = [];
  for (let round = 0; picked.length < count; round++) {
    const row = [...groups.values()].flatMap((group) => (group[round] ? [group[round]!] : []));
    if (!row.length) break;
    picked.push(...row.slice(0, count - picked.length));
  }
  return picked;
}

/** BigCommerce names the size in the address, and its pages often point at a small one. */
export const largerPhoto = (url: string): string => url.replace(/(\.bigcommerce\.com\/.*\/images\/stencil\/)[^/]+\//, '$11280x1280/');

export function imageSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (bytes.length >= 30 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    const kind = bytes.toString('latin1', 12, 16);
    if (kind === 'VP8X') return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
    if (kind === 'VP8 ') return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') {
      const bits = bytes.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    return null;
  }
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let at = 2; at + 9 < bytes.length && bytes[at] === 0xff; ) {
      const marker = bytes[at + 1]!;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
      at += 2 + bytes.readUInt16BE(at + 2);
    }
  }
  return null;
}
