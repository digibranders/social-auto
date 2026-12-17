/**
 * Products of a client's own online store, for product posts. The photo, name and price are only ever taken from the
 * store: nothing here guesses one. How a store is read is found by trying, in order: a product file the store publishes,
 * Shopify's product list, WooCommerce's product list, and the product details inside its pages (listed by its sitemap).
 */

import { parseRobots, robotsAllows } from './safe-fetch.ts';

export interface Variant {
  id: string;
  name: string;
  /** In hundredths of the currency (paise, cents). */
  price: number;
  compareAt: number | null;
  available: boolean;
}

export interface Product {
  id: string;
  title: string;
  by?: string;
  category: string;
  description: string;
  url: string;
  image: string;
  imageWidth?: number;
  imageHeight?: number;
  currency: string;
  variants: Variant[];
  /** The store says there are several prices but lists only the lowest. */
  hasRange?: boolean;
  /** The page gave a price but did not say whether it can be bought. */
  stockUnknown?: boolean;
}

export type Source = 'feed' | 'shopify' | 'woocommerce' | 'page';
export type Get = (url: string) => Promise<string>;

export class StoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreError';
  }
}

const MAX_LIST_PAGES = 4;
const MAX_PRODUCT_PAGES = 60;
const MAX_SITEMAPS = 5;
export const DEFAULT_MIN_IMAGE = 800;

type Json = Record<string, unknown>;
const obj = (value: unknown): Json => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);
const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘' };
const decode = (value: string): string =>
  value.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, code: string) => {
    if (code[0] !== '#') return ENTITIES[code.toLowerCase()] ?? whole;
    const point = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
  });
