/**
 * The canvas of the flow builder: steps drawn as cards on a dotted surface you can pan and zoom, connections drawn as curves, steps you
 * can drag, select, open and delete, and outputs you can drag onto another step to connect. The maths and every edit of the graph are in
 * flow-canvas-logic.ts; this file only turns pointer events into those edits and draws the result.
 */
import { portsOf, type FlowGraphData, type GraphNode, type NodeType } from '../shared/flow-graph.ts';
import {
  NODE_META, NODE_WIDTH, PORT_ROW, addNode, autoLayout, canConnect, connect, disconnect, duplicateNode, edgeMid, edgePath, fitView, inputPoint, moveNode, nodeAt, nodeHeight, outputPoint,
  removeNode, snap, summaryOf, toWorld, triggerLabel, typeId, zoomAt, type Point, type View,
} from './flow-canvas-logic.ts';
import { h } from './ui.ts';

/** One output row's height, set through the element's style property because the page's security policy blocks style="..." attributes. */
function sized(row: HTMLElement): HTMLElement {
  row.style.height = `${PORT_ROW}px`;
  return row;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const DOUBLE_CLICK_MS = 380;
const DRAG_PX = 3;

export interface CanvasOptions {
  onChange(graph: FlowGraphData): void;
  /** A step was double-clicked or its edit button pressed. */
  onOpen(id: string): void;
  onSelect(id: string | null): void;
  /** Something the person tried that is not allowed (too many steps), in words. */
  onRefuse(message: string): void;
  maxNodes: number;
}

export interface Canvas {
  element: HTMLElement;
  graph(): FlowGraphData;
  setGraph(graph: FlowGraphData, fit?: boolean): void;
  selected(): string | null;
  select(id: string | null): void;
  highlight(ids: readonly string[]): void;
  setLocked(locked: boolean): void;
  zoomBy(factor: number): void;
  fit(): void;
  arrange(): void;
  addAtCenter(type: NodeType): void;
  dropAt(type: NodeType, clientX: number, clientY: number): void;
  removeSelected(): void;
  /** The canvas was shown or resized: fit again if it has never been fitted. */
  shown(): void;
}

const svgEl = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: Node[]): SVGElementTagNameMap[K] => {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...kids);
  return el;
};

const ICONS = {
  edit: ['M4 20h4L19 9l-4-4L4 16z', 'M13 7l4 4'],
  copy: ['M8 8h11v11H8z', 'M5 15V5h10'],
  trash: ['M5 7h14', 'M9 7V4h6v3', 'M7 7l1 13h8l1-13'],
  plus: ['M12 5v14', 'M5 12h14'],
  minus: ['M5 12h14'],
  fit: ['M4 9V4h5', 'M20 9V4h-5', 'M4 15v5h5', 'M20 15v5h-5'],
  lock: ['M6 11h12v9H6z', 'M8 11V8a4 4 0 0 1 8 0v3'],
  unlock: ['M6 11h12v9H6z', 'M8 11V8a4 4 0 0 1 7-2'],
  arrange: ['M4 5h6v4H4z', 'M14 5h6v4h-6z', 'M9 15h6v4H9z', 'M7 9v3h10V9', 'M12 12v3'],
  x: ['M7 7l10 10', 'M17 7L7 17'],
} as const;
export type FlowIcon = keyof typeof ICONS;

