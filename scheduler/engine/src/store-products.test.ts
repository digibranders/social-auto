import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkProduct, eligibility, parseFeed, parseProductPage, parseShopify, parseWoo, priceLabel, readStore, StoreError, type Product } from './store-products.ts';

const variant = (price: number, extra: Partial<Product['variants'][number]> = {}) => ({ id: 'v', name: 'One', price, compareAt: null, available: true, ...extra });
const product = (extra: Partial<Product> = {}): Product => ({
  id: 'p', title: 'French Press', category: 'Gear', description: 'A press. It brews.', url: 'https://shop.test/products/p',
  image: 'https://shop.test/p.jpg', imageWidth: 900, imageHeight: 1200, currency: 'INR', variants: [variant(219900)], ...extra,
});

test('a Shopify list becomes products with prices in the smallest unit and the image size', () => {
  const [p] = parseShopify({ products: [{ id: 1, handle: 'press', title: 'French Press', product_type: 'Gear', body_html: '<p>A <b>press</b>.</p>', images: [{ src: 'https://cdn.test/a.jpg', width: 900, height: 1200 }], variants: [{ id: 2, title: '600ml', price: '2199.00', compare_at_price: '0.00', available: true }] }] }, 'https://shop.test', 'INR');
  assert.equal(p!.url, 'https://shop.test/products/press');
  assert.equal(p!.description, 'A press .');
  assert.deepEqual(p!.variants, [{ id: '2', name: '600ml', price: 219900, compareAt: null, available: true }]);
  assert.equal(p!.imageWidth, 900);
});

test('a WooCommerce list is read, and a product with several prices keeps the lowest and says there is a range', () => {
  const list = [{ id: 5, name: 'Honey &amp; Co', permalink: 'https://w.test/p/honey', short_description: '<p>Raw.</p>', description: '', is_in_stock: true, categories: [{ name: 'Food' }], images: [{ src: 'https://w.test/h.jpg' }], prices: { price: '29900', regular_price: '39900', currency_code: 'INR', currency_minor_unit: 2, price_range: { min_amount: '29900', max_amount: '89900' } } }];
  const [p] = parseWoo(list);
  assert.equal(p!.title, 'Honey & Co');
  assert.equal(p!.hasRange, true);
  assert.equal(priceLabel(p!).text, 'From ₹299');
});

test('product details inside a page are read, including several offers; no stock word means stock is unknown', () => {
  const ld = (offers: unknown) => `<script type="application/ld+json">${JSON.stringify({ '@graph': [{ '@type': 'Product', name: 'Kurta', image: ['/k.jpg'], description: 'Cotton.', offers }] })}</script>`;
  const p = parseProductPage(ld([{ price: '5500.00', priceCurrency: 'INR', availability: 'https://schema.org/InStock' }, { price: 4500, priceCurrency: 'INR', availability: 'https://schema.org/OutOfStock' }]), 'https://s.test/products/k')!;
  assert.equal(p.image, 'https://s.test/k.jpg');
  assert.deepEqual(p.variants.map((v) => [v.price, v.available]), [[550000, true], [450000, false]]);
  const unknown = parseProductPage(ld({ price: '10', priceCurrency: 'INR' }), 'https://s.test/products/k')!;
  assert.equal(eligibility(unknown), 'stock unknown');
  assert.equal(parseProductPage('<p>no data</p>', 'https://s.test/x'), null);
});

test('our product file format is read, and a wrong one is refused', () => {
  const [p] = parseFeed({ version: 1, currency: 'INR', products: [{ id: 'salt', title: 'The Salt Road', by: 'M R', url: 'https://b.test/#/book/salt', image: 'https://b.test/s.jpg', variants: [{ id: 'pb', name: 'Paperback', price: '399.00', compareAt: null, available: true }] }] });
  assert.equal(p!.variants[0]!.price, 39900);
  assert.equal(p!.by, 'M R');
  assert.throws(() => parseFeed({ products: [] }), StoreError);
});

