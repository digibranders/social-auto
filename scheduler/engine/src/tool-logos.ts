/**
 * The real logos of the things a personal post names: software, platforms, courses, machines, whatever people know by its logo, in any line of work. The post is read to find them, because only the
 * sentence tells the tool React from "react quickly"; the logos themselves come from a file kept here (tool-logos.json, from the Simple Icons collection), one colour each as the brand gives it,
 * and are set by code, never drawn by the picture model, which gets them wrong. What is not in the file (its owner asked not to be in the collection, or its licence asks for a credit) is shown
 * by its name alone, beside the logos of the others.
 */
import { readFileSync } from 'node:fs';
import type { AiConfig } from './ai.ts';
import { escapeHtml } from './content.ts';
import { chatJson } from './llm.ts';
import { BudgetError } from './paid-ledger.ts';

interface Logo {
  name: string;
  also?: string[];
  colour: string;
  /** The logo itself, on a square of 24. */
  path: string;
}
/** One thing the post names, as the post writes it, with its logo when there is one here. */
export interface NamedTool {
  name: string;
  logo?: { colour: string; path: string };
}

/** More than this in one picture cannot be read on a phone. */
export const MAX_LOGOS = 4;
const LONGEST_NAME = 40;

const keyOf = (name: string): string => name.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}+#]/gu, '');
let logos: Map<string, Logo> | undefined;
/** Read once, and only when a post names something. A brand's own name goes before another's second name. */
function logoOf(name: string): Logo | undefined {
  if (logos === undefined) {
    const all = JSON.parse(readFileSync(new URL('./tool-logos.json', import.meta.url), 'utf8')) as Logo[];
    logos = new Map(all.flatMap((l) => (l.also ?? []).map((other) => [keyOf(other), l] as const)));
    for (const l of all) logos.set(keyOf(l.name), l);
  }
  return logos.get(keyOf(name));
}

/** Whether the text has this name, standing on its own and written just so. */
function stands(text: string, name: string): boolean {
  const before = /[\p{L}\p{N}_#@]$/u;
  const after = /^[\p{L}\p{N}_]/u;
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) if (!before.test(text.slice(0, at)) && !after.test(text.slice(at + name.length))) return true;
  return false;
}

/** The things of the post that people know by a logo, at most four and in its order. Empty when none of them has its logo here, or when they could not be read: a picture is never lost over it. */
export async function toolsIn(ai: AiConfig, caption: string, fetchFn?: typeof fetch): Promise<NamedTool[]> {
  try {
    return await chatJson<NamedTool[]>({
      ai,
      system: 'You read a person\'s own post and name the products in it that people know by their logo. You only name what is written there.',
      user: `The post:
"""
${caption}
"""

List the software, programming languages, platforms, apps, online services, courses, certificates, machines and equipment in it that have a well-known logo of their own and that the person uses, makes things with, teaches, learned or passed an exam in. It can be any line of work: Python, QuickBooks, Figma, Shopify, Google Classroom, Arduino.
- Leave out: where the person works or worked, their clients, competitors, shops and people; anything they complain about, warn against or gave up; methods and general words such as SEO, machine learning, databases, spreadsheets.
- An everyday word is not a product: "react quickly" is not React.
- At most ${MAX_LOGOS}, the most important to the post first. Often there is none: then give an empty list.

Return only JSON: {"tools":[{"written":"exactly as it stands in the post","brand":"the full official name of the brand whose logo it carries, such as PostgreSQL for Postgres, React for React Native"}]}`,
      attempts: 2,
      ...(fetchFn ? { fetchFn } : {}),
      parse: (value) => {
        const given = (value as { tools?: unknown } | null)?.tools;
        if (!Array.isArray(given)) throw new Error('"tools" must be a list');
        const found = new Map<string, NamedTool>();
        for (const item of given as unknown[]) {
          const { written, brand } = (item ?? {}) as { written?: unknown; brand?: unknown };
          if (typeof written !== 'string' || typeof brand !== 'string') throw new Error('each tool needs "written" and "brand"');
          const name = written.trim();
          if (name === '' || name.length > LONGEST_NAME || !stands(caption, name)) continue;
          const logo = logoOf(brand) ?? logoOf(name);
          const key = logo?.name ?? keyOf(brand);
          if (!found.has(key)) found.set(key, { name, ...(logo ? { logo: { colour: logo.colour, path: logo.path } } : {}) });
        }
        const tools = [...found.values()].slice(0, MAX_LOGOS).sort((a, b) => caption.indexOf(a.name) - caption.indexOf(b.name));
        return tools.some((t) => t.logo !== undefined) ? tools : [];
      },
    });
  } catch (error) {
    if (error instanceof BudgetError) throw error;
    console.log(`    the tools of the post were not read: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown'}`);
    return [];
  }
}

const nameFont = (size: number): string => `font:600 ${size}px/1.1 Inter,'Helvetica Neue',Arial,sans-serif;color:#1d2733;text-align:center`;
const mark = (logo: NonNullable<NamedTool['logo']>, size: number): string => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" style="flex:none"><path fill="${escapeHtml(logo.colour)}" d="${escapeHtml(logo.path)}"/></svg>`;

/** What stands on one blank tile of this size: the logo, unchanged in its own colour, or the name of what has none here. */
export function logoFace({ name, logo }: NamedTool, size: number): string {
  if (logo !== undefined) return mark(logo, Math.round(size * 0.7));
  const longest = Math.max(...name.split(/\s+/).map((word) => word.length));
  return `<span style="${nameFont(Math.round(Math.min(size * 0.3, (size * 1.35) / longest)))};max-width:88%">${escapeHtml(name)}</span>`;
}

/** The logos in a row above the words of a plain card. Empty when there is none. */
export function logoRow(tools: readonly NamedTool[]): string {
  if (tools.length === 0) return '';
  const cells = tools.map((tool) => `<div role="img" aria-label="${escapeHtml(tool.name)}" style="width:128px;height:128px;background:#fff;border-radius:28px;display:flex;align-items:center;justify-content:center">${logoFace(tool, 128)}</div>`);
  return `<div style="display:flex;gap:24px;margin-bottom:72px">${cells.join('')}</div>`;
}

/** Where the stickers go, in pixels of 1080: well inside the lid that was painted for them. */
const LID = { left: 190, top: 536, width: 700, height: 380 };

/** The logos as stickers, upright and unchanged, each on its own white piece with its name. */
export function logoStickers(tools: readonly NamedTool[]): string {
  const size = tools.length > 3 ? { width: 280, height: 172, mark: 96 } : tools.length === 3 ? { width: 210, height: 230, mark: 112 } : { width: 290, height: 280, mark: 150 };
  const cells = tools.map(({ name, logo }) => `<div style="width:${size.width}px;height:${size.height}px;background:#fff;border-radius:26px;box-shadow:0 3px 7px rgba(0,0,0,.35);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px">${logo ? mark(logo, size.mark) : ''}<span style="${nameFont(logo === undefined ? 44 : name.length > 11 ? 26 : 34)};max-width:90%">${escapeHtml(name)}</span></div>`);
  return `<div style="position:absolute;left:${LID.left}px;top:${LID.top}px;width:${LID.width}px;height:${LID.height}px;display:flex;flex-wrap:wrap;align-content:center;justify-content:center;gap:24px 30px">${cells.join('')}</div>`;
}
