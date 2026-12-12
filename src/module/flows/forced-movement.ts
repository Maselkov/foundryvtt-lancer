import { LANCER } from "../config";
import { cellKey, pickPositions, shadeCells, type Cell, type Point } from "../canvas/space-picker";
import { cardMessageId, cardRequestAllowed, type CardRequest } from "./card-requests";

const lp = LANCER.log_prefix;

/**
 * Involuntary movement from attacks and systems (core p.67): pushed and knocked back go in a
 * straight line directly away from the attacker, pulled straight toward it, unless the text says
 * "in any direction". Nobody may be moved through or into an obstruction.
 */
export type ForcedKind = "push" | "pull" | "knockback";

export interface ForcedMove {
  kind: ForcedKind;
  distance: number;
  anyDirection: boolean;
}

// ===== Parsing =====

const N = String.raw`(\d+)\s*(?:spaces?\b)?`;
const MOVES: [ForcedKind, RegExp][] = [
  ["knockback", new RegExp(String.raw`\bknock(?:s|ed)?\s+(?:\w+\s+)?back\s+(?:up\s+to\s+)?${N}`, "i")],
  ["knockback", new RegExp(String.raw`\bknockback\s+${N}`, "i")],
  ["push", new RegExp(String.raw`\bpush(?:es|ed)?\b(?:(?![.;]).){0,40}?\b${String.raw`(\d+)\s+spaces?\b`}`, "i")],
  ["pull", new RegExp(String.raw`\bpull(?:s|ed)?\b(?:(?![.;]).){0,40}?\b${String.raw`(\d+)\s+spaces?\b`}`, "i")],
];
// Moving yourself isn't forced movement on a target
const SELF_MOVE =
  /\b(?:yourself|itself|themselves)\b|\b(?:you|this npc|the npc|this mech|the mech)\s+(?:are|is|gets?)\s+(?:\w+\s+)?(?:pushed|pulled|knocked)/i;

/** Forced movement a sentence of effect text inflicts: "push your target 2 spaces", "knocked back 1". */
export function parseForcedMovement(sentence: string): ForcedMove[] {
  const moves: ForcedMove[] = [];
  for (const [kind, re] of MOVES) {
    const m = sentence.match(re);
    if (!m || m.index === undefined) continue;
    if (SELF_MOVE.test(m[0]) || SELF_MOVE.test(sentence.slice(Math.max(0, m.index - 20), m.index + m[0].length))) {
      continue;
    }
    // "knocked back" and "Knockback" are the same thing said twice
    if (moves.some(x => x.kind === kind)) continue;
    const distance = Number(m[1]);
    if (!(distance > 0)) continue;
    moves.push({ kind, distance, anyDirection: /\bin any direction\b/i.test(sentence) });
  }
  return moves;
}

export function forcedMoveLabel(move: ForcedMove): string {
  const label = game.i18n.format(`lancer.forcedMove.${move.kind}`, { distance: String(move.distance) });
  return move.anyDirection ? game.i18n.format("lancer.forcedMove.anyDirection", { label }) : label;
}

// ===== Where to =====

export interface Destinations {
  /** Whether the target's token may end up here (a top-left position, snapped) */
  allowed(p: Point): boolean;
  /** The shaded area to show while picking */
  overlay(): PIXI.Graphics;
  /** How many places there are to go (Infinity when gridless) */
  count: number;
}

const posKey = (p: Point) => `${Math.round(p.x)},${Math.round(p.y)}`;

function isMineToken(t: TokenDocument): boolean {
  return !!(t as any).getFlag?.(game.system.id, "mine");
}

/**
 * Where a target's token may be moved to: within `distance` spaces, in free spaces it can get to
 * in a straight line without crossing walls or other tokens. Unless it's "in any direction",
 * only along the line directly away from (or, pulled, toward) the origin token.
 */
