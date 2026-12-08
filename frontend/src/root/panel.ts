import type { TerminalPane } from "../terminal/pane";

/** How the root agent's panel opens over the tabs ([root] layout). */
export type RootLayout = "drawer" | "overlay" | "top";

export const ROOT_LAYOUTS: [RootLayout, string][] = [
  ["drawer", "Drawer from the right"],
  ["overlay", "Floating"],
  ["top", "Drop down from the top"],
];

/** The layout to use for a configured value; anything unknown is a drawer. */
export function rootLayout(value: string | undefined): RootLayout {
  return ROOT_LAYOUTS.some(([l]) => l === value) ? (value as RootLayout) : "drawer";
}

/** Whether a layout can be docked: the floating panel always floats. */
export function dockable(layout: RootLayout): boolean {
  return layout !== "overlay";
}

/**
 * The panel's size in percent of the window, one per layout ([root] drawer_width and so on), and
 * where the floating one has its centre (overlay_x, overlay_y; 50 and 50 is the middle).
 */
export interface PanelSizes {
  drawer_width: number;
  top_height: number;
  overlay_width: number;
  overlay_height: number;
  overlay_x: number;
  overlay_y: number;
}

/** The smallest panel in pixels, and the largest in percent of the window. */
export const PANEL_MIN_WIDTH = 320;
export const PANEL_MIN_HEIGHT = 160;
export const PANEL_MAX_PERCENT = 85;

/** An edge or corner of the panel, by compass point. */
export type Edge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

/**
 * The edges a layout can be dragged by. The drawer hangs on the right and the drop-down under
 * the tab bar, so each has one free edge; the overlay can be taken by any.
 */
export function edgesFor(layout: RootLayout): Edge[] {
  switch (layout) {
    case "drawer":
      return ["w"];
    case "top":
      return ["s"];
    case "overlay":
      return ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
  }
}

/** The sizes a layout uses, and so the ones dragging it changes. */
export function sizeKeys(layout: RootLayout): (keyof PanelSizes)[] {
  switch (layout) {
    case "drawer":
      return ["drawer_width"];
    case "top":
      return ["top_height"];
    case "overlay":
      return ["overlay_width", "overlay_height"];
  }
}

/** px along an axis of the given extent, kept within the limits, in percent to one decimal. */
function percentOf(px: number, extent: number, minPx: number): number {
  const max = (extent * PANEL_MAX_PERCENT) / 100;
  const clamped = Math.min(Math.max(px, Math.min(minPx, max)), max);
  return Math.round((clamped / extent) * 1000) / 10;
}

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * The sizes after dragging edge to the pointer at (x, y). rect is where the panel was when the
 * drag began. The overlay stays centred, so it grows by as much on the far side as on the near.
 */
export function dragSizes(
  layout: RootLayout,
  edge: Edge,
  rect: Rect,
  x: number,
  y: number,
  win: { width: number; height: number },
  sizes: PanelSizes,
): PanelSizes {
  const out = { ...sizes };
  switch (layout) {
    case "drawer":
      out.drawer_width = percentOf(rect.right - x, win.width, PANEL_MIN_WIDTH);
      break;
    case "top":
      out.top_height = percentOf(y - rect.top, win.height, PANEL_MIN_HEIGHT);
      break;
    case "overlay":
      if (edge.includes("e") || edge.includes("w")) {
        out.overlay_width = percentOf(2 * Math.abs(x - (rect.left + rect.right) / 2), win.width, PANEL_MIN_WIDTH);
      }
      if (edge.includes("n") || edge.includes("s")) {
        out.overlay_height = percentOf(2 * Math.abs(y - (rect.top + rect.bottom) / 2), win.height, PANEL_MIN_HEIGHT);
      }
      break;
  }
  return out;
}

/** v as a percentage of extent, to one decimal. */
function percent(v: number, extent: number): number {
  return Math.round((v / extent) * 1000) / 10;
}

/**
 * Where the panel goes when its bar, grabbed at (grabX, grabY) inside rect, is dragged to the
 * pointer at (x, y): its centre in percent of the window, kept so the whole panel stays inside.
 */
export function movedTo(rect: Rect, grabX: number, grabY: number, x: number, y: number, win: { width: number; height: number }): { overlay_x: number; overlay_y: number } {
  const w = rect.right - rect.left;
  const h = rect.bottom - rect.top;
  const centre = (pos: number, size: number, extent: number) =>
    size >= extent ? extent / 2 : Math.min(Math.max(pos + size / 2, size / 2), extent - size / 2);
  return {
    overlay_x: percent(centre(x - grabX, w, win.width), win.width),
    overlay_y: percent(centre(y - grabY, h, win.height), win.height),
  };
}

/**
 * The floating panel's size and place for a panel that sits at rect now: what a drawer or a
 * drop-down turns into when it is dragged off its edge, the same size and where it was.
 */
