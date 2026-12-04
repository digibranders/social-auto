import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * The page is served with `style-src 'self'`, which blocks every style="..." attribute (set as an attribute, with setAttribute or with cssText). Setting a single property on
 * an element's own style object (el.style.left = ...) is allowed. The local dev server does not send that policy, so a mistake here only shows up on the live site: the
 * flow builder once placed every node with a style attribute and showed an empty canvas there. This test keeps the web code on the allowed side.
 */
const WEB = new URL('.', import.meta.url).pathname;
const files = readdirSync(WEB).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'));

test('no web code sets an inline style attribute, which the page security policy blocks', () => {
  assert.ok(files.length > 10, 'the web files were found');
  const offences: string[] = [];
  for (const name of files) {
    readFileSync(join(WEB, name), 'utf8')
      .split('\n')
      .forEach((line, index) => {
        const code = line.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '');
        if (/\bstyle:\s*[`'"][^`'"]*:/.test(code) || /setAttribute\(\s*['"]style['"]/.test(code) || /\.cssText\b/.test(code)) offences.push(`${name}:${index + 1}`);
      });
  }
  assert.deepEqual(offences, []);
});