export function forcedDestinations(
  target: TokenDocument,
  move: ForcedMove,
  origin: TokenDocument | null
): Destinations {
  const scene = target.parent as Scene;
  const grid = (scene as any).grid;
  const t = target as any;
  const start: Point = { x: t.x, y: t.y };
  const c0 = t.getCenterPoint(start) as Point;
  const centerOf = (p: Point) => t.getCenterPoint(p) as Point;
  // Walls are only known for the scene on the canvas
  const backend = (CONFIG.Canvas as any).polygonBackends?.move;
  const walled = (to: Point) =>
    canvas?.scene === scene && !!backend?.testCollision(c0, centerOf(to), { type: "move", mode: "any" });
  const rect = (scene as any).dimensions?.sceneRect as PIXI.Rectangle | undefined;
  const onMap = (p: Point) => {
    const c = centerOf(p);
    return !rect || rect.contains(c.x, c.y);
  };

  // Which way: away from the origin, or toward it when pulled
  let dir: Point | null = null;
  if (!move.anyDirection && origin) {
    const o = (origin as any).getCenterPoint({ x: origin.x, y: origin.y }) as Point;
    const away = { x: c0.x - o.x, y: c0.y - o.y };
    const len = Math.hypot(away.x, away.y);
    if (len > 1)
      dir = move.kind === "pull" ? { x: -away.x / len, y: -away.y / len } : { x: away.x / len, y: away.y / len };
  }

  if (grid.isGridless) {
    const reach = move.distance * grid.size + 1;
    const allowed = (p: Point) => {
      const c = centerOf(p);
      const v = { x: c.x - c0.x, y: c.y - c0.y };
      const len = Math.hypot(v.x, v.y);
      if (len < 1 || len > reach || walled(p)) return false;
      if (!dir) return true;
      return (v.x * dir.x + v.y * dir.y) / len >= Math.cos(Math.PI / 18);
    };
    const overlay = () => {
      const g = new PIXI.Graphics();
      g.lineStyle(2, 0xff9933, 0.7).beginFill(0xff9933, 0.12);
      if (dir) {
        g.moveTo(c0.x, c0.y).lineTo(c0.x + dir.x * reach, c0.y + dir.y * reach);
      } else {
        g.drawCircle(c0.x, c0.y, reach);
      }
      return g.endFill();
    };
    return { allowed, overlay, count: Infinity };
  }

  // Other tokens are in the way; mines aren't (moving onto one sets it off) and hidden ones aren't seen
  const blocked = new Set<string>();
  for (const other of scene.tokens as unknown as TokenDocument[]) {
    if (other.id === target.id || other.hidden || isMineToken(other)) continue;
    for (const o of (other as any).getOccupiedGridSpaceOffsets() as Cell[]) blocked.add(cellKey(o));
  }
  const footprint = (p: Point) => t.getOccupiedGridSpaceOffsets(p) as Cell[];
  const free = (p: Point) => footprint(p).every(o => !blocked.has(cellKey(o)));

  // Move the token's anchor space to `cell`
  const anchor = grid.getOffset(c0) as Cell;
  const anchorCenter = grid.getCenterPoint(anchor) as Point;
  const positionAt = (cell: Cell): Point => {
    const c = grid.getCenterPoint(cell) as Point;
    const p = t.getSnappedPosition({ x: start.x + c.x - anchorCenter.x, y: start.y + c.y - anchorCenter.y });
    return { x: p.x, y: p.y };
  };
  const spaces = (cell: Cell) => grid.measurePath([anchor, cell], {}).spaces as number;

  const positions = new Map<string, Point>();
  if (dir) {
    // March along the line; the first obstruction stops it
    const step = grid.size / 8;
    const limit = (move.distance + 2) * grid.size * 2;
    let last = cellKey(anchor);
    for (let s = step; s < limit; s += step) {
      const cell = grid.getOffset({ x: anchorCenter.x + dir.x * s, y: anchorCenter.y + dir.y * s }) as Cell;
      if (cellKey(cell) === last) continue;
      last = cellKey(cell);
      const d = spaces(cell);
      if (d > move.distance) break;
      if (d < 1) continue;
      const p = positionAt(cell);
      if (!onMap(p) || !free(p) || walled(p)) break;
      positions.set(posKey(p), p);
    }
  } else {
    for (let i = anchor.i - move.distance - 1; i <= anchor.i + move.distance + 1; i++) {
      for (let j = anchor.j - move.distance - 1; j <= anchor.j + move.distance + 1; j++) {
        const d = spaces({ i, j });
        if (d < 1 || d > move.distance) continue;
        const p = positionAt({ i, j });
        if (onMap(p) && free(p) && !walled(p)) positions.set(posKey(p), p);
      }
    }
  }
  const overlay = () => {
    const cells = new Map<string, Cell>();
    for (const p of positions.values()) for (const o of footprint(p)) cells.set(cellKey(o), o);
    const g = shadeCells([...cells.values()], 0xff9933, 0.25, grid);
    g.name = "forced-move-range";
    return g;
  };
  return { allowed: p => positions.has(posKey(p)), overlay, count: positions.size };
}

// ===== Buttons and requests =====

function attr(value: unknown): string {
  return foundry.utils.escapeHTML(JSON.stringify(value));
}

