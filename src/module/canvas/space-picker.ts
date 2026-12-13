/**
 * Picking spots on the canvas for a token: a ghost of it follows the cursor, snapped to the grid,
 * over a shaded area of where it may go. Used to place deployables and to push targets around.
 */

export type Point = { x: number; y: number };
export type Cell = { i: number; j: number };

/** Grid key for an offset. */
export const cellKey = (o: Cell) => `${o.i},${o.j}`;

/** Shade grid spaces on a grid (the scene's, by default the canvas's). */
export function shadeCells(cells: Cell[], color = 0x3399ff, alpha = 0.18, grid: any = canvas.grid): PIXI.Graphics {
  const area = new PIXI.Graphics();
  area.beginFill(color, alpha);
  for (const cell of cells) {
    const vertices = grid.getVertices(cell) as Point[];
    area.drawPolygon(vertices.flatMap(v => [v.x, v.y]));
  }
  area.endFill();
  return area;
}

export interface PickOptions {
  /** A token document (saved or not) for the ghost's size and snapping */
  doc: any;
  /** Texture of the ghost; the token's own by default */
  texture?: string;
  /** How many spots to pick */
  count?: number;
  /** Drawn under the ghost while picking, such as the shaded area it may go in */
  overlays?: PIXI.DisplayObject[];
  /** Why the ghost can't go here (a message to show), or null if it can */
  problem?: (p: Point, placed: Point[]) => string | null;
  /** Shift-click places it anyway */
  allowOverride?: boolean;
  /** Called when the ghost moves to another spot, such as to redraw an overlay that follows it */
  onMove?: (p: Point) => void;
}

/**
 * Let the user pick where `count` copies of a token go: each left click places one. Right click or
 * Escape cancels. Resolves with the top-left positions picked, or null if cancelled first.
 */
export async function pickPositions(opts: PickOptions): Promise<Point[] | null> {
  const { doc } = opts;
  const count = opts.count ?? 1;
  const scene = canvas.scene!;
  const grid = scene.grid;
  const width = doc.width * grid.sizeX;
  const height = doc.height * grid.sizeY;
  const texture = await foundry.canvas.loadTexture(opts.texture ?? doc.texture.src);
  canvas.tokens?.activate();

  const container = new PIXI.Container();
  canvas.tokens!.preview!.addChild(container);
  for (const overlay of opts.overlays ?? []) container.addChild(overlay);

  const placed: Point[] = [];
  const problem = (p: Point) => opts.problem?.(p, placed) ?? null;
  const ghost = (): PIXI.Sprite => {
    const sprite = new PIXI.Sprite(texture as any);
    sprite.width = width;
    sprite.height = height;
    sprite.alpha = 0.6;
    container.addChild(sprite);
    return sprite;
  };
  let cursor = ghost();
  const view = canvas.app!.view as HTMLCanvasElement;

  const snap = (e: PointerEvent): Point => {
    const p = canvas.canvasCoordinatesFromClient({ x: e.clientX, y: e.clientY });
    const { x, y } = doc.getSnappedPosition({ x: p.x - width / 2, y: p.y - height / 2 });
    return { x, y };
  };
  const override = (e: PointerEvent) => !!opts.allowOverride && e.shiftKey;

  return new Promise(resolve => {
    const finish = (result: Point[] | null) => {
      view.removeEventListener("pointermove", onMove);
      view.removeEventListener("pointerdown", onDown, true);
      view.removeEventListener("contextmenu", onContext, true);
      document.removeEventListener("keydown", onKey, true);
      container.destroy({ children: true });
      resolve(result);
    };
    let last: Point | null = null;
    const onMove = (e: PointerEvent) => {
      const point = snap(e);
      if (last?.x !== point.x || last?.y !== point.y) opts.onMove?.(point);
      last = point;
      cursor.position.set(point.x, point.y);
      cursor.tint = !problem(point) || override(e) ? 0xffffff : 0xff5555;
    };
    const onDown = (e: PointerEvent) => {
      // Keep the canvas from also treating the click as a selection or drag
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.button === 2) return finish(null);
      if (e.button !== 0) return;
      const point = snap(e);
      cursor.position.set(point.x, point.y);
      const why = override(e) ? null : problem(point);
      if (why) {
        ui.notifications?.warn(why);
        return;
      }
      cursor.tint = 0xffffff;
      placed.push(point);
      if (placed.length >= count) return finish(placed);
      cursor = ghost();
      cursor.position.set(point.x, point.y);
    };
    const onContext = (e: Event) => e.preventDefault();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      finish(null);
    };
    view.addEventListener("pointermove", onMove);
    view.addEventListener("pointerdown", onDown, true);
    view.addEventListener("contextmenu", onContext, true);
    document.addEventListener("keydown", onKey, true);
  });
}
