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

export type PosterStyle = 'arch' | 'band' | 'gallery' | 'catalogue';
const STYLE_ORDER: readonly PosterStyle[] = ['arch', 'band', 'gallery', 'catalogue'];

/** The style of the n-th post of a batch: the four take turns so neighbouring posts differ, and a wide photo (which sits badly in an arch) gets the gallery frame instead. */
export function posterStyleFor(index: number, size: { width: number; height: number } | null): PosterStyle {
  const turn = STYLE_ORDER[((index % STYLE_ORDER.length) + STYLE_ORDER.length) % STYLE_ORDER.length] as PosterStyle;
  const wide = size !== null && size.width / size.height > 1.3;
  return wide && turn === 'arch' ? 'gallery' : turn;
}

const POSTER_CSS = `
:root{--bg:58,46,40;--tone:238,232,222;--deep:40,30,25}
html,body{margin:0;width:${CANVAS_SIZE}px;height:${CANVAS_SIZE}px;overflow:hidden;position:relative;font-family:-apple-system,"Segoe UI",Roboto,"Noto Sans","Helvetica Neue",Arial,sans-serif}
*{box-sizing:border-box;margin:0}div,img{position:absolute}.flow{position:static;display:block}
.serif{font-family:Georgia,"Times New Roman","Noto Serif",serif}
.frame{overflow:hidden;background:rgb(var(--tone))}.frame img{left:0;top:0;width:100%;height:100%;object-fit:cover;object-position:center 40%}
.small{font-size:36px;font-weight:600;opacity:.85}.dark{color:rgb(var(--deep))}.light{color:#fff}
body{visibility:hidden}`;

/**
 * The finished post, in one of four styles (see posterStyleFor). In every style the colours come from the product's own photo (dark enough for white words,
 * or for dark words on the light tints), words are never placed over the photo, and the photo is never covered. A photo is cropped only when under 4% would
 * be lost; otherwise the whole photo is shown on its own background. System fonts only (a render never fetches anything).
 */
export function posterHtml(product: Product, photo: string, style: PosterStyle = 'arch'): string {
  const { name } = displayName(product);
  const { from, size } = priceParts(product);
  const amount = escapeHtml(priceLabel(product).text.replace(/^From /, ''));
  const img = `<img id="ph" src="${escapeHtml(photo)}" alt="">`;
  const n = escapeHtml(name);
  const sz = size ? escapeHtml(size) : '';
  const fromTag = from ? '<div class="flow small">From</div>' : '';
  const layouts: Record<PosterStyle, { css: string; body: string }> = {
    arch: {
      css: `body{background:rgb(var(--bg));color:#fff}
.name{left:64px;top:56px;width:952px;font-weight:700;font-size:112px;line-height:1.02;letter-spacing:-.01em;overflow-wrap:break-word}
#frame{right:56px;bottom:0;width:520px;height:700px;border-radius:260px 260px 0 0}
#info{left:64px;bottom:64px;width:360px}.price{font-size:96px;font-weight:800;line-height:1.02;white-space:nowrap}`,
      body: `<div class="name serif fit" data-fit="250" data-min="52">${n}</div><div id="frame" class="frame" data-kind="arch">${img}</div>
<div id="info">${fromTag}<div class="flow price fit" data-fit="130" data-min="40">${amount}</div>${sz ? `<div class="flow small">${sz}</div>` : ''}</div>`,
    },
    band: {
      css: `body{background:rgb(var(--bg));color:#fff}
#frame{left:0;top:0;width:1080px;height:790px}
.col{left:56px;top:810px;width:700px;height:240px;display:flex;flex-direction:column;justify-content:center}.col .name{position:static;font-weight:700;font-size:76px;line-height:1.04}
#sticker{right:56px;top:840px;width:200px;height:200px;border-radius:50%;background:#fff;color:rgb(var(--bg));transform:rotate(-8deg);display:flex;flex-direction:column;align-items:center;justify-content:center;box-shadow:0 8px 20px rgba(0,0,0,.3)}
#sticker .small{font-size:26px;color:rgb(var(--bg));opacity:1}#sticker .price{width:160px;text-align:center;font-size:60px;font-weight:800;white-space:nowrap}`,
      body: `<div id="frame" class="frame" data-kind="box">${img}</div>
<div class="col"><div class="name serif fit" data-fit="150" data-min="44">${n}</div>${sz ? `<div class="flow small" style="margin-top:8px">${sz}</div>` : ''}</div>
<div id="sticker">${fromTag}<div class="flow price fit" data-fit="80" data-min="28">${amount}</div></div>`,
    },
    gallery: {
      css: `body{background:rgb(var(--tone))}
#frame{border:22px solid #fff;box-shadow:0 16px 36px rgba(0,0,0,.2)}
.text{left:90px;top:760px;width:900px}.text .name{position:static;font-style:italic;font-weight:700;font-size:84px;line-height:1.02}
.rule{position:static;height:2px;background:rgb(var(--deep));opacity:.35;margin:18px 0 14px}
.row{position:static;display:flex;justify-content:space-between;align-items:baseline}.row .price{font-size:60px;font-weight:800}.row .small{font-size:34px}`,
      body: `<div id="frame" class="frame" data-kind="gallery">${img}</div>
<div class="text dark"><div class="name serif fit" data-fit="190" data-min="48">${n}</div><div class="rule"></div><div class="row"><div class="flow price">${from ? '<span class="small">From </span>' : ''}${amount}</div>${sz ? `<div class="flow small">${sz}</div>` : ''}</div></div>`,
    },
    catalogue: {
      css: `body{background:#fff}
#frame{left:0;top:0;width:1080px;height:740px}
.col{left:56px;top:772px;width:968px;height:280px}.col .name{position:static;font-weight:800;font-size:66px;line-height:1.05}
.col .line{position:static;margin-top:12px;font-size:66px;font-weight:600;line-height:1.1}.col .line .small{font-size:34px}`,
      body: `<div id="frame" class="frame" data-kind="box">${img}</div>
<div class="col dark"><div class="name fit" data-fit="150" data-min="40">${n}</div><div class="line">${from ? '<span class="small">From </span>' : ''}${amount}${sz ? ` <span class="small">· ${sz}</span>` : ''}</div></div>`,
    },
  };
  const layout = layouts[style];
  return `<!doctype html><meta charset="utf-8"><style>${POSTER_CSS}
${layout.css}</style><body>${layout.body}
${POSTER_SCRIPT}</body>`;
}