/** A card button that moves `target` as the effect says, away from or toward `origin`. */
export function forcedMoveButton(target: Token, origin: Token | null | undefined, move: ForcedMove): string {
  return `<a class="flow-button lancer-button" data-flow-type="forcedMove" data-target-uuid="${target.document.uuid}"
    data-origin-uuid="${origin?.document.uuid ?? ""}" data-move="${attr(move)}">
    <i class="fas fa-people-pulling i--3"></i> ${forcedMoveLabel(move)}</a>`;
}

function parseMove(raw: unknown): ForcedMove | null {
  try {
    const m = typeof raw === "string" ? JSON.parse(raw) : raw;
    const kind = ["push", "pull", "knockback"].includes(m?.kind) ? (m.kind as ForcedKind) : null;
    const distance = Math.floor(Number(m?.distance));
    if (!kind || !(distance > 0) || distance > 50) return null;
    return { kind, distance, anyDirection: !!m.anyDirection };
  } catch {
    return null;
  }
}

/** Move a token to where it's forced, without it counting as its own movement. */
async function forceMove(target: TokenDocument, to: Point): Promise<void> {
  await (target as any).move({ x: to.x, y: to.y, action: "forced" });
}

interface ForcedMoveRequest extends CardRequest {
  originUuid: string;
  move: ForcedMove;
  to: Point;
}

/**
 * A card's push/pull/knockback button: pick where on the shaded area the target goes, then move it
 * there. Whoever doesn't own the target (a player shoving an NPC) asks the active GM.
 */
export async function requestForcedMove(element: HTMLElement): Promise<void> {
  const tokenUuid = element.dataset.targetUuid ?? "";
  const originUuid = element.dataset.originUuid ?? "";
  const move = parseMove(element.dataset.move);
  const target = fromUuidSync(tokenUuid) as TokenDocument | null;
  const origin = originUuid ? (fromUuidSync(originUuid) as TokenDocument | null) : null;
  if (!move || !target) return;
  if (!canvas?.ready || canvas.scene !== target.parent) {
    ui.notifications?.warn(game.i18n.format("lancer.forcedMove.otherScene", { name: target.name ?? "" }));
    return;
  }
  const canDoIt = target.isOwner;
  if (!canDoIt && !game.users?.activeGM) {
    ui.notifications?.error(game.i18n.localize("lancer.forcedMove.noGM"));
    return;
  }
  const dest = forcedDestinations(target, move, origin);
  if (!dest.count) {
    ui.notifications?.warn(game.i18n.format("lancer.forcedMove.nowhere", { name: target.name ?? "" }));
    return;
  }
  ui.notifications?.info(
    game.i18n.format("lancer.forcedMove.hint", { name: target.name ?? "", label: forcedMoveLabel(move) })
  );
  const picked = await pickPositions({
    doc: target,
    overlays: [dest.overlay()],
    problem: p => (dest.allowed(p) ? null : game.i18n.localize("lancer.forcedMove.notThere")),
    // The GM can put it anywhere; a player only where the rules allow
    allowOverride: game.user!.isGM,
  });
  const to = picked?.[0];
  if (!to) return;
  if (canDoIt) {
    await forceMove(target, to);
    return;
  }
  const request: ForcedMoveRequest = {
    tokenUuid,
    originUuid,
    move,
    to,
    messageId: cardMessageId(element),
    userId: game.user!.id!,
  };
  game.socket?.emit(`system.${game.system.id}`, { action: "forcedMove", data: request });
}

/** Socket handler: the active GM moves a target for the user whose card offers it, if the spot is allowed. */
export async function handleForcedMove(request: ForcedMoveRequest): Promise<void> {
  if (!game.users?.activeGM?.isSelf) return;
  if (!cardRequestAllowed(request, "forcedMove")) return;
  // The direction is from the card's own attacker
  const card = game.messages?.get(request.messageId ?? "");
  if (request.originUuid && !(card?.content ?? "").includes(request.originUuid)) return;
  const move = parseMove(request.move);
  const target = (await fromUuid(request.tokenUuid)) as TokenDocument | null;
  const origin = request.originUuid ? ((await fromUuid(request.originUuid)) as TokenDocument | null) : null;
  const to = { x: Number(request.to?.x), y: Number(request.to?.y) };
  if (!move || !target || !Number.isFinite(to.x) || !Number.isFinite(to.y)) return;
  if (!forcedDestinations(target, move, origin).allowed(to)) {
    console.warn(`${lp} ${target.name} can't be moved to ${to.x},${to.y} by that card`);
    return;
  }
  await forceMove(target, to);
}