test('products that should never be advertised are left out, with the reason', () => {
  assert.equal(eligibility(product()), null);
  assert.equal(eligibility(product({ variants: [variant(100, { available: false })] })), 'sold out');
  assert.equal(eligibility(product({ variants: [variant(0)] })), 'no price');
  assert.equal(eligibility(product({ title: 'Gift Card' })), 'gift card, sample or subscription');
  assert.equal(eligibility(product({ category: 'Subscription' })), 'gift card, sample or subscription');
  assert.equal(eligibility(product({ image: '' })), 'no photo');
  assert.equal(eligibility(product({ imageWidth: 100, imageHeight: 100 })), 'photo too small');
  assert.equal(eligibility(product({ imageWidth: 375, imageHeight: 562 }), { minImage: 300 }), null);
});

test('the price line uses the cheapest buyable option and only shows a real higher "was" price', () => {
  assert.equal(priceLabel(product()).text, '₹2,199');
  const several = product({ variants: [variant(10000, { available: false }), variant(25000, { compareAt: 30000 }), variant(45000)] });
  assert.deepEqual(priceLabel(several), { text: 'From ₹250', was: '₹300', minor: 25000 });
  assert.equal(priceLabel(product({ variants: [variant(25000, { compareAt: 20000 })] })).was, null);
  assert.equal(priceLabel(product({ currency: 'USD', variants: [variant(1999)] })).text, '$19.99');
});

test('the check before posting holds a changed price, a sold-out product and an unreadable store', async () => {
  const saved = product();
  assert.deepEqual(await checkProduct(saved, async () => product()), { ok: true });
  assert.deepEqual(await checkProduct(saved, async () => product({ variants: [variant(199900)] })), { ok: false, reason: 'price changed from ₹2,199 to ₹1,999' });
  assert.deepEqual(await checkProduct(saved, async () => product({ variants: [variant(219900, { available: false })] })), { ok: false, reason: 'sold out' });
  assert.deepEqual(await checkProduct(saved, async () => null), { ok: false, reason: 'the product is no longer in the store' });
  assert.deepEqual(await checkProduct(saved, async () => { throw new Error('down'); }), { ok: false, reason: 'the store could not be read' });
});

const site = (pages: Record<string, string>) => async (url: string) => {
  const body = pages[url.replace('https://shop.test', '')];
  if (body === undefined) throw new Error('404');
  return body;
};

test('any store: the way to read it is found by itself, and an unreadable one is said so, never guessed', async () => {
  const shopify = JSON.stringify({ products: [{ id: 1, handle: 'a', title: 'A', images: [{ src: 'https://c.test/a.jpg', width: 900, height: 900 }], variants: [{ id: 2, title: 'x', price: '10.00', available: true }] }] });
  const read = await readStore('https://shop.test', { get: site({ '/products.json?limit=250&page=1': shopify, '/products.json?limit=250&page=2': '{"products":[]}', '/cart.js': '{"currency":"INR"}' }) });
  assert.equal(read.source, 'shopify');
  assert.equal(read.products.length, 1);

  const page = `<script type="application/ld+json">{"@type":"Product","name":"Lamp","image":"https://c.test/l.jpg","offers":{"price":"999","priceCurrency":"INR","availability":"InStock"}}</script>`;
  const custom = await readStore('https://shop.test', { get: site({ '/sitemap.xml': '<sitemapindex><sitemap><loc>https://shop.test/sm-products.xml</loc></sitemap></sitemapindex>', '/sm-products.xml': '<urlset><url><loc>https://shop.test/item/lamp</loc></url><url><loc>https://elsewhere.test/x</loc></url></urlset>', '/item/lamp': page }) });
  assert.equal(custom.source, 'page');
  assert.equal(custom.products[0]!.title, 'Lamp');

  await assert.rejects(readStore('https://shop.test', { get: site({ '/': '<html></html>' }) }), /could not find products/i);
  const closed = { '/robots.txt': 'User-agent: *\nDisallow: /item/', '/sitemap.xml': '<urlset><url><loc>https://shop.test/item/lamp</loc></url></urlset>', '/item/lamp': page };
  await assert.rejects(readStore('https://shop.test', { get: site(closed) }), /could not find products/i);
});
