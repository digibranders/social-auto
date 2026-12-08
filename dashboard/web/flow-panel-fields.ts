/** The small form controls the flow panel is built from. */
import type { GraphNode } from '../shared/flow-graph.ts';
import { h } from './ui.ts';

export const field = (label: string, control: HTMLElement, hint?: string): HTMLElement => h('label', { class: 'fp-field' }, h('span', { class: 'fp-label' }, label), control, hint ? h('small', { class: 'muted' }, hint) : null);

export function textInput(value: string, placeholder: string, max: number, on: (v: string) => void, disabled: boolean): HTMLInputElement {
  const el = h('input', { type: 'text', autocomplete: 'off', placeholder, maxlength: String(max) });
  el.value = value;
  el.disabled = disabled;
  el.addEventListener('input', () => on(el.value));
  return el;
}

export function textArea(value: string, placeholder: string, on: (v: string) => void, disabled: boolean, rows = 4, max = 1024): HTMLTextAreaElement {
  const el = h('textarea', { placeholder, rows: String(rows), maxlength: String(max) });
  el.value = value;
  el.disabled = disabled;
  el.addEventListener('input', () => on(el.value));
  return el;
}

export function choose(options: ReadonlyArray<[string, string]>, value: string, on: (v: string) => void, disabled: boolean): HTMLSelectElement {
  const el = h('select', {}, ...options.map(([v, label]) => h('option', { value: v }, label)));
  if (options.some(([v]) => v === value)) el.value = value;
  el.disabled = disabled;
  el.addEventListener('change', () => on(el.value));
  return el;
}

export const str = (node: GraphNode, key: string): string => (typeof node.config[key] === 'string' ? (node.config[key] as string) : '');
export const list = (node: GraphNode, key: string): string[] => (Array.isArray(node.config[key]) ? (node.config[key] as unknown[]).filter((x): x is string => typeof x === 'string') : []);
