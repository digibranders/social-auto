import assert from 'node:assert/strict';
import { test } from 'node:test';
import { caption, displayName, imageSize, largerPhoto, pickProducts, posterHtml, posterStyleFor, priceParts } from './product-post.ts';
import type { Product } from './store-products.ts';

const product = (extra: Partial<Product> = {}): Product => ({
  id: 'p', title: 'Press <b> & "co"', category: 'Gear', description: 'A classic press. It has a long second sentence.', url: 'https://shop.test/p',
  image: 'https://shop.test/p.jpg', currency: 'INR', variants: [{ id: 'v', name: '600ml', price: 219900, compareAt: 250000, available: true }], ...extra,
});

test('the poster is the store photo, the name and the price set by code, with no markup from the store and no network fetch', () => {
  const html = posterHtml(product(), 'data:image/png;base64,AAAA');
  assert.match(html, /src="data:image\/png;base64,AAAA"/);
  assert.match(html, /₹2,199/);
  assert.match(html, /600ml/);
  assert.match(html, /Press &lt;b&gt; &amp; &quot;co&quot;/);
  assert.doesNotMatch(html, /<b> &/);
  assert.doesNotMatch(html, /<s>/);
  assert.doesNotMatch(html.replace(/data:[^"')]+/g, ''), /https?:\/\//);
});

test('the name is cut at the store\'s own separators when long, and a size written in it becomes the size', () => {
  assert.deepEqual(displayName(product({ title: 'Plum Cake (350 gm)' })), { name: 'Plum Cake', size: '350 gm' });
  assert.deepEqual(displayName(product({ title: 'boAt Aavante Bar B30 | 25W Portable Bluetooth Soundbar with TWS' })), { name: 'boAt Aavante Bar B30', size: '' });
  assert.deepEqual(displayName(product({ title: 'The Hera Shirt Set- Blue & White Checks' })), { name: 'The Hera Shirt Set', size: '' });
  assert.deepEqual(displayName(product({ title: 'Alphabet Glass - U' })), { name: 'Alphabet Glass - U', size: '' });
});

test('a price with several options says From, and a single option shows its pack size', () => {
  const many = product({ variants: [{ id: 'a', name: '250g', price: 80000, compareAt: null, available: true }, { id: 'b', name: '500g', price: 148800, compareAt: null, available: true }] });
  assert.deepEqual(priceParts(many), { amount: '800', from: true, size: '250g' });
  assert.deepEqual(priceParts(product()), { amount: '2,199', from: false, size: '600ml' });
  assert.deepEqual(priceParts(product({ variants: [{ id: 'v', name: 'Default Title', price: 75000, compareAt: null, available: true }] })), { amount: '750', from: false, size: '' });
});

test('the caption is the store\'s own first sentence, then the price and the link', () => {
  assert.equal(caption(product({ title: 'French Press' })), 'French Press\nA classic press.\n\n₹2,199 · https://shop.test/p');
  assert.equal(caption(product({ title: 'Salt Road', by: 'M R', description: '' })), 'Salt Road by M R\n\n₹2,199 · https://shop.test/p');
});

test('picking spreads across categories and keeps only products that may be advertised', () => {
  const list = [product({ id: 'a' }), product({ id: 'b' }), product({ id: 'c', category: 'Coffee' }), product({ id: 'd', image: '' })];
  assert.deepEqual(pickProducts(list, 2).map((p) => p.id), ['a', 'c']);
  assert.deepEqual(pickProducts(list, 9).map((p) => p.id), ['a', 'c', 'b']);
});

test('picture sizes are read from PNG, JPEG and WebP headers', () => {
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from([0, 0, 3, 0x84, 0, 0, 4, 0xb0])]);
  assert.deepEqual(imageSize(png), { width: 900, height: 1200 });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 4, 0xb0, 3, 0x84, 3, 0, 0, 0]);
  assert.deepEqual(imageSize(jpeg), { width: 900, height: 1200 });
  const webp = Buffer.alloc(32);
  webp.write('RIFF', 0); webp.write('WEBPVP8X', 8); webp.writeUIntLE(899, 24, 3); webp.writeUIntLE(1199, 27, 3);
  assert.deepEqual(imageSize(webp), { width: 900, height: 1200 });
  assert.equal(imageSize(Buffer.from('not a picture')), null);
});

test('a shop host that serves sizes by address is asked for the large copy', () => {
  assert.equal(largerPhoto('https://cdn11.bigcommerce.com/s-x/images/stencil/650w/products/1/2/a.jpg'), 'https://cdn11.bigcommerce.com/s-x/images/stencil/1280x1280/products/1/2/a.jpg');
  assert.equal(largerPhoto('https://shop.test/images/650w/a.jpg'), 'https://shop.test/images/650w/a.jpg');
});

test('every poster style keeps words off the photo, readable, and crops only a photo that loses almost nothing', () => {
  for (const style of ['arch', 'band', 'gallery', 'catalogue'] as const) {
    const html = posterHtml(product(), 'data:image/png;base64,AAAA', style);
    const frame = html.slice(html.indexOf('id="frame"'), html.indexOf('</div>', html.indexOf('id="frame"')));
    assert.doesNotMatch(frame, /₹|600ml|Press/, style);
    assert.match(html, /₹2,199/, style);
    assert.match(html, /4\.5/, style);
    assert.match(html, /kept>=\.96/, style);
    assert.match(html, /objectFit='contain'/, style);
  }
});

test('the poster script runs at once on load, without waiting for anything asynchronous', () => {
  const html = posterHtml(product(), 'data:image/png;base64,AAAA');
  assert.doesNotMatch(html, /await|async/);
  assert.match(html, /visibility:hidden/);
  assert.match(html, /visibility='visible'/);
});

test('the four styles take turns, and a wide photo gets the gallery frame instead of the arch', () => {
  const square = { width: 1000, height: 1000 };
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => posterStyleFor(i, square)), ['arch', 'band', 'gallery', 'catalogue', 'arch']);
  assert.equal(posterStyleFor(0, { width: 2000, height: 1000 }), 'gallery');
  assert.equal(posterStyleFor(0, null), 'arch');
});