export function flowIcon(name: FlowIcon): SVGSVGElement {
  return svgEl('svg', { viewBox: '0 0 24 24', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, ...ICONS[name].map((d) => svgEl('path', { d })));
}

type Gesture =
  | { kind: 'pan'; start: Point; view: View; moved: boolean }
  | { kind: 'drag'; id: string; start: Point; origin: Point; moved: boolean }
  | { kind: 'connect'; from: string; port: string; at: Point };

export function createCanvas(options: CanvasOptions): Canvas {
  let graph: FlowGraphData = { name: '', trigger: null, nodes: [], edges: [] };
  let view: View = { x: 40, y: 40, zoom: 1 };
  let selection: { node: string | null; edge: { from: string; port: string } | null } = { node: null, edge: null };
  let locked = false;
  let bad = new Set<string>();
  let gesture: Gesture | null = null;
  let fitted = false;
  let lastDown: { id: string; at: number } | null = null;

  const edgesLayer = svgEl('svg', { class: 'fc-edges', width: '1', height: '1' });
  const world = h('div', { class: 'fc-world' }, edgesLayer);
  const root = h('div', { class: 'fc', tabindex: '0', role: 'application', 'aria-label': 'Flow canvas' }, world);
  const nodeEls = new Map<string, HTMLElement>();

  const rect = (): DOMRect => root.getBoundingClientRect();
  const local = (e: { clientX: number; clientY: number }): Point => ({ x: e.clientX - rect().left, y: e.clientY - rect().top });
  const worldPoint = (e: { clientX: number; clientY: number }): Point => toWorld(view, local(e));
  const find = (id: string): GraphNode | undefined => graph.nodes.find((n) => n.id === id);

  const applyView = (): void => {
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
    root.style.backgroundSize = `${20 * view.zoom}px ${20 * view.zoom}px`;
    root.style.backgroundPosition = `${view.x}px ${view.y}px`;
  };

  const commit = (next: FlowGraphData): void => {
    graph = next;
    render();
    options.onChange(graph);
  };

  /* ───────────── drawing ───────────── */

  function nodeEl(node: GraphNode): HTMLElement {
    const meta = NODE_META[node.type];
    const isStart = node.type === 'start';
    const ports = portsOf(node);
    const card = h(
      'div',
      { class: `fc-node fc-${meta.group}${selection.node === node.id ? ' selected' : ''}${bad.has(node.id) ? ' fc-bad' : ''}`, 'data-id': node.id },
      isStart ? null : h('span', { class: 'fc-in', title: 'Input' }),
      h(
        'div',
        { class: 'fc-head' },
        h('span', { class: 'fc-mark' }, isStart ? h('span', { class: 'fc-play' }) : meta.mark),
        h('div', { class: 'fc-titles' }, h('div', { class: 'fc-title' }, meta.title), h('div', { class: 'fc-type' }, isStart ? triggerLabel(graph.trigger) : typeId(node.type))),
      ),
      h('div', { class: 'fc-sum' }, summaryOf(node)),
      h(
        'div',
        { class: 'fc-ports' },
        ...(ports.length === 0 ? [h('div', { class: 'fc-port' })] : ports.map((p) => sized(h('div', { class: `fc-port${p.tone === 'bad' ? ' bad' : ''}` }, ports.length === 1 && p.id === 'next' ? null : h('span', { class: 'fc-label' }, p.label), h('span', { class: 'fc-out', 'data-port': p.id, title: p.label }))))),
      ),
    );
    // The page's security policy blocks style="..." attributes, so the card is placed and sized through its own style properties, which it allows.
    card.style.left = `${node.x}px`;
    card.style.top = `${node.y}px`;
    card.style.width = `${NODE_WIDTH}px`;
    card.style.height = `${nodeHeight(node)}px`;
    if (selection.node === node.id && !locked) {
      const act = (icon: FlowIcon, label: string, run: () => void): HTMLElement => {
        const b = h('button', { type: 'button', class: 'fc-act', 'aria-label': label, title: label }, flowIcon(icon));
        b.addEventListener('pointerdown', (e) => e.stopPropagation());
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          run();
        });
        return b;
      };
      card.append(h('div', { class: 'fc-pill' }, act('edit', 'Edit', () => options.onOpen(node.id)), isStart ? null : act('copy', 'Duplicate', () => duplicate(node.id)), isStart ? null : act('trash', 'Delete', () => commit(removeNodeAndSelect(node.id)))));
    }
    return card;
  }

  function renderEdges(): void {
    edgesLayer.replaceChildren();
    for (const e of graph.edges) {
      const from = find(e.from);
      const to = find(e.to);
      const port = from ? portsOf(from).find((p) => p.id === e.fromPort) : undefined;
      if (!from || !to || !port) continue;
      const a = outputPoint(from, e.fromPort);
      const b = inputPoint(to);
      const mid = edgeMid(a, b);
      const chosen = selection.edge?.from === e.from && selection.edge.port === e.fromPort;
      const group = svgEl('g', { class: `fc-edge ${port.tone}${chosen ? ' selected' : ''}`, 'data-from': e.from, 'data-port': e.fromPort });
      const d = edgePath(a, b);
      const hit = svgEl('path', { d, class: 'fc-edge-hit' });
      const handle = svgEl('g', { class: 'fc-edge-del', transform: `translate(${mid.x} ${mid.y})` }, svgEl('circle', { r: '9' }), svgEl('path', { d: 'M -3.5 -3.5 L 3.5 3.5 M 3.5 -3.5 L -3.5 3.5' }));
      handle.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      handle.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (!locked) commit(disconnect(graph, e.from, e.fromPort));
      });
      hit.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
        root.focus();
        selection = { node: null, edge: { from: e.from, port: e.fromPort } };
        options.onSelect(null);
        render();
      });
      group.append(svgEl('path', { d, class: 'fc-edge-line' }), hit, handle);
      edgesLayer.append(group);
    }
  }

  function render(): void {
    for (const el of nodeEls.values()) el.remove();
    nodeEls.clear();
    for (const node of graph.nodes) {
      const el = nodeEl(node);
      nodeEls.set(node.id, el);
      world.append(el);
    }
    renderEdges();
    applyView();
    root.classList.toggle('locked', locked);
  }

  /** A drag only moves one card and its curves: the rest of the page is left alone so the pointer is never under a card that is being rebuilt. */
  function placeNode(id: string): void {
    const node = find(id);
    const el = nodeEls.get(id);
    if (!node || !el) return;
    el.style.left = `${node.x}px`;
    el.style.top = `${node.y}px`;
    renderEdges();
  }

  let ghost: SVGPathElement | null = null;
  function drawGhost(from: string, port: string, to: Point): void {
    const source = find(from);
    if (!source) return;
    ghost ??= svgEl('path', { class: 'fc-ghost' });
    if (!ghost.isConnected) edgesLayer.append(ghost);
    ghost.setAttribute('d', edgePath(outputPoint(source, port), to));
  }

  const removeNodeAndSelect = (id: string): FlowGraphData => {
    selection = { node: null, edge: null };
    options.onSelect(null);
    return removeNode(graph, id);
  };

  function duplicate(id: string): void {
    if (graph.nodes.length >= options.maxNodes) return options.onRefuse(`A flow can have at most ${options.maxNodes} steps.`);
    const made = duplicateNode(graph, id);
    if (made.id) {
      selection = { node: made.id, edge: null };
      options.onSelect(made.id);
      commit(made.graph);
    }
  }

  function add(type: NodeType, at: Point): void {
    if (locked) return;
    if (graph.nodes.length >= options.maxNodes) return options.onRefuse(`A flow can have at most ${options.maxNodes} steps.`);
    if (type === 'start') return;
    const made = addNode(graph, type, at.x - NODE_WIDTH / 2, at.y - 30);
    selection = { node: made.id, edge: null };
    options.onSelect(made.id);
    commit(made.graph);
  }

  /* ───────────── pointer ───────────── */

  root.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('.fc-tools') || target.closest('.fc-note')) return;
    root.focus({ preventScroll: true });
    root.setPointerCapture(e.pointerId);
    const p = worldPoint(e);
    const dot = target.closest<HTMLElement>('.fc-out');
    const cardEl = target.closest<HTMLElement>('.fc-node');
    if (dot && cardEl && !locked) {
      gesture = { kind: 'connect', from: cardEl.dataset['id'] ?? '', port: dot.dataset['port'] ?? '', at: p };
      return;
    }
    if (cardEl) {
      const id = cardEl.dataset['id'] ?? '';
      const now = Date.now();
      if (lastDown && lastDown.id === id && now - lastDown.at < DOUBLE_CLICK_MS) {
        lastDown = null;
        options.onOpen(id);
        gesture = null;
        return;
      }
      lastDown = { id, at: now };
      if (selection.node !== id) {
        selection = { node: id, edge: null };
        options.onSelect(id);
        render();
      }
      const node = find(id);
      if (node && !locked) gesture = { kind: 'drag', id, start: p, origin: { x: node.x, y: node.y }, moved: false };
      return;
    }
    // The empty canvas: deselect, and a drag pans.
    if (selection.node !== null || selection.edge !== null) {
      selection = { node: null, edge: null };
      options.onSelect(null);
      render();
    }
    gesture = { kind: 'pan', start: local(e), view, moved: false };
  });

  root.addEventListener('pointermove', (e) => {
    if (!gesture) return;
    if (gesture.kind === 'pan') {
      const l = local(e);
      view = { ...gesture.view, x: gesture.view.x + l.x - gesture.start.x, y: gesture.view.y + l.y - gesture.start.y };
      applyView();
    } else if (gesture.kind === 'drag') {
      const p = worldPoint(e);
      const dx = p.x - gesture.start.x;
      const dy = p.y - gesture.start.y;
      if (!gesture.moved && Math.hypot(dx, dy) * view.zoom < DRAG_PX) return;
      gesture.moved = true;
      graph = moveNode(graph, gesture.id, gesture.origin.x + dx, gesture.origin.y + dy);
      placeNode(gesture.id);
    } else {
      const g = gesture;
      g.at = worldPoint(e);
      drawGhost(g.from, g.port, g.at);
      const over = nodeAt(graph.nodes, g.at);
      for (const [id, el] of nodeEls) el.classList.toggle('fc-target', over?.id === id && canConnect(graph, g.from, g.port, id));
    }
  });

  const finish = (e: PointerEvent): void => {
    const done = gesture;
    gesture = null;
    if (root.hasPointerCapture(e.pointerId)) root.releasePointerCapture(e.pointerId);
    for (const el of nodeEls.values()) el.classList.remove('fc-target');
    ghost?.remove();
    if (!done) return;
    if (done.kind === 'drag' && done.moved) {
      const node = find(done.id);
      if (node) commit(moveNode(graph, done.id, snap(node.x), snap(node.y)));
    } else if (done.kind === 'connect') {
      const target = nodeAt(graph.nodes, worldPoint(e));
      if (target && canConnect(graph, done.from, done.port, target.id)) commit(connect(graph, done.from, done.port, target.id));
      else renderEdges();
    }
  };
  root.addEventListener('pointerup', finish);
  root.addEventListener('pointercancel', finish);

  root.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      view = zoomAt(view, local(e), Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
      applyView();
    },
    { passive: false },
  );

  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Delete' && e.key !== 'Backspace') return;
    if (locked) return;
    e.preventDefault();
    removeSelected();
  });

  function removeSelected(): void {
    if (locked) return;
    if (selection.node && find(selection.node)?.type !== 'start') commit(removeNodeAndSelect(selection.node));
    else if (selection.edge) {
      const { from, port } = selection.edge;
      selection = { node: null, edge: null };
      commit(disconnect(graph, from, port));
    }
  }

  /* ───────────── the control strip ───────────── */

  const tool = (icon: FlowIcon, label: string, run: () => void): HTMLButtonElement => {
    const b = h('button', { type: 'button', class: 'fc-tool', 'aria-label': label, title: label }, flowIcon(icon));
    b.addEventListener('click', run);
    return b;
  };
  const center = (): Point => ({ x: rect().width / 2, y: rect().height / 2 });
  const lockButton = tool('unlock', 'Lock the canvas', () => api.setLocked(!locked));
  const zoomBy = (factor: number): void => {
    view = zoomAt(view, center(), factor);
    applyView();
  };
  root.append(h('div', { class: 'fc-tools' }, tool('plus', 'Zoom in', () => zoomBy(1.25)), tool('minus', 'Zoom out', () => zoomBy(0.8)), tool('fit', 'Fit the whole flow', () => api.fit()), lockButton, tool('arrange', 'Arrange the steps', () => api.arrange())));

  const api: Canvas = {
    element: root,
    graph: () => graph,
    setGraph(next, fit = false) {
      graph = next;
      if (selection.node && !find(selection.node)) selection = { node: null, edge: null };
      render();
      if (fit) api.fit();
    },
    selected: () => selection.node,
    select(id) {
      selection = { node: id, edge: null };
      render();
    },
    highlight(ids) {
      bad = new Set(ids);
      render();
    },
    setLocked(value) {
      if (value === locked) return;
      locked = value;
      lockButton.replaceChildren(flowIcon(value ? 'lock' : 'unlock'));
      lockButton.title = value ? 'Unlock the canvas' : 'Lock the canvas';
      lockButton.setAttribute('aria-label', lockButton.title);
      render();
    },
    zoomBy,
    fit() {
      const r = rect();
      fitted = r.width > 0;
      view = fitView(graph.nodes, r.width, r.height);
      applyView();
    },
    arrange() {
      if (locked) return;
      commit(autoLayout(graph));
      api.fit();
    },
    addAtCenter(type) {
      add(type, toWorld(view, center()));
    },
    dropAt(type, clientX, clientY) {
      add(type, worldPoint({ clientX, clientY }));
    },
    removeSelected,
    shown() {
      if (!fitted && rect().width > 0) api.fit();
    },
  };
  applyView();
  return api;
}