export function floatingAt(rect: Rect, win: { width: number; height: number }): Pick<PanelSizes, "overlay_width" | "overlay_height" | "overlay_x" | "overlay_y"> {
  return {
    overlay_width: percentOf(rect.right - rect.left, win.width, PANEL_MIN_WIDTH),
    overlay_height: percentOf(rect.bottom - rect.top, win.height, PANEL_MIN_HEIGHT),
    overlay_x: percent((rect.left + rect.right) / 2, win.width),
    overlay_y: percent((rect.top + rect.bottom) / 2, win.height),
  };
}

/** Where something on screen sits, as far as the Root button cares. */
export interface Obstacle {
  left: number;
  right: number;
  bottom: number;
}

/**
 * How far from the right edge the Root button goes so that it covers nothing: left of
 * whatever reaches down into its corner from the right edge (the Claude sidebar, a drawer).
 * It sat at a fixed 16 px and lay over the sidebar's "+ New session". Things that stop short
 * of the corner (a drop-down, the centred overlay) leave it where it is.
 */
export function fabRight(obstacles: Obstacle[], width: number, height: number, margin = 16, reach = 56): number {
  let right = margin;
  // Round again after every move: the drawer opens left of the sidebar, so it is in the way
  // only once the button has made way for the sidebar.
  for (let moved = true; moved; ) {
    moved = false;
    for (const o of obstacles) {
      if (o.right < width - right || o.bottom < height - reach) continue;
      const r = width - o.left + margin;
      if (r > right) {
        right = r;
        moved = true;
      }
    }
  }
  return right;
}

/**
 * The root agent's panel. It lies over the tabs rather than in one: the root agent belongs to no
 * project, and a tab of its own was one more thing to scroll past. A small button in the corner
 * (and the Claude sidebar, and a key) brings it up; it holds the one pane the agent runs in.
 * Docked, it sits beside the terminals instead, and they make room for it while it is open.
 */
export class RootPanel {
  readonly element = document.createElement("div");
  readonly fab = document.createElement("button");
  private body = document.createElement("div");
  private dot = document.createElement("span");
  private handles: HTMLElement[] = [];
  private layout: RootLayout = "drawer";
  private sizes: PanelSizes = { drawer_width: 45, top_height: 50, overlay_width: 72, overlay_height: 78, overlay_x: 50, overlay_y: 50 };
  pane?: TerminalPane;
  /** Called after it was shown or hidden, so the focus can go where it belongs. */
  onVisibility?: (open: boolean) => void;
  /** Called when a drag has ended, with the sizes it changed (to be remembered). */
  onResize?: (sizes: Partial<PanelSizes>) => void;
  /**
   * Called as a drag by the bar begins, for a panel that is not floating yet: it has to become
   * the floating one (and leave its dock) before it can follow the pointer.
   */
  onFloat?: () => void;
  /** Called when the panel has been dragged somewhere, with its new size and place. */
  onMoved?: (sizes: Partial<PanelSizes>) => void;

  constructor(label: string) {
    this.element.className = "root-panel root-drawer";
    this.element.hidden = true;
    this.body.className = "root-panel-body";
    this.element.append(this.body);
    for (const edge of edgesFor("overlay")) {
      const h = document.createElement("div");
      h.className = "root-resize";
      h.dataset.edge = edge;
      h.addEventListener("pointerdown", (e) => this.drag(e, h, edge));
      this.handles.push(h);
    }
    this.element.append(...this.handles);
    this.applySizes();

    this.fab.className = "root-fab";
    this.fab.hidden = true;
    this.fab.title = label ? `Root agent (${label})` : "Root agent";
    this.dot.className = "status-dot";
    const name = document.createElement("span");
    name.textContent = "Root";
    this.fab.append(this.dot, name);
    // The focus stays where it was until the panel takes it.
    this.fab.addEventListener("mousedown", (e) => e.preventDefault());
    this.fab.addEventListener("click", () => this.toggle());
  }

  get open(): boolean {
    return !this.element.hidden;
  }

  mount(pane: TerminalPane) {
    this.pane = pane;
    this.body.replaceChildren(pane.element);
    this.fab.hidden = false;
    // The pane's bar is the panel's title bar: dragging it takes the panel anywhere.
    pane.bar.element.classList.add("root-grip");
    pane.bar.element.addEventListener("pointerdown", (e) => this.move(e));
  }

  /** The agent ended: nothing left to show. */
  unmount() {
    this.hide();
    this.pane = undefined;
    this.body.replaceChildren();
    this.fab.hidden = true;
  }

  show() {
    if (!this.pane) return;
    const was = this.open;
    this.element.hidden = false;
    this.fab.classList.add("open");
    this.pane.setVisible(true);
    this.pane.relayout();
    this.pane.focus();
    if (!was) this.onVisibility?.(true);
  }

