import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureHtml, chromeVersion } from './chrome-render.ts';
import { pngToJpeg } from './png-to-jpeg.ts';

const chrome = await chromeVersion().then(() => true, () => false);

test('a picture drawn by Chrome becomes a real JPEG of the same size, with no other tool needed', { skip: chrome ? false : 'Chrome is not installed here' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'png-to-jpeg-'));
  try {
    await captureHtml('<!doctype html><body style="margin:0;background:#c33"><div style="width:1080px;height:1080px;background:linear-gradient(#fff,#36c)"></div>', join(dir, 'a.png'));
    await pngToJpeg(join(dir, 'a.png'), join(dir, 'a.jpg'));
    const bytes = await readFile(join(dir, 'a.jpg'));
    assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    assert.ok(bytes.length > 1000);
    // The JPEG start-of-frame marker carries the size.
    let at = 2;
    while (at + 9 < bytes.length && !(bytes[at] === 0xff && bytes[at + 1]! >= 0xc0 && bytes[at + 1]! <= 0xc2)) at += 2 + bytes.readUInt16BE(at + 2);
    assert.deepEqual([bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)], [1080, 1080]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a file that is not a picture is an error that says so', { skip: chrome ? false : 'Chrome is not installed here' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'png-to-jpeg-'));
  try {
    await import('node:fs/promises').then((fs) => fs.writeFile(join(dir, 'bad.png'), 'not a picture'));
    await assert.rejects(pngToJpeg(join(dir, 'bad.png'), join(dir, 'bad.jpg')), /could not turn/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