/** Reads the photo's colours, sets the poster colours (dark enough for white words, and for dark words on the light tints), sizes the frame to the photo, and shrinks any text that does not fit. */
const POSTER_SCRIPT = `<script>addEventListener('load',()=>{try{
const img=document.getElementById('ph'),frame=document.getElementById('frame'),info=document.getElementById('info'),root=document.documentElement.style;
const kind=frame.dataset.kind,N=48,c=document.createElement('canvas');c.width=N;c.height=N;const x=c.getContext('2d');x.drawImage(img,0,0,N,N);const g=x.getImageData(0,0,N,N).data;
let r=0,gg=0,b=0,best=-1,ac=null;for(let i=0;i<g.length;i+=4){r+=g[i];gg+=g[i+1];b+=g[i+2];const mx=Math.max(g[i],g[i+1],g[i+2]),mn=Math.min(g[i],g[i+1],g[i+2]);const s=(mx-mn)*(mx>70&&mx<235?1:.3);if(s>best){best=s;ac=[g[i],g[i+1],g[i+2]]}}
const n=g.length/4,avg=[r/n,gg/n,b/n];const mix=(a,k,w)=>a.map((v,i)=>Math.round(v*(1-w)+k[i]*w));
const lum=v=>{const f=u=>{u/=255;return u<=.03928?u/12.92:Math.pow((u+.055)/1.055,2.4)};return .2126*f(v[0])+.7152*f(v[1])+.0722*f(v[2])};
const darken=col=>{for(let k=0;k<40&&1.05/(lum(col)+.05)<4.5;k++)col=col.map(v=>Math.round(v*.92));return col};
root.setProperty('--bg',darken(best>=40?ac:mix(avg,[0,0,0],.4)).join(','));
root.setProperty('--deep',darken(mix(avg,[0,0,0],.78)).join(','));
root.setProperty('--tone',mix(avg,[255,255,255],.78).join(','));
const at=(a,b2)=>{const i=(b2*N+a)*4;return[g[i],g[i+1],g[i+2]]};const cs=[at(0,0),at(N-1,0),at(0,N-1),at(N-1,N-1)];
const spread=Math.max(...[0,1,2].map(k=>Math.max(...cs.map(v=>v[k]))-Math.min(...cs.map(v=>v[k]))));const plain=spread<14&&(cs[0][0]+cs[0][1]+cs[0][2])/3>200;
const ar=img.naturalWidth/img.naturalHeight;
if(kind==='arch'){const H=700,W=Math.max(440,Math.min(660,Math.round(H*ar)));frame.style.width=W+'px';frame.style.height=H+'px';frame.style.borderRadius=(W/2)+'px '+(W/2)+'px 0 0';info.style.width=(1080-56-W-40-64)+'px'}
if(kind==='gallery'){const w=Math.min(856,606*ar),h=w/ar;frame.style.width=(w+44)+'px';frame.style.height=(h+44)+'px';frame.style.left=((1080-w-44)/2)+'px';frame.style.top=(60+(650-h-44)/2)+'px'}
frame.style.background='rgb('+(plain?cs[0]:mix(avg,[255,255,255],.8)).join(',')+')';
if(kind!=='gallery'){const cw=frame.clientWidth,ch=frame.clientHeight,wide=ar>cw/ch,kept=wide?(cw/ch)/ar:ar/(cw/ch);
if(!plain&&kept>=.96){if(wide){const lum2=(a,b2)=>{const i=(b2*N+a)*4;return .3*g[i]+.59*g[i+1]+.11*g[i+2]};const e=new Array(N).fill(0);for(let a=1;a<N-1;a++)for(let b2=1;b2<N-1;b2++)e[a]+=Math.abs(lum2(a+1,b2)-lum2(a-1,b2))+Math.abs(lum2(a,b2+1)-lum2(a,b2-1));
const shown=Math.round(N*kept);let bi=0,bv=-1;for(let o=0;o<=N-shown;o++){let t=0;for(let k=o;k<o+shown;k++)t+=e[k];if(t>bv){bv=t;bi=o}}img.style.objectPosition=(N-shown>0?Math.round(bi/(N-shown)*100):50)+'% center'}}
else{img.style.objectFit='contain';img.style.objectPosition='center'}}
for(const el of document.querySelectorAll('.fit')){let s=parseFloat(getComputedStyle(el).fontSize);const min=Number(el.dataset.min||30);while((el.scrollWidth>el.clientWidth+1||el.scrollHeight>Number(el.dataset.fit))&&s>min){s-=2;el.style.fontSize=s+'px'}}
}catch(e){}document.body.offsetHeight;document.body.style.visibility='visible'});</script>`;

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
