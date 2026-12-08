/**
 * The flow builder screen: a full-window editor over the dashboard with a top bar (back, name, state, Validate, Publish, Save), a palette
 * of steps on the left, the canvas in the middle and the settings of the chosen step on the right. The editor is mounted on the page
 * itself rather than inside the dashboard's own screen, because the dashboard redraws that screen every few minutes and a redraw must
 * never cost someone their unsaved work.
 */
import { MAX_NODES, type CrmFlowGraph, type FlowGraphData, type GraphNode, type GraphTrigger, type NodeType } from '../shared/flow-graph.ts';
import type { CrmData } from '../shared/whatsapp-crm.ts';
import { GROUPS, NODE_META, removeButton, setConfig, setTrigger, typeId, type Group } from './flow-canvas-logic.ts';
import { createCanvas, flowIcon, type Canvas } from './flow-builder.ts';
import { nodePanel } from './flow-panel.ts';
import { button, h } from './ui.ts';

export interface BuilderHost {
  loadCrm(brand: string): Promise<CrmData>;
}

const NARROW = '(max-width: 899px)';
/** A tile's two-letter mark in its group colour, set through the element's style property because the page's security policy blocks style="..." attributes. */
function tintedMark(text: string, color: string | undefined): HTMLElement {
  const mark = h('span', { class: 'fb-tile-mark' }, text);
  mark.style.color = color ?? '';
  return mark;
}

const GROUP_TINT: Record<Group, string> = { send: 'var(--scheduled)', ask: 'var(--due)', utility: 'var(--unknown)' };

interface Answer {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}

/** Posts one action to the dashboard's server; the reason and any list of problems come back with it. */
async function call(brand: string, action: string, payload: Record<string, unknown>): Promise<Answer> {
  try {
    const response = await fetch('/api/whatsapp-crm', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...payload, brand, action }) });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.status === 401) return { ok: false, status: 401, body: { error: 'You were signed out. Reload the page and sign in again.' } };
    return { ok: response.ok, status: response.status, body };
  } catch {
    return { ok: false, status: 0, body: { error: 'The dashboard could not be reached. Try again.' } };
  }
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const hashFor = (brand: string, flowId: string): string => `#/whatsapp/flows/${brand}/builder/${flowId}`;

interface Editor {
  key: string;
  element: HTMLElement;
  dirty(): boolean;
  hash: string;
  dispose(): void;
}
let mounted: Editor | null = null;

/** Called on every redraw of the dashboard: shows the editor when the address is a builder address, and takes it away (asking first if there is unsaved work) when it is not. */
export function syncFlowBuilder(route: { brand: string | null; flowId?: string } | null, host: BuilderHost): void {
  if (route && route.brand && route.flowId) {
    const key = `${route.brand}/${route.flowId}`;
    if (mounted?.key === key) return;
    mounted?.dispose();
    mounted = openEditor(host, route.brand, route.flowId, key);
    document.body.append(mounted.element);
    return;
  }
  if (!mounted) return;
  if (mounted.dirty() && !window.confirm('You have changes that are not saved. Leave without saving them?')) {
    location.hash = mounted.hash;
    return;
  }
  mounted.dispose();
  mounted = null;
}

