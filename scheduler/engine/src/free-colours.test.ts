import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCreativePrompt, type TextManifest } from './ai-creative.ts';
import { brandCharacter } from './ai-creative-pipeline.ts';
import { directorSystem } from './creative-director.ts';
import type { Brand } from './content.ts';

const colors = { background: '#FFFFFF', ink: '#111111', accent: '#6B3FD4' };
const manifest = { headline: 'Answers from your own documents', brandName: 'OyeChats', website: 'oyechats.com' } as unknown as TextManifest;

test('free colours: the picture model is not given the brand palette', () => {
  const prompt = buildCreativePrompt(manifest, { fact: 'f', colors, freeColours: true });
  assert.doesNotMatch(prompt, /#6B3FD4|brand's own colours|no other strong colour/i);
  assert.match(prompt, /PALETTE\. Choose the colours freely/);
});

test('brand colours stay where the poster is not free to choose them', () => {
  assert.match(buildCreativePrompt(manifest, { fact: 'f', colors }), /brand's own colours: #6B3FD4/);
});

test('free colours: the director is told to choose a palette per poster and is not told the brand colours', () => {
  assert.match(directorSystem(2, true), /Colour is yours/);
  assert.doesNotMatch(directorSystem(2, true), /brand's colours lead the palette/);
  assert.match(directorSystem(2, false), /brand's colours lead the palette/);
  const brand = { name: 'OyeChats', tone: 'plain', colors, visualStyle: 'purple and white' } as unknown as Brand;
  assert.doesNotMatch(brandCharacter(brand, { freeColours: true }), /#6B3FD4|brand colours/);
  assert.doesNotMatch(brandCharacter(brand, { freeColours: true }), /purple/);
  assert.match(brandCharacter(brand), /#6B3FD4/);
});