  hide() {
    if (!this.open) return;
    this.element.hidden = true;
    this.fab.classList.remove("open");
    this.pane?.setVisible(false);
    this.onVisibility?.(false);
  }

  toggle() {
    if (this.open) this.hide();
    else this.show();
  }

  /** Whether it takes part in the layout rather than lying over it. */
  get docked(): boolean {
    return this.element.classList.contains("docked");
  }

  /** Where it docks: "side" (right of the terminals), "top" (above them), or "" when it floats. */
  get dockedAt(): "side" | "top" | "" {
    if (!this.docked) return "";
    return this.layout === "top" ? "top" : "side";
  }

  setLayout(layout: RootLayout, docked = false) {
    this.layout = layout;
    for (const [l] of ROOT_LAYOUTS) this.element.classList.toggle(`root-${l}`, l === layout);
    this.element.classList.toggle("docked", docked && dockable(layout));
    const edges = edgesFor(layout);
    for (const h of this.handles) h.hidden = !edges.includes(h.dataset.edge as Edge);
    if (this.open) this.pane?.relayout();
  }

  setSizes(sizes: PanelSizes) {
    const { drawer_width, top_height, overlay_width, overlay_height, overlay_x, overlay_y } = sizes;
    this.sizes = { drawer_width, top_height, overlay_width, overlay_height, overlay_x: overlay_x ?? 50, overlay_y: overlay_y ?? 50 };
    this.applySizes();
  }

  /** Whether the floating panel sits somewhere other than the middle. */
  get offCentre(): boolean {
    return this.sizes.overlay_x !== 50 || this.sizes.overlay_y !== 50;
  }

  private applySizes() {
    const s = this.element.style;
    s.setProperty("--root-drawer-w", `${this.sizes.drawer_width}vw`);
    s.setProperty("--root-top-h", `${this.sizes.top_height}vh`);
    s.setProperty("--root-overlay-w", `${this.sizes.overlay_width}vw`);
    s.setProperty("--root-overlay-h", `${this.sizes.overlay_height}vh`);
    s.setProperty("--root-overlay-x", `${this.sizes.overlay_x}vw`);
    s.setProperty("--root-overlay-y", `${this.sizes.overlay_y}vh`);
  }

  /**
   * Follow the pointer from the bar: the panel floats where it is let go. A drawer or a
   * drop-down comes off its edge as a floating panel of the same size once the pointer has
   * gone a few pixels, so a click on the bar stays a click.
   */
  private move(e: PointerEvent) {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const win = () => ({ width: window.innerWidth, height: window.innerHeight });
    let rect: Rect | undefined;
    let grabX = 0;
    let grabY = 0;
    const follow = (ev: PointerEvent) => {
      if (!rect) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
        const r = this.element.getBoundingClientRect();
        rect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
        grabX = startX - r.left;
        grabY = startY - r.top;
        if (this.layout !== "overlay" || this.docked) {
          this.sizes = { ...this.sizes, ...floatingAt(rect, win()) };
          this.applySizes();
          this.onFloat?.();
        }
        this.element.classList.add("moving");
      }
      this.sizes = { ...this.sizes, ...movedTo(rect, grabX, grabY, ev.clientX, ev.clientY, win()) };
      this.applySizes();
    };
    const end = () => {
      window.removeEventListener("pointermove", follow);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      if (!rect) return;
      this.element.classList.remove("moving");
      const { overlay_width, overlay_height, overlay_x, overlay_y } = this.sizes;
      this.onMoved?.({ overlay_width, overlay_height, overlay_x, overlay_y });
      this.pane?.focus();
    };
    // On the window rather than captured by the bar: leaving its dock moves the panel in the
    // document, and that would end a capture.
    window.addEventListener("pointermove", follow);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  }

  /** Follow the pointer from an edge until the button comes up; the terminal refits as it goes. */
  private drag(e: PointerEvent, handle: HTMLElement, edge: Edge) {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const r = this.element.getBoundingClientRect();
    const rect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    const layout = this.layout;
    const before = this.sizes;
    this.element.classList.add("resizing");
    handle.classList.add("active");
    const move = (ev: PointerEvent) => {
      this.sizes = dragSizes(layout, edge, rect, ev.clientX, ev.clientY, { width: window.innerWidth, height: window.innerHeight }, this.sizes);
      this.applySizes();
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      this.element.classList.remove("resizing");
      handle.classList.remove("active");
      // A click on the edge is no reason to write the config.
      const keys = sizeKeys(layout).filter((k) => this.sizes[k] !== before[k]);
      if (keys.length) this.onResize?.(Object.fromEntries(keys.map((k) => [k, this.sizes[k]])));
      this.pane?.focus();
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  }

  /** The agent's state for the button's dot: running / waiting / done / "". */
  setStatus(status: string) {
    this.fab.className = "root-fab" + (status ? ` status-${status}` : "") + (this.open ? " open" : "");
    this.dot.hidden = !status;
  }
}