function openEditor(host: BuilderHost, brand: string, flowId: string, key: string): Editor {
  const narrow = window.matchMedia(NARROW);
  let crm: CrmData | null = null;
  let status: CrmFlowGraph['status'] = 'draft';
  let dirty = false;
  let busy = false;
  let problems: string[] = [];
  let panelNode: string | null = null;
  let toastTimer = 0;
  let paletteOpen = true;

  const canvas: Canvas = createCanvas({
    maxNodes: MAX_NODES,
    onChange: () => markDirty(),
    onOpen: (id) => openPanel(id),
    onSelect: (id) => {
      if (id === null && panelNode !== null) closePanel();
    },
    onRefuse: (message) => toast(message),
  });

  const name = h('input', { type: 'text', class: 'fb-name', 'aria-label': 'Flow name', maxlength: '80', autocomplete: 'off' });
  const stateBadge = h('span', { class: 'fb-badge' });
  const unsavedBadge = h('span', { class: 'fb-badge fb-unsaved' }, 'UNSAVED');
  const toastEl = h('span', { class: 'fb-toast', role: 'status' });
  const validate = button('Validate', 'btn', () => void doValidate());
  const publish = button('Publish', 'btn', () => void doPublish());
  const save = button('Save', 'btn btn-primary', () => void doSave());
  const back = button(h('span', { class: 'fb-arrow', 'aria-hidden': 'true' }, '←'), 'btn btn-icon', () => leave(), 'Back to the flows');
  const note = h('div', { class: 'fb-note' }, 'Flow editing works best on a larger screen. You can view and pan the flow here - open this on a desktop to add and connect nodes.');
  const problemsBox = h('div', { class: 'fb-problems', role: 'status' });
  const panel = h('aside', { class: 'fb-panel' });
  const stage = h('div', { class: 'fb-stage' }, canvas.element, problemsBox);
  const palette = buildPalette();
  const body = h('div', { class: 'fb-body' }, palette.element, stage, panel);
  const element = h('div', { class: 'fb', role: 'dialog', 'aria-label': 'Flow builder' }, h('header', { class: 'fb-top' }, back, name, stateBadge, unsavedBadge, toastEl, h('span', { class: 'fb-spacer' }), validate, publish, save), note, body);
  element.classList.add('loading');

  /* ───────────── state ───────────── */

  const readOnly = (): boolean => narrow.matches || status === 'active';
  const targets = (id: string): GraphNode[] => canvas.graph().nodes.filter((n) => n.id !== id && n.type !== 'start');

  function refresh(): void {
    stateBadge.textContent = status === 'active' ? 'ACTIVE' : status === 'archived' ? 'ARCHIVED' : 'DRAFT';
    stateBadge.className = `fb-badge ${status === 'active' ? 'on' : ''}`;
    unsavedBadge.hidden = !dirty;
    publish.textContent = status === 'active' ? 'Unpublish' : 'Publish';
    for (const b of [validate, publish, save]) b.disabled = busy || crm === null;
    save.disabled = busy || crm === null || readOnly();
    name.disabled = readOnly();
    note.hidden = !narrow.matches;
    canvas.setLocked(readOnly());
    palette.element.classList.toggle('disabled', readOnly());
    palette.element.hidden = !paletteOpen;
    problemsBox.replaceChildren();
    problemsBox.hidden = problems.length === 0;
    if (problems.length) {
      problemsBox.append(
        h('div', { class: 'fb-problems-head' }, h('b', {}, problems.length === 1 ? '1 problem' : `${problems.length} problems`), button('Close', 'btn btn-quiet', () => { problems = []; canvas.highlight([]); refresh(); })),
        h('ul', {}, ...problems.map((p) => h('li', {}, p))),
      );
    }
    if (status === 'active') toastIfEmpty('This flow is live. Unpublish it to change it.');
  }

  function toastIfEmpty(text: string): void {
    if (!toastEl.textContent) toastEl.textContent = text;
  }
  function toast(text: string): void {
    toastEl.textContent = text;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toastEl.textContent = status === 'active' ? 'This flow is live. Unpublish it to change it.' : '';
    }, 4000);
  }
  function markDirty(): void {
    dirty = true;
    problems = [];
    canvas.highlight([]);
    refresh();
    if (panelNode) drawPanel();
  }

  /* ───────────── the panel ───────────── */

  function drawPanel(): void {
    const node = panelNode ? canvas.graph().nodes.find((n) => n.id === panelNode) : undefined;
    if (!node || !crm) return void panel.replaceChildren();
    const ctx = {
      node,
      trigger: canvas.graph().trigger,
      templates: crm.templates,
      groups: crm.groups,
      targets: targets(node.id),
      readOnly: readOnly(),
      connections: crm.connections,
      createSheet: async (title: string, headers: string[]): Promise<{ id: string; url: string; sheet: string }> => {
        const connectionId = typeof ctx.node.config['connectionId'] === 'string' ? ctx.node.config['connectionId'] : '';
        if (!connectionId) throw new Error('Choose a Google account first.');
        const answer = await call(brand, 'createSheet', { connectionId, title, headers });
        const id = answer.body['id'];
        if (!answer.ok || typeof id !== 'string') throw new Error(typeof answer.body['error'] === 'string' ? answer.body['error'] : 'The sheet could not be created. Try again.');
        return { id, url: typeof answer.body['url'] === 'string' ? answer.body['url'] : '', sheet: typeof answer.body['sheet'] === 'string' && answer.body['sheet'] ? answer.body['sheet'] : 'Sheet1' };
      },
      openConnectors: (): void => {
        location.hash = `#/whatsapp/connectors/${brand}`;
      },
      config: (config: Record<string, unknown>): void => {
        canvas.setGraph(setConfig(canvas.graph(), node.id, config));
        ctx.node = canvas.graph().nodes.find((n) => n.id === node.id) ?? node;
        markDirtyKeepPanel();
      },
      removeButton: (index: number): void => {
        canvas.setGraph(removeButton(canvas.graph(), node.id, index));
        ctx.node = canvas.graph().nodes.find((n) => n.id === node.id) ?? node;
        markDirtyKeepPanel();
      },
      setTrigger: (trigger: GraphTrigger | null): void => {
        canvas.setGraph(setTrigger(canvas.graph(), trigger));
        ctx.trigger = canvas.graph().trigger;
        markDirtyKeepPanel();
      },
      remove: (): void => {
        const id = node.id;
        closePanel();
        canvas.select(id);
        canvas.removeSelected();
      },
      close: closePanel,
    };
    panel.replaceChildren(nodePanel(ctx));
  }
  /** A change made in the panel: the flow is unsaved, but the form being typed in is left alone. */
  function markDirtyKeepPanel(): void {
    dirty = true;
    problems = [];
    canvas.highlight([]);
    refresh();
  }
  function openPanel(id: string): void {
    panelNode = id;
    canvas.select(id);
    element.classList.add('panel-open');
    drawPanel();
  }
  function closePanel(): void {
    panelNode = null;
    element.classList.remove('panel-open');
    panel.replaceChildren();
  }

  /* ───────────── the palette ───────────── */

  function buildPalette(): { element: HTMLElement } {
    const search = h('input', { type: 'search', placeholder: 'Search nodes...', 'aria-label': 'Search nodes', autocomplete: 'off' });
    const groups = h('div', { class: 'fb-groups' });
    const tiles: Array<{ el: HTMLElement; text: string; group: HTMLElement }> = [];
    for (const group of GROUPS) {
      const dot = h('span', { class: 'fb-dot' });
      dot.style.background = GROUP_TINT[group.id] ?? '';
      const heading = h('div', { class: 'fb-group-label' }, dot, group.label);
      const grid = h('div', { class: 'fb-tiles' });
      const section = h('section', {}, heading, grid);
      for (const type of group.types) {
        const meta = NODE_META[type];
        const tile = h('button', { type: 'button', class: 'fb-tile', 'data-type': type, title: meta.hint }, tintedMark(meta.mark, GROUP_TINT[group.id]), h('span', { class: 'fb-tile-name' }, meta.title));
        wireTile(tile, type);
        grid.append(tile);
        tiles.push({ el: tile, text: `${meta.title} ${typeId(type)}`.toLowerCase(), group: section });
      }
      groups.append(section);
    }
    search.addEventListener('input', () => {
      const q = search.value.trim().toLowerCase();
      for (const t of tiles) t.el.hidden = q !== '' && !t.text.includes(q);
      for (const section of groups.children) (section as HTMLElement).hidden = [...section.querySelectorAll<HTMLElement>('.fb-tile')].every((el) => el.hidden);
    });
    const collapse = button(flowIcon('minus'), 'btn btn-quiet btn-icon', () => {
      paletteOpen = false;
      refresh();
      openTab.hidden = false;
    }, 'Hide the nodes');
    const openTab = button('Nodes', 'btn fb-show-palette', () => {
      paletteOpen = true;
      openTab.hidden = true;
      refresh();
    });
    openTab.hidden = true;
    stage.append(openTab);
    return { element: h('aside', { class: 'fb-palette' }, h('div', { class: 'fb-palette-head' }, h('div', {}, h('b', {}, 'Nodes'), h('div', { class: 'muted' }, 'Drag onto the canvas')), collapse), search, groups) };
  }

  /** A tile is dragged with the pointer (so it works the same with a mouse, a pen or a script); a plain click adds the step at the centre. */
  function wireTile(tile: HTMLElement, type: NodeType): void {
    tile.addEventListener('pointerdown', (down) => {
      if (down.button !== 0 || readOnly()) return;
      const startX = down.clientX;
      const startY = down.clientY;
      let ghost: HTMLElement | null = null;
      const move = (e: PointerEvent): void => {
        if (!ghost && Math.hypot(e.clientX - startX, e.clientY - startY) > 5) {
          ghost = h('div', { class: 'fb-ghost' }, NODE_META[type].title);
          document.body.append(ghost);
        }
        if (ghost) {
          ghost.style.left = `${e.clientX + 8}px`;
          ghost.style.top = `${e.clientY + 8}px`;
        }
      };
      const up = (e: PointerEvent): void => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        const dragged = ghost !== null;
        ghost?.remove();
        if (!dragged) return;
        const r = canvas.element.getBoundingClientRect();
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) canvas.dropAt(type, e.clientX, e.clientY);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    });
    tile.addEventListener('click', () => {
      if (!readOnly()) canvas.addAtCenter(type);
    });
  }

  /* ───────────── loading and saving ───────────── */

  const payload = (): Record<string, unknown> => {
    const g: FlowGraphData = canvas.graph();
    return { id: flowId, name: name.value.trim() || 'Untitled flow', trigger: g.trigger, nodes: g.nodes, edges: g.edges };
  };

  async function load(): Promise<void> {
    try {
      crm = await host.loadCrm(brand);
    } catch (error) {
      element.classList.remove('loading');
      toast(error instanceof Error ? error.message : 'The flow could not be loaded.');
      return;
    }
    const flow = crm.flowGraphs.find((f) => f.id === flowId);
    element.classList.remove('loading');
    if (!flow) {
      toast('This flow does not exist (it may have been deleted).');
      crm = null;
      refresh();
      return;
    }
    status = flow.status;
    name.value = flow.name;
    canvas.setGraph({ name: flow.name, trigger: flow.trigger, nodes: flow.nodes, edges: flow.edges });
    dirty = false;
    refresh();
    canvas.fit();
  }

  async function doSave(): Promise<boolean> {
    if (busy || readOnly()) return false;
    busy = true;
    refresh();
    const answer = await call(brand, 'saveFlowGraph', payload());
    busy = false;
    if (answer.ok) {
      dirty = false;
      toast('Saved');
    } else toast(String(answer.body['error'] ?? 'That could not be saved.'));
    refresh();
    return answer.ok;
  }

  async function check(): Promise<boolean> {
    const answer = await call(brand, 'validateFlowGraph', { id: flowId });
    if (!answer.ok) {
      toast(String(answer.body['error'] ?? 'That could not be checked.'));
      return false;
    }
    problems = strings(answer.body['problems']);
    canvas.highlight(strings(answer.body['nodes']));
    refresh();
    toast(problems.length ? '' : 'No problems found. The flow is ready to publish.');
    return problems.length === 0;
  }

  async function doValidate(): Promise<void> {
    if (busy) return;
    if (dirty && !readOnly() && !(await doSave())) return;
    busy = true;
    refresh();
    await check();
    busy = false;
    refresh();
  }

  async function doPublish(): Promise<void> {
    if (busy) return;
    if (status === 'active') {
      if (!window.confirm('Unpublish this flow? It stops answering people. Anyone in the middle of it is left where they are.')) return;
      busy = true;
      refresh();
      const done = await call(brand, 'unpublishFlowGraph', { id: flowId });
      busy = false;
      if (done.ok) {
        status = 'draft';
        toastEl.textContent = '';
        toast('Unpublished');
      } else toast(String(done.body['error'] ?? 'That could not be done.'));
      refresh();
      return;
    }
    if (dirty && !(await doSave())) return;
    if (!window.confirm('Publish this flow? This starts answering real people on WhatsApp.')) return;
    busy = true;
    refresh();
    const answer = await call(brand, 'publishFlowGraph', { id: flowId });
    if (answer.ok) {
      status = 'active';
      problems = [];
      canvas.highlight([]);
      toastEl.textContent = '';
      toast('Published: this flow now answers people');
    } else {
      toast(String(answer.body['error'] ?? 'That could not be published.'));
      if (answer.status === 409 && strings(answer.body['problems']).length) await check();
    }
    busy = false;
    refresh();
  }

  function leave(): void {
    if (dirty && !window.confirm('You have changes that are not saved. Leave without saving them?')) return;
    dirty = false;
    location.hash = `#/whatsapp/flows/${brand}`;
  }

  /* ───────────── wiring ───────────── */

  name.addEventListener('input', () => {
    dirty = true;
    refresh();
  });
  const onSize = (): void => {
    refresh();
    if (panelNode) drawPanel();
  };
  narrow.addEventListener('change', onSize);
  const beforeUnload = (event: BeforeUnloadEvent): void => {
    if (dirty) event.preventDefault();
  };
  window.addEventListener('beforeunload', beforeUnload);
  const resize = new ResizeObserver(() => canvas.shown());
  resize.observe(canvas.element);
  refresh();
  void load();

  return {
    key,
    element,
    hash: hashFor(brand, flowId),
    dirty: () => dirty,
    dispose: () => {
      narrow.removeEventListener('change', onSize);
      window.removeEventListener('beforeunload', beforeUnload);
      resize.disconnect();
      window.clearTimeout(toastTimer);
      element.remove();
    },
  };
}