const plain = (html: unknown): string => decode(text(html).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/** "2199.00" or 2199 as hundredths; 0 when it is not a price. */
const hundredths = (value: unknown): number => {
  const n = Number(text(value).replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
};

function absolute(address: unknown, base: string): string {
  const raw = text(address);
  if (!raw) return '';
  try {
    const url = new URL(raw, base);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
  } catch {
    return '';
  }
}

export function parseShopify(data: unknown, origin: string, currency: string): Product[] {
  return list(obj(data)['products']).map((item) => {
    const p = obj(item);
    const image = obj(list(p['images'])[0]);
    return {
      id: text(p['handle']),
      title: plain(p['title']),
      category: text(p['product_type']),
      description: plain(p['body_html']),
      url: `${origin}/products/${text(p['handle'])}`,
      image: absolute(image['src'], origin),
      ...(Number(image['width']) > 0 ? { imageWidth: Number(image['width']), imageHeight: Number(image['height']) } : {}),
      currency,
      variants: list(p['variants']).map((entry) => {
        const v = obj(entry);
        return { id: text(v['id']), name: text(v['title']), price: hundredths(v['price']), compareAt: hundredths(v['compare_at_price']) || null, available: v['available'] === true };
      }),
    };
  });
}

export function parseWoo(data: unknown): Product[] {
  return list(data).map((item) => {
    const p = obj(item);
    const prices = obj(p['prices']);
    const scale = 10 ** (2 - Number(prices['currency_minor_unit'] ?? 2));
    const amount = (value: unknown): number => Math.round((Number(text(value)) || 0) * scale);
    const range = obj(prices['price_range']);
    const price = amount(prices['price']);
    const regular = amount(prices['regular_price']);
    return {
      id: text(p['id']),
      title: plain(p['name']),
      category: plain(obj(list(p['categories'])[0])['name']),
      description: plain(p['short_description']) || plain(p['description']),
      url: text(p['permalink']),
      image: text(obj(list(p['images'])[0])['src']),
      currency: text(prices['currency_code']),
      ...(amount(range['max_amount']) > amount(range['min_amount']) ? { hasRange: true } : {}),
      variants: [{ id: text(p['id']), name: '', price, compareAt: regular > price ? regular : null, available: p['is_in_stock'] === true }],
    };
  });
}

const BUYABLE = /(InStock|LimitedAvailability|OnlineOnly)$/i;

/** The product described by the structured data inside a page, or null when the page describes none. */
export function parseProductPage(html: string, url: string): Product | null {
  const nodes: Json[] = [];
  const walk = (value: unknown): void => {
    for (const item of list(value)) {
      const node = obj(item);
      if (list(node['@type']).some((t) => t === 'Product' || t === 'ProductGroup')) nodes.push(node);
      else if (node['@graph']) walk(node['@graph']);
    }
  };
  for (const match of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      walk(JSON.parse(match[1]!));
    } catch {
      // A block the store wrote wrongly is skipped; another one may describe the product.
    }
  }
  const node = nodes[0];
  if (!node) return null;
  const variants: Variant[] = [];
  let currency = '';
  let hasRange = false;
  let stockUnknown = false;
  for (const owner of [node, ...list(node['hasVariant']).map(obj)]) {
    for (const entry of list(owner['offers'])) {
      const offer = obj(entry);
      const price = hundredths(offer['price'] ?? offer['lowPrice'] ?? obj(offer['priceSpecification'])['price']);
      if (!price) continue;
      currency ||= text(offer['priceCurrency'] ?? obj(offer['priceSpecification'])['priceCurrency']);
      if (hundredths(offer['highPrice']) > price) hasRange = true;
      const availability = text(offer['availability']);
      if (!availability) stockUnknown = true;
      variants.push({ id: String(variants.length), name: owner === node ? '' : plain(owner['name']), price, compareAt: null, available: BUYABLE.test(availability) });
    }
  }
  const picture = list(node['image'])[0];
  return {
    id: url,
    title: plain(node['name']),
    category: plain(list(node['category'])[0]),
    description: plain(node['description']),
    url,
    image: absolute(typeof picture === 'string' ? picture : obj(picture)['url'], url),
    currency,
    variants,
    ...(hasRange ? { hasRange } : {}),
    ...(stockUnknown && !variants.some((v) => v.available) ? { stockUnknown } : {}),
  };
}

/** The store's own product file (see docs/superpowers/specs/2026-12-16-store-products-design.md). */
export function parseFeed(data: unknown): Product[] {
  const feed = obj(data);
  const currency = text(feed['currency']);
  if (feed['version'] !== 1 || !/^[A-Z]{3}$/.test(currency)) throw new StoreError('the product file is not in the expected form');
  return list(feed['products']).map((item) => {
    const p = obj(item);
    return {
      id: text(p['id']),
      title: plain(p['title']),
      ...(p['by'] ? { by: plain(p['by']) } : {}),
      category: plain(p['category']),
      description: plain(p['description']),
      url: absolute(p['url'], 'https://invalid.invalid'),
      image: absolute(p['image'], 'https://invalid.invalid'),
      ...(Number(p['imageWidth']) > 0 ? { imageWidth: Number(p['imageWidth']), imageHeight: Number(p['imageHeight']) } : {}),
      currency,
      variants: list(p['variants']).map((entry) => {
        const v = obj(entry);
        return { id: text(v['id']), name: plain(v['name']), price: hundredths(v['price']), compareAt: hundredths(v['compareAt']) || null, available: v['available'] === true };
      }),
    };
  });
}

/** Why a product must not be advertised, or null when it may be. */
export function eligibility(product: Product, options: { minImage?: number } = {}): string | null {
  if (/\b(gift\s?cards?|e-?gift|vouchers?|samples?|subscriptions?)\b/i.test(`${product.title} ${product.category}`)) return 'gift card, sample or subscription';
  if (!product.title || !product.url) return 'no name or link';
  if (!product.variants.some((v) => v.price > 0) || !product.currency) return 'no price';
  if (!product.variants.some((v) => v.available)) return product.stockUnknown ? 'stock unknown' : 'sold out';
  if (!product.variants.some((v) => v.available && v.price > 0)) return 'no price';
  if (!product.image) return 'no photo';
  const min = options.minImage ?? DEFAULT_MIN_IMAGE;
  if (product.imageWidth !== undefined && Math.min(product.imageWidth, product.imageHeight ?? 0) < min) return 'photo too small';
  return null;
}

const money = (minor: number, currency: string): string =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency, minimumFractionDigits: minor % 100 === 0 ? 0 : 2, maximumFractionDigits: minor % 100 === 0 ? 0 : 2 }).format(minor / 100);

export interface PriceLabel {
  text: string;
  /** Only when the store itself shows a higher price for the same option. */
  was: string | null;
  minor: number;
}

export function priceLabel(product: Product): PriceLabel {
  const priced = product.variants.filter((v) => v.price > 0);
  const buyable = priced.filter((v) => v.available);
  const pool = [...(buyable.length ? buyable : priced)].sort((a, b) => a.price - b.price);
  const cheapest = pool[0];
  if (!cheapest) throw new StoreError(`${product.title} has no price`);
  const several = product.hasRange === true || pool.some((v) => v.price !== cheapest.price);
  return {
    text: `${several ? 'From ' : ''}${money(cheapest.price, product.currency)}`,
    was: cheapest.compareAt !== null && cheapest.compareAt > cheapest.price ? money(cheapest.compareAt, product.currency) : null,
    minor: cheapest.price,
  };
}

/** Run just before posting: the product is read again, and anything that no longer matches what was drawn holds the post. */
export async function checkProduct(saved: Product, reread: () => Promise<Product | null>): Promise<{ ok: true } | { ok: false; reason: string }> {
  let now: Product | null;
  try {
    now = await reread();
  } catch {
    return { ok: false, reason: 'the store could not be read' };
  }
  if (!now) return { ok: false, reason: 'the product is no longer in the store' };
  if (!now.variants.some((v) => v.available && v.price > 0)) return { ok: false, reason: 'sold out' };
  const before = priceLabel(saved);
  const after = priceLabel(now);
  if (before.text !== after.text || before.was !== after.was) return { ok: false, reason: `price changed from ${before.text} to ${after.text}` };
  return { ok: true };
}

