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
 * The finished post: a colour poster with the name set large in a serif face, the store's photo in an arch, and the price beside the arch. The colour is taken
 * from the photo itself (made dark enough for white words). Words are never placed over the photo and the photo is never covered. A photo is cropped only when
 * almost none of it is lost (under 4%); otherwise the whole photo is shown on its own plain colour. System fonts only (a render never fetches anything).
 */
export function posterHtml(product: Product, photo: string): string {
  const { name } = displayName(product);
  const { from, size } = priceParts(product);
  const amount = priceLabel(product).text.replace(/^From /, '');
  return `<!doctype html><meta charset="utf-8"><style>
:root{--bg:58,46,40;--tone:238,232,222}
html,body{margin:0;width:${CANVAS_SIZE}px;height:${CANVAS_SIZE}px;overflow:hidden;position:relative;background:rgb(var(--bg));color:#fff;font-family:-apple-system,"Segoe UI",Roboto,"Noto Sans","Helvetica Neue",Arial,sans-serif}
*{box-sizing:border-box;margin:0}div,img{position:absolute}
.name{left:64px;top:56px;width:952px;font-family:Georgia,"Times New Roman","Noto Serif",serif;font-weight:700;font-size:112px;line-height:1.02;letter-spacing:-.01em;overflow-wrap:break-word}
#arch{right:56px;bottom:0;width:520px;height:700px;overflow:hidden;background:rgb(var(--tone));border-radius:260px 260px 0 0}
#arch img{left:0;top:0;width:100%;height:100%;object-fit:cover;object-position:center 40%}
#info{left:64px;bottom:64px;width:360px;display:flex;flex-direction:column;gap:6px}
#info div{position:static;display:block}.small{font-size:36px;font-weight:600;opacity:.9}.price{font-size:96px;font-weight:800;line-height:1.02;white-space:nowrap}
</style><body><div class="name fit" data-fit="250" data-min="52">${escapeHtml(name)}</div>
<div id="arch"><img id="ph" src="${escapeHtml(photo)}" alt=""></div>
<div id="info">${from ? '<div class="small">From</div>' : ''}<div class="price fit" data-fit="130" data-min="40">${escapeHtml(amount)}</div>${size ? `<div class="small">${escapeHtml(size)}</div>` : ''}</div>
${POSTER_SCRIPT}</body>`;
}

/** Reads the photo's colours, makes the poster colour dark enough for white words, sizes the arch to the photo, and shrinks any text that does not fit. */
const POSTER_SCRIPT = `<script>addEventListener('load',async()=>{try{
const img=document.getElementById('ph'),arch=document.getElementById('arch'),info=document.getElementById('info'),root=document.documentElement.style;await img.decode();
const N=48,c=document.createElement('canvas');c.width=N;c.height=N;const x=c.getContext('2d');x.drawImage(img,0,0,N,N);const g=x.getImageData(0,0,N,N).data;
let r=0,gg=0,b=0,best=-1,ac=null;for(let i=0;i<g.length;i+=4){r+=g[i];gg+=g[i+1];b+=g[i+2];const mx=Math.max(g[i],g[i+1],g[i+2]),mn=Math.min(g[i],g[i+1],g[i+2]);const s=(mx-mn)*(mx>70&&mx<235?1:.3);if(s>best){best=s;ac=[g[i],g[i+1],g[i+2]]}}
const n=g.length/4,avg=[r/n,gg/n,b/n];const mix=(a,k,w)=>a.map((v,i)=>Math.round(v*(1-w)+k[i]*w));
let col=best>=40?ac:mix(avg,[0,0,0],.4);
const lum=v=>{const f=u=>{u/=255;return u<=.03928?u/12.92:Math.pow((u+.055)/1.055,2.4)};return .2126*f(v[0])+.7152*f(v[1])+.0722*f(v[2])};
for(let k=0;k<40&&1.05/(lum(col)+.05)<4.5;k++)col=col.map(v=>Math.round(v*.92));
root.setProperty('--bg',col.join(','));
const at=(a,b2)=>{const i=(b2*N+a)*4;return[g[i],g[i+1],g[i+2]]};const cs=[at(0,0),at(N-1,0),at(0,N-1),at(N-1,N-1)];
const spread=Math.max(...[0,1,2].map(k=>Math.max(...cs.map(v=>v[k]))-Math.min(...cs.map(v=>v[k]))));const plain=spread<14&&(cs[0][0]+cs[0][1]+cs[0][2])/3>200;
const ar=img.naturalWidth/img.naturalHeight,H=700,W=Math.max(440,Math.min(660,Math.round(H*ar)));
arch.style.width=W+'px';arch.style.height=H+'px';arch.style.borderRadius=(W/2)+'px '+(W/2)+'px 0 0';info.style.width=(1080-56-W-40-64)+'px';
const wide=ar>W/H,kept=wide?(W/H)/ar:ar/(W/H);
arch.style.background='rgb('+(plain?cs[0]:mix(avg,[255,255,255],.8)).join(',')+')';
if(!plain&&kept>=.96){if(wide){const lum2=(a,b2)=>{const i=(b2*N+a)*4;return .3*g[i]+.59*g[i+1]+.11*g[i+2]};const e=new Array(N).fill(0);for(let a=1;a<N-1;a++)for(let b2=1;b2<N-1;b2++)e[a]+=Math.abs(lum2(a+1,b2)-lum2(a-1,b2))+Math.abs(lum2(a,b2+1)-lum2(a,b2-1));
const shown=Math.round(N*kept);let bi=0,bv=-1;for(let o=0;o<=N-shown;o++){let t=0;for(let k=o;k<o+shown;k++)t+=e[k];if(t>bv){bv=t;bi=o}}img.style.objectPosition=(N-shown>0?Math.round(bi/(N-shown)*100):50)+'% center'}}
else{img.style.objectFit='contain';img.style.objectPosition='center'}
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