const json = async (get: Get, url: string): Promise<unknown> => JSON.parse(await get(url));
const attempt = async <T>(work: () => Promise<T>): Promise<T | null> => work().catch(() => null);

async function readShopify(origin: string, get: Get): Promise<Product[] | null> {
  const first = await attempt(() => json(get, `${origin}/products.json?limit=250&page=1`));
  if (!list(obj(first)['products']).length) return null;
  const currency = text(obj(await json(get, `${origin}/cart.js`))['currency']);
  if (!currency) throw new StoreError('the store does not say which currency its prices are in');
  const products = parseShopify(first, origin, currency);
  for (let page = 2; page <= MAX_LIST_PAGES; page++) {
    const next = parseShopify(await attempt(() => json(get, `${origin}/products.json?limit=250&page=${page}`)), origin, currency);
    if (!next.length) break;
    products.push(...next);
  }
  return products;
}

async function readWoo(origin: string, get: Get): Promise<Product[] | null> {
  const products: Product[] = [];
  for (let page = 1; page <= MAX_LIST_PAGES; page++) {
    const next = parseWoo(await attempt(() => json(get, `${origin}/wp-json/wc/store/v1/products?per_page=100&page=${page}`)));
    products.push(...next.filter((p) => p.id && p.url));
    if (next.length < 100) break;
  }
  return products.length ? products : null;
}

/** Addresses listed by the sitemap, on this store only; product sitemaps and product-like addresses come first. */
async function sitemapPages(origin: string, get: Get): Promise<string[]> {
  const locations = (xml: string): string[] => [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?\s*<\/loc>/g)].map((m) => decode(m[1]!.trim())).filter((u) => u.startsWith(`${origin}/`));
  const root = await attempt(() => get(`${origin}/sitemap.xml`));
  if (!root) return [];
  let pages = locations(root);
  if (/<sitemapindex/i.test(root)) {
    const maps = [...pages].sort((a, b) => Number(/product/i.test(b)) - Number(/product/i.test(a))).slice(0, MAX_SITEMAPS);
    pages = [];
    for (const map of maps) pages.push(...locations((await attempt(() => get(map))) ?? ''));
  }
  const likely = (u: string): number => Number(/\/(products?|item|p|shop|buy)\//i.test(u));
  return [...new Set(pages)].sort((a, b) => likely(b) - likely(a)).slice(0, MAX_PRODUCT_PAGES);
}

async function readPages(origin: string, get: Get): Promise<Product[] | null> {
  const products: Product[] = [];
  const robots = parseRobots((await attempt(() => get(`${origin}/robots.txt`))) ?? '');
  // Pages are read like a visitor's crawler would: what the site's robots.txt closes is left alone.
  for (const url of (await sitemapPages(origin, get)).filter((u) => robotsAllows(robots, new URL(u).pathname))) {
    const html = await attempt(() => get(url));
    const product = html === null ? null : parseProductPage(html, url);
    if (product) products.push(product);
  }
  return products.length ? products : null;
}

const originOf = (site: string): string => new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`).origin;

export async function readStore(site: string, deps: { get: Get }): Promise<{ source: Source; origin: string; products: Product[] }> {
  const origin = originOf(site);
  const { get } = deps;
  const feed = await attempt(async () => parseFeed(await json(get, `${origin}/products-feed.json`)));
  if (feed) return { source: 'feed', origin, products: feed };
  const readers: Array<[Source, typeof readShopify]> = [['shopify', readShopify], ['woocommerce', readWoo], ['page', readPages]];
  for (const [source, reader] of readers) {
    const products = await reader(origin, get);
    if (products) return { source, origin, products };
  }
  throw new StoreError('could not find products on this site: it has no product file, no Shopify or WooCommerce list and no product details in its pages');
}

/** One product read again, the same way it was first read; null when the store no longer has it. */
export async function readProduct(saved: Product, source: Source, origin: string, get: Get): Promise<Product | null> {
  if (source === 'feed') return parseFeed(await json(get, `${origin}/products-feed.json`)).find((p) => p.id === saved.id) ?? null;
  if (source === 'woocommerce') return parseWoo([await json(get, `${origin}/wp-json/wc/store/v1/products/${encodeURIComponent(saved.id)}`)])[0] ?? null;
  if (source === 'page') return parseProductPage(await get(saved.url), saved.url);
  const p = obj(await json(get, `${origin}/products/${encodeURIComponent(saved.id)}.js`));
  // This address gives prices already in hundredths.
  return {
    ...saved,
    variants: list(p['variants']).map((entry) => {
      const v = obj(entry);
      return { id: text(v['id']), name: text(v['title']), price: Number(v['price']) || 0, compareAt: Number(v['compare_at_price']) || null, available: v['available'] === true };
    }),
  };
}
