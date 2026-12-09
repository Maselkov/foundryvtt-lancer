import { AppliedDamage } from "../actor/damage-calc";
import type { LancerActor } from "../actor/lancer-actor";
import { LANCER } from "../config";
import { AttackType, DamageType, WeaponType } from "../enums";
import type { LancerItem } from "../item/lancer-item";
import { Damage } from "../models/bits/damage";
import { buttonsFor, registerCustomCondition } from "./effect-actions";
import { CORE_POWER_FLAG } from "./frame";
import type { Flow, FlowState, Step } from "./flow";
import type { LancerFlowState } from "./interfaces";
import { isCharacter, tokenDistance } from "./mines";
import { nextTurnEndTiming } from "./table-conditions";

/**
 * The SSC Emperor (Long Rim) and its licence:
 * - STORM SHIELD: Overshield 6 + GRIT at the start of a scene, refreshed when it takes structure damage
 * - IMPERIAL VESTMENT: Overshield it grants others, it gains too; its own Overshield adds up, to Storm
 *   Shield's amount
 * - SOVEREIGN PRESENCE: 1/round, condemn a character it attacks (ENGINEERING save or +1 damage taken)
 * - DOMINION'S BREADTH, THE WALK OF KINGS, ĀYAH OF THE SYZYGY, the MARATHON ARC BOW and XERXES APEX
 *
 * Anything that touches a character the user doesn't own (an NPC's Overshield, a discharge's damage)
 * goes to the active GM, as other automation does.
 */

const lp = LANCER.log_prefix;

type Offset = { i: number; j: number };
type Point = { x: number; y: number };

// ===== Recognising the kit =====

const LIDS = {
  frame: "mf_emperor",
  dominion: "ms_dominions_breadth",
  walk: "ms_the_walk_of_kings",
  ayah: "ms_ayah_of_the_syzygy",
  bow: "mw_emperor_integrated",
} as const;
type KitItem = Exclude<keyof typeof LIDS, "frame">;

/** Name slugs, for homebrew copies with other LIDs ("Āyah" loses its macron) */
const NAMES: Record<KitItem, string> = {
  dominion: "dominions_breadth",
  walk: "walk_of_kings",
  ayah: "ayah_of_the_syzygy",
  bow: "marathon_arc_bow",
};

function nameSlug(name: string | null | undefined): string {
  return (name ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[’'`]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .replace(/^the_/, "");
}

export function kitItem(item: LancerItem | null | undefined): KitItem | null {
  if (!item) return null;
  const lid = (item.system as { lid?: string }).lid ?? "";
  const slug = nameSlug(item.name);
  for (const key of Object.keys(NAMES) as KitItem[]) {
    if (lid === LIDS[key] || slug === NAMES[key]) return key;
  }
  return null;
}

export function isEmperor(actor: LancerActor | null | undefined): boolean {
  return !!actor?.is_mech?.() && actor.items.some(i => (i.system as { lid?: string }).lid === LIDS.frame);
}

/** STORM SHIELD's Overshield, and the most IMPERIAL VESTMENT lets it have. */
function stormShield(actor: LancerActor): number {
  return 6 + (Number((actor.system as { grit?: number }).grit) || 0);
}

function gritOf(actor: LancerActor): number {
  return Number((actor.system as { grit?: number }).grit) || 0;
}

function sameActor(a: LancerActor, b: LancerActor): boolean {
  if (a === b || a.uuid === b.uuid) return true;
  const base = (x: LancerActor) => (x.isToken ? (x.token as any)?.baseActor?.uuid : x.uuid);
  return base(a) === base(b);
}

function overshieldOf(actor: LancerActor): number {
  return Number(actor.system.overshield?.value) || 0;
}

// ===== Sides =====

/** The actor's disposition: its token's on the current scene, or its prototype token's. */
function dispositionOf(actor: LancerActor): number {
  const token =
    (actor.token as TokenDocument | null) ?? (actor.getActiveTokens(false)[0] as Token | undefined)?.document;
  return (token?.disposition ?? (actor.prototypeToken as any)?.disposition ?? 0) as number;
}

function hostile(a: number, b: number): boolean {
  const H = CONST.TOKEN_DISPOSITIONS.HOSTILE;
  const F = CONST.TOKEN_DISPOSITIONS.FRIENDLY;
  return (a === H && b === F) || (a === F && b === H);
}

function friendly(a: number, b: number): boolean {
  return a === b && a !== (CONST.TOKEN_DISPOSITIONS as any).SECRET;
}

/** The actor's token on the current scene: the controlled one if it has several. */
function sceneToken(actor: LancerActor): TokenDocument | null {
  if (actor.token) return actor.token as TokenDocument;
  const tokens = actor.getActiveTokens(false) as Token[];
  return (tokens.find(t => t.controlled) ?? tokens[0])?.document ?? null;
}

/** "Each turn": the combat turn now, or null out of combat (where nothing limits it). */
function turnKey(): string | null {
  const combat = game.combat;
  if (!combat?.started) return null;
  return `${combat.id}:${combat.round}:${combat.turn}`;
}

// ===== Marks =====

/** Flag on the effects this module leaves: what it is, and the uuid of the Emperor behind it. */
export const EMPEROR_FLAG = "emperor";
type MarkKind = "dominion" | "walk" | "condemned" | "supercharge";
interface EmperorMark {
  kind: MarkKind;
  source: string;
  /** THE WALK OF KINGS: the turn its blast last went off */
  turn?: string | null;
}

const MARK_ICONS: Record<MarkKind, string> = {
  dominion: "systems/lancer/assets/icons/alt-status/hayleypc/dominions-breadth.webp",
  walk: "systems/lancer/assets/icons/alt-status/hayleypc/walk-of-kings.webp",
  condemned: "systems/lancer/assets/icons/white/marker.svg",
  supercharge: "systems/lancer/assets/icons/alt-status/hayleyutil/overshield.webp",
};

function markOf(effect: ActiveEffect): EmperorMark | null {
  return (effect.getFlag(game.system.id as any, EMPEROR_FLAG as any) as EmperorMark | undefined) ?? null;
}

function marksOn(actor: LancerActor, kind: MarkKind, source?: string): ActiveEffect[] {
  return (actor.effects.contents as ActiveEffect[]).filter(e => {
    const mark = markOf(e);
    if (mark?.kind !== kind || (e as any).duration?.expired) return false;
    return !source || mark.source === source;
  });
}

async function setMark(actor: LancerActor, kind: MarkKind, source: LancerActor, timing?: object | null) {
  const old = (actor.effects.contents as ActiveEffect[])
    .filter(e => markOf(e)?.kind === kind && markOf(e)?.source === source.uuid)
    .map(e => e.id!);
  if (old.length) await actor.deleteEmbeddedDocuments("ActiveEffect", old);
  await actor.createEmbeddedDocuments("ActiveEffect", [
    {
      name: game.i18n.format(`lancer.emperor.${kind}.effect`, { name: source.token?.name ?? source.name ?? "" }),
      img: MARK_ICONS[kind],
      showIcon: (CONST as any).ACTIVE_EFFECT_SHOW_ICON?.ALWAYS ?? 2,
      flags: { [game.system.id]: { [EMPEROR_FLAG]: { kind, source: source.uuid! } satisfies EmperorMark } },
      ...(timing ?? {}),
    } as any,
  ]);
}

async function dropMarks(actor: LancerActor, kind: MarkKind) {
  const ids = (actor.effects.contents as ActiveEffect[]).filter(e => markOf(e)?.kind === kind).map(e => e.id!);
  if (ids.length) await actor.deleteEmbeddedDocuments("ActiveEffect", ids);
}

// ===== Overshield =====

type GrantMode = "grant" | "add" | "supercharge";

/**
 * Give `target` Overshield from `source`.
 * - "grant": Overshield doesn't stack, so they keep the higher of what they have and `amount`
 * - "add": it goes up by `amount` (XERXES APEX: "increases the target's OVERSHIELD by +2")
 * - "supercharge" (MARATHON ARC BOW): "have any Overshield supercharged, increasing it by +4, but
 *   clearing all Overshield at the end of their next turn. If they have no Overshield, they instead
 *   gain Overshield 2."
 *
 * IMPERIAL VESTMENT: an Emperor's own Overshield always adds up, to Storm Shield's amount, and
 * whatever it grants another character it gains too. Returns what was granted.
 */
async function grantOvershield(source: LancerActor, target: LancerActor, amount: number, mode: GrantMode) {
  const current = overshieldOf(target);
  let granted = amount;
  let next: number;
  if (mode === "supercharge" && current <= 0) granted = 2;
  if (isEmperor(target)) {
    next = Math.min(stormShield(target), current + granted);
  } else if (mode === "supercharge" && current > 0) {
    next = current + granted;
    await setMark(target, "supercharge", source, nextTurnEndTiming(target));
  } else if (mode === "add") {
    next = current + granted;
  } else {
    next = Math.max(current, granted);
  }
  if (next !== current) await target.update({ "system.overshield.value": next });
  if (isEmperor(source) && !sameActor(source, target)) {
    const own = overshieldOf(source);
    const vested = Math.min(stormShield(source), own + granted);
    if (vested !== own) await source.update({ "system.overshield.value": vested });
  }
  return granted;
}

// ===== Discharges =====

function energy(amount: number): AppliedDamage {
  return new AppliedDamage([new Damage({ type: DamageType.Energy, val: String(amount) })]);
}

function card(title: string, body: string): string {
  return `<div class="card clipped-bot" style="margin: 0px;">
    <div class="lancer-header lancer-system medium"><i class="cci cci-system i--4 i--light"></i><span>${title}</span></div>
    <div class="card clipped">${body}</div>
  </div>`;
}

/**
 * Deal `amount` AP energy damage to the characters hostile to `side`, and post who took it. A
 * DOMINION'S BREADTH pulse also asks each of them for an ENGINEERING save, or be Impaired until the
 * end of their next turn.
 */
async function discharge(args: {
  speaker: LancerActor;
  side: number;
  tokens: TokenDocument[];
  amount: number;
  title: string;
  save?: LancerActor;
}) {
  const hit = args.tokens.filter(t => isCharacter(t) && hostile(args.side, t.disposition as number));
  const rows: string[] = [];
  for (const token of hit) {
    const actor = token.actor as LancerActor | null;
    if (!actor) continue;
    await actor.damageCalc(energy(args.amount), { ap: true, source: args.speaker.uuid });
    const save = args.save
      ? buttonsFor(args.save, { actor, document: token, name: token.name } as unknown as Token, [
          { save: "eng", statuses: ["impaired"], untilNextTurnEnd: true },
        ])
      : "";
    rows.push(`<li class="lancer-effect-target" data-uuid="${token.uuid}"><b>${token.name}</b> ${save}</li>`);
  }
  const body = rows.length
    ? `<p>${game.i18n.format("lancer.emperor.dischargeHit", { amount: String(args.amount) })}</p>
      <ul class="lancer-effect-targets">${rows.join("")}</ul>`
    : `<p>${game.i18n.localize("lancer.emperor.dischargeNone")}</p>`;
  await ChatMessage.create({
    speaker: ChatMessage.getSpeaker({ actor: args.speaker as any }),
    content: card(args.title, body),
  } as any);
}

/** Characters within `radius` of `center`, itself included: a Burst. */
function burst(center: TokenDocument, radius: number): TokenDocument[] {
  const scene = center.parent as Scene;
  return (scene.tokens.contents as TokenDocument[]).filter(t => tokenDistance(center, t) <= radius);
}

/**
 * DOMINION'S BREADTH: "When this Overshield is lost for any reason, that character releases a Burst
 * 2 electric pulse. All hostile characters in the affected area (including the original character,
 * if hostile), take 2 AP energy damage and must succeed on an Engineering save or become Impaired
 * until the end of their next turn."
 */
async function dominionPulse(actor: LancerActor, mark: EmperorMark) {
  const center = sceneToken(actor);
  const emperor = fromUuidSync(mark.source) as LancerActor | null;
  if (!center || !emperor) return;
  await discharge({
    speaker: emperor,
    side: dispositionOf(emperor),
    tokens: burst(center, 2),
    amount: 2,
    title: game.i18n.format("lancer.emperor.dominion.pulse", { name: center.name ?? "" }),
    save: emperor,
  });
}

/**
 * THE WALK OF KINGS: "the first time each turn that they either hit with a melee attack or take
 * damage from a hostile character, they release a Burst 1 energy blast centered on them. All hostile
 * characters in the affected area take 1 AP energy damage."
 */
async function walkBlast(walker: LancerActor) {
  const center = sceneToken(walker);
  if (!center) return;
  await discharge({
    speaker: walker,
    side: center.disposition as number,
    tokens: burst(center, 1),
    amount: 1,
    title: game.i18n.format("lancer.emperor.walk.blast", { name: center.name ?? "" }),
  });
}

/** Whether THE WALK OF KINGS' blast can go off this turn; if so, it's spent. */
async function spendWalkBlast(walker: LancerActor): Promise<boolean> {
  if (overshieldOf(walker) <= 0) return false;
  const effect = marksOn(walker, "walk")[0];
  if (!effect) return false;
  const key = turnKey();
  if (key && markOf(effect)?.turn === key) return false;
  await effect.setFlag(game.system.id as any, `${EMPEROR_FLAG}.turn` as any, key as any);
  return true;
}

// ===== ĀYAH OF THE SYZYGY =====

export const AYAH_FLAG = "ayah";
interface AyahFlag {
  actorUuid: string;
  cells: Offset[];
  /** Per character, the turn it last set the field off */
  hits?: Record<string, string>;
}

function ayahOf(region: RegionDocument): AyahFlag | null {
  return (region.getFlag(game.system.id as any, AYAH_FLAG as any) as AyahFlag | undefined) ?? null;
}

function ayahRegions(scene?: Scene | null, emperor?: LancerActor): RegionDocument[] {
  const scenes = scene ? [scene] : (game.scenes?.contents ?? []);
  return scenes.flatMap(s =>
    ((s as any).regions.contents as RegionDocument[]).filter(r => {
      const flag = ayahOf(r);
      if (!flag) return false;
      if (!emperor) return true;
      const owner = fromUuidSync(flag.actorUuid) as LancerActor | null;
      return flag.actorUuid === emperor.uuid || (!!owner && sameActor(owner, emperor));
    })
  );
}

/** Whether a token is at least partly in an Āyah field. */
function inField(token: TokenDocument, flag: AyahFlag): boolean {
  const cells = new Set(flag.cells.map(c => `${c.i},${c.j}`));
  const occupied = ((token as any).getOccupiedGridSpaceOffsets() as Offset[]) ?? [];
  return occupied.some(o => cells.has(`${o.i},${o.j}`));
}

/** The spaces of a Blast 2 on `center`. */
function blastCells(center: Offset, radius: number): Offset[] {
  const grid = canvas.grid!;
  const cells: Offset[] = [];
  for (let i = center.i - radius - 1; i <= center.i + radius + 1; i++) {
    for (let j = center.j - radius - 1; j <= center.j + radius + 1; j++) {
      if ((grid.measurePath([center, { i, j }], {}) as any).spaces <= radius) cells.push({ i, j });
    }
  }
  return cells;
}

/**
 * Let the user pick a space: the area follows the cursor, a click places it. Right click or Escape
 * cancels. `problem` says what's wrong with a space (shift-click places it anyway).
 */
async function pickArea(
  hint: string,
  cellsAt: (o: Offset) => Offset[],
  problem: (o: Offset) => string | null
): Promise<Offset | null> {
  const grid = canvas.grid!;
  if (grid.isGridless) {
    ui.notifications?.warn(game.i18n.localize("lancer.npcFeatures.firebreak.gridless"));
    return null;
  }
  canvas.tokens?.activate();
  const gfx = new PIXI.Graphics();
  canvas.tokens!.preview!.addChild(gfx);
  const view = canvas.app!.view as HTMLCanvasElement;
  let at: Offset | null = null;
  const draw = () => {
    gfx.clear();
    if (!at) return;
    const color = problem(at) ? 0xff3333 : 0xd4af37;
    gfx.lineStyle(2, color, 0.9).beginFill(color, 0.25);
    for (const cell of cellsAt(at)) {
      const vertices = grid.getVertices(cell) as Point[];
      gfx.drawPolygon(vertices.flatMap(v => [v.x, v.y]));
    }
    gfx.endFill();
  };
  const update = (e: PointerEvent) => {
    at = grid.getOffset(canvas.canvasCoordinatesFromClient({ x: e.clientX, y: e.clientY }));
    draw();
  };
  ui.notifications?.info(hint);
  return new Promise(resolve => {
    const finish = (result: Offset | null) => {
      view.removeEventListener("pointermove", onMove);
      view.removeEventListener("pointerdown", onDown, true);
      view.removeEventListener("contextmenu", onContext, true);
      document.removeEventListener("keydown", onKey, true);
      gfx.destroy();
      resolve(result);
    };
    const onMove = (e: PointerEvent) => update(e);
    const onDown = (e: PointerEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.button === 2) return finish(null);
      if (e.button !== 0) return;
      update(e);
      const why = e.shiftKey || !at ? null : problem(at);
      if (why) {
        ui.notifications?.warn(why);
        return;
      }
      finish(at);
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

/** Let the user click a token; `problem` says what's wrong with one (shift-click picks it anyway). */
async function pickToken(hint: string, problem: (t: TokenDocument) => string | null): Promise<TokenDocument | null> {
  canvas.tokens?.activate();
  const view = canvas.app!.view as HTMLCanvasElement;
  ui.notifications?.info(hint);
  return new Promise(resolve => {
    const finish = (result: TokenDocument | null) => {
      view.removeEventListener("pointerdown", onDown, true);
      view.removeEventListener("contextmenu", onContext, true);
      document.removeEventListener("keydown", onKey, true);
      resolve(result);
    };
    const onDown = (e: PointerEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.button === 2) return finish(null);
      if (e.button !== 0) return;
      const p = canvas.canvasCoordinatesFromClient({ x: e.clientX, y: e.clientY });
      const token = (canvas.tokens!.placeables as Token[])
        .filter(t => t.visible && t.bounds.contains(p.x, p.y))
        .sort((a, b) => (b.document.sort ?? 0) - (a.document.sort ?? 0))[0];
      if (!token) return;
      const why = e.shiftKey ? null : problem(token.document);
      if (why) {
        ui.notifications?.warn(why);
        return;
      }
      finish(token.document);
    };
    const onContext = (e: Event) => e.preventDefault();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      finish(null);
    };
    view.addEventListener("pointerdown", onDown, true);
    view.addEventListener("contextmenu", onContext, true);
    document.addEventListener("keydown", onKey, true);
  });
}

async function placeAyah(emperor: LancerActor, scene: Scene, cells: Offset[]) {
  for (const region of ayahRegions(null, emperor)) await region.delete();
  const always = (CONST as any).REGION_VISIBILITY?.ALWAYS;
  await scene.createEmbeddedDocuments("Region", [
    {
      name: game.i18n.format("lancer.emperor.ayah.region", { name: emperor.token?.name ?? emperor.name ?? "" }),
      color: "#d4af37",
      shapes: [{ type: "grid", offsets: cells }],
      ...(always !== undefined ? { visibility: always } : {}),
      flags: { [game.system.id]: { [AYAH_FLAG]: { actorUuid: emperor.uuid!, cells, hits: {} } satisfies AyahFlag } },
    },
  ] as any);
}

/**
 * ĀYAH OF THE SYZYGY: "The first time each turn any hostile character in this area is hit by a
 * ranged or melee attack, they release a discharge of energy and all hostile characters at least
 * partly in the area – including the original character – take 2 AP energy damage."
 */
async function ayahDischarge(region: RegionDocument, target: TokenDocument) {
  const flag = ayahOf(region);
  const emperor = flag ? (fromUuidSync(flag.actorUuid) as LancerActor | null) : null;
  if (!flag || !emperor || !inField(target, flag)) return;
  const side = dispositionOf(emperor);
  if (!hostile(side, target.disposition as number)) return;
  const key = turnKey();
  if (key && flag.hits?.[target.id!] === key) return;
  if (key) await region.setFlag(game.system.id as any, `${AYAH_FLAG}.hits.${target.id}` as any, key as any);
  const scene = region.parent as Scene;
  await discharge({
    speaker: emperor,
    side,
    tokens: (scene.tokens.contents as TokenDocument[]).filter(t => inField(t, flag)),
    amount: 2,
    title: game.i18n.format("lancer.emperor.ayah.discharge", { name: target.name ?? "" }),
  });
}

// ===== Doing it as the GM =====

type Op =
  | { op: "overshield"; source: string; target: string; amount: number; mode: GrantMode; mark?: MarkKind }
  | { op: "walk"; source: string }
  | { op: "ayahPlace"; source: string; scene: string; cells: Offset[] }
  | { op: "ayah"; region: string; target: string }
  | {
      op: "bolt";
      source: string;
      origin: string;
      target: string;
      mode: "damage" | "overshield";
      message?: string;
      bolt?: number;
    };

interface EmperorRequest {
  userId: string;
  op: Op;
}

function actorAt(uuid: string): LancerActor | null {
  const doc = fromUuidSync(uuid) as any;
  if (!doc) return null;
  return (doc.documentName === "Token" ? doc.actor : doc) as LancerActor | null;
}

async function runOp(op: Op): Promise<void> {
  switch (op.op) {
    case "overshield": {
      const source = actorAt(op.source);
      const target = actorAt(op.target);
      if (!source || !target) return;
      await grantOvershield(source, target, op.amount, op.mode);
      if (op.mark) await setMark(target, op.mark, source);
      return;
    }
    case "walk": {
      const walker = actorAt(op.source);
      if (walker) await walkBlast(walker);
      return;
    }
    case "ayahPlace": {
      const source = actorAt(op.source);
      const scene = game.scenes?.get(op.scene);
      if (source && scene) await placeAyah(source, scene, op.cells);
      return;
    }
    case "ayah": {
      const region = fromUuidSync(op.region) as RegionDocument | null;
      const target = fromUuidSync(op.target) as TokenDocument | null;
      if (region && target) await ayahDischarge(region, target);
      return;
    }
    case "bolt":
      return xerxesBolt(op);
  }
}

/** Run it here if we may, otherwise ask the active GM. */
async function asGM(op: Op): Promise<void> {
  if (game.user?.isGM) return runOp(op);
  if (!game.users?.activeGM) {
    ui.notifications?.error(game.i18n.localize("lancer.deploy.noGM"));
    return;
  }
  const request: EmperorRequest = { userId: game.user!.id!, op };
  game.socket?.emit(`system.${game.system.id}`, { action: "emperor", data: request });
}

/** Socket handler: the active GM does what a player's Emperor (or ally) asked. */
export async function handleEmperorRequest(request: EmperorRequest): Promise<void> {
  if (!game.users?.activeGM?.isSelf) return;
  const user = game.users.get(request.userId);
  if (!user) return;
  const op = request.op;
  // An Āyah discharge can be set off by anyone's attack; everything else is the user's own character's doing
  if (op.op !== "ayah") {
    const source = actorAt(op.source);
    if (!source?.testUserPermission(user as any, "OWNER")) {
      console.warn(`${lp} ${user.name} doesn't own the Emperor (or ally) behind that request`);
      return;
    }
  }
  try {
    await runOp(op);
  } catch (e) {
    console.error(`${lp} Emperor request failed`, e);
  }
}

// ===== Systems =====

function singleTarget(): Token | null {
  const targets = Array.from(game.user?.targets ?? []) as Token[];
  if (targets.length !== 1) {
    ui.notifications?.warn(game.i18n.localize("lancer.emperor.needTarget"));
    return null;
  }
  return targets[0];
}

function sensorsOf(actor: LancerActor): number {
  return Number((actor.system as { sensor_range?: number }).sensor_range) || 0;
}

function warnBeyondSensors(emperor: LancerActor, target: TokenDocument) {
  const own = sceneToken(emperor);
  const sensors = sensorsOf(emperor);
  if (!own || !sensors || own.parent !== target.parent) return;
  const d = tokenDistance(own, target);
  if (d > sensors) {
    ui.notifications?.warn(
      game.i18n.format("lancer.emperor.beyondSensors", {
        name: target.name ?? "",
        distance: String(d),
        sensors: String(sensors),
      })
    );
  }
}

/** DOMINION'S BREADTH: "A mech character within Sensors and line of sight gains Overshield 1." */
async function useDominion(emperor: LancerActor): Promise<boolean> {
  const target = singleTarget();
  const actor = target?.actor as LancerActor | null;
  if (!target || !actor) return false;
  if (!(actor.is_mech() || actor.is_npc())) {
    ui.notifications?.warn(game.i18n.localize("lancer.emperor.dominion.notMech"));
    return false;
  }
  warnBeyondSensors(emperor, target.document);
  await asGM({
    op: "overshield",
    source: emperor.uuid!,
    target: target.document.uuid!,
    amount: 1,
    mode: "grant",
    mark: "dominion",
  });
  return true;
}

/** THE WALK OF KINGS: "An allied character within Sensors and line of sight gains Overshield equal to 4 + GRIT." */
async function useWalk(emperor: LancerActor): Promise<boolean> {
  const target = singleTarget();
  const actor = target?.actor as LancerActor | null;
  if (!target || !actor || !isCharacter(target.document)) {
    if (target) ui.notifications?.warn(game.i18n.localize("lancer.emperor.walk.notAlly"));
    return false;
  }
  const own = sceneToken(emperor);
  if (own && !friendly(own.disposition as number, target.document.disposition as number)) {
    ui.notifications?.warn(game.i18n.localize("lancer.emperor.walk.notAlly"));
    return false;
  }
  warnBeyondSensors(emperor, target.document);
  await asGM({
    op: "overshield",
    source: emperor.uuid!,
    target: target.document.uuid,
    amount: 4 + gritOf(emperor),
    mode: "grant",
    mark: "walk",
  });
  return true;
}

/** ĀYAH OF THE SYZYGY: "You create a Blast 2 energy field in a space within Sensors and line of sight." */
async function useAyah(emperor: LancerActor): Promise<boolean> {
  const own = sceneToken(emperor);
  if (!own || !canvas.scene || own.parent !== canvas.scene) {
    ui.notifications?.warn(game.i18n.localize("lancer.npcFeatures.otherScene"));
    return false;
  }
  const grid = canvas.grid!;
  const sensors = sensorsOf(emperor);
  const ownCells = ((own as any).getOccupiedGridSpaceOffsets() as Offset[]) ?? [];
  const center = await pickArea(
    game.i18n.localize("lancer.emperor.ayah.placeHint"),
    o => blastCells(o, 2),
    o => {
      const d = Math.min(...ownCells.map(c => (grid.measurePath([c, o], {}) as any).spaces as number));
      return sensors && d > sensors
        ? game.i18n.format("lancer.emperor.ayah.tooFar", { distance: String(d), sensors: String(sensors) })
        : null;
    }
  );
  if (!center) return false;
  await asGM({ op: "ayahPlace", source: emperor.uuid!, scene: canvas.scene.id!, cells: blastCells(center, 2) });
  return true;
}

/**
 * Activation and system flow step, before the card: do what the system does. Returning false (no
 * target, a cancelled placement) stops the card, so nothing is spent.
 */
async function emperorSystemUse(state: FlowState<LancerFlowState.ActionUseData | LancerFlowState.SystemUseData>) {
  const item = state.item as LancerItem | null;
  const actor = state.actor;
  if (!item || !actor?.is_mech()) return true;
  switch (kitItem(item)) {
    case "dominion":
      return useDominion(actor);
    case "walk":
      return useWalk(actor);
    case "ayah":
      return useAyah(actor);
    default:
      return true;
  }
}

// ===== Attacks =====

function xerxesActive(actor: LancerActor): boolean {
  return (actor.effects.contents as ActiveEffect[]).some(
    e => !e.disabled && e.getFlag(game.system.id as any, CORE_POWER_FLAG as any) === "xerxes"
  );
}

const CONDEMN_FLAG = "condemnedOn";

function li(token: TokenDocument | Token, text: string): string {
  const doc = (token as Token).document ?? (token as TokenDocument);
  return `<li class="lancer-effect-target" data-uuid="${doc.uuid}"><b>${doc.name}</b> ${text}</li>`;
}

/**
 * Attack flow step, once attacks are rolled:
 * - MARATHON ARC BOW: allies in the area aren't attacked; their Overshield is supercharged instead
 * - XERXES APEX: a bolt from each mech the Arc Bow targets, for the Emperor to aim
 * - SOVEREIGN PRESENCE: a button to condemn each target, once a round
 * - THE WALK OF KINGS: a melee hit sets off the blast
 * - ĀYAH OF THE SYZYGY: hitting a hostile character in the field sets it off
 */
async function applyEmperorAttackRules(
  state: FlowState<LancerFlowState.AttackRollData | LancerFlowState.WeaponRollData>
): Promise<boolean> {
  if (!state.data) return true;
  const data = state.data;
  const actor = state.actor;
  const item = state.item as LancerItem | null;
  const notes: string[] = [];
  const attacker = sceneToken(actor);
  const emperor = isEmperor(actor);

  if (kitItem(item) === "bow" && attacker) {
    const side = attacker.disposition as number;
    for (let i = data.hit_results.length - 1; i >= 0; i--) {
      const target = data.hit_results[i].target as unknown as Token;
      if (target.document === attacker || !friendly(side, target.document.disposition as number)) continue;
      if (!target.actor) continue;
      data.hit_results.splice(i, 1);
      data.attack_results.splice(i, 1);
      await asGM({
        op: "overshield",
        source: actor.uuid!,
        target: target.document.uuid!,
        amount: 4,
        mode: "supercharge",
      });
      notes.push(li(target, game.i18n.localize("lancer.emperor.bow.supercharged")));
    }
    if (xerxesActive(actor)) {
      data.hit_results.forEach((hr, i) => {
        const target = hr.target as unknown as Token;
        const t = target.actor as LancerActor | null;
        if (!t || !(t.is_mech() || t.is_npc())) return;
        notes.push(
          li(
            target,
            `<span class="lancer-xerxes-bolt" data-bolt="${i}">${game.i18n.localize("lancer.emperor.xerxes.bolt")}
            <a class="flow-button lancer-button" data-flow-type="xerxesBolt" data-origin-uuid="${target.document.uuid}"
              data-mode="damage" data-bolt="${i}"><i class="cci cci-energy i--3"></i> ${game.i18n.localize(
                "lancer.emperor.xerxes.damage"
              )}</a>
            <a class="flow-button lancer-button" data-flow-type="xerxesBolt" data-origin-uuid="${target.document.uuid}"
              data-mode="overshield" data-bolt="${i}"><i class="cci cci-shield i--3"></i> ${game.i18n.localize(
                "lancer.emperor.xerxes.overshield"
              )}</a></span>`
          )
        );
      });
    }
  }

  if (emperor && data.hit_results.length) {
    for (const hr of data.hit_results) {
      const target = hr.target as unknown as Token;
      if (!target.actor) continue;
      notes.push(
        li(
          target,
          `<a class="flow-button lancer-button" data-flow-type="emperorCondemn" data-actor-id="${actor.uuid}"
            data-target-uuid="${target.document.uuid}"><i class="cci cci-marker i--3"></i> ${game.i18n.localize(
              "lancer.emperor.condemned.button"
            )}</a>`
        )
      );
    }
  }

  const struck = data.hit_results.filter(hr => hr.hit || hr.crit);
  const physical = data.attack_type === AttackType.Melee || data.attack_type === AttackType.Ranged;

  if (data.attack_type === AttackType.Melee && struck.length && (await spendWalkBlast(actor))) {
    await asGM({ op: "walk", source: actor.uuid! });
  }

  if (physical) {
    for (const hr of struck) {
      const target = (hr.target as unknown as Token).document;
      for (const region of ayahRegions(target.parent as Scene)) {
        const flag = ayahOf(region)!;
        const owner = fromUuidSync(flag.actorUuid) as LancerActor | null;
        if (!owner || !inField(target, flag) || !hostile(dispositionOf(owner), target.disposition as number)) continue;
        await asGM({ op: "ayah", region: region.uuid!, target: target.uuid! });
      }
    }
  }

  if (notes.length) {
    (data as any).feature_notes =
      ((data as any).feature_notes ?? "") +
      `<div class="card clipped lancer-effect-actions">
        <div class="lancer-mini-header">${game.i18n.localize("lancer.emperor.notesTitle")}</div>
        <ul class="lancer-effect-targets">${notes.join("")}</ul>
      </div>`;
  }
  return true;
}

/** Damage flow step: while they have THE WALK OF KINGS' Overshield, "all their melee attacks gain AP". */
async function applyEmperorDamageRules(state: FlowState<LancerFlowState.DamageRollData>): Promise<boolean> {
  if (!state.data || !state.actor) return true;
  const item = state.item as LancerItem | null;
  const melee = !!item?.is_mech_weapon?.() && (item.currentProfile?.() as { type?: string })?.type === WeaponType.Melee;
  if (melee && overshieldOf(state.actor) > 0 && marksOn(state.actor, "walk").length) state.data.ap = true;
  return true;
}

// ===== Chat buttons =====

/**
 * SOVEREIGN PRESENCE: "1/round, when the Emperor targets a character with an attack, it can condemn
 * that character, forcing them to make an ENGINEERING save. On a failure, the target takes +1 damage
 * any time they take damage until the start of the Emperor's next turn."
 */
export async function beginCondemn(element: HTMLElement): Promise<void> {
  const emperor = actorAt(element.dataset.actorId ?? "");
  const target = fromUuidSync(element.dataset.targetUuid ?? "") as TokenDocument | null;
  if (!emperor || !target?.actor) return;
  if (!emperor.isOwner) {
    ui.notifications?.error(game.i18n.format("lancer.npcFeatures.notOwner", { name: emperor.name ?? "" }));
    return;
  }
  const combat = game.combat;
  const round = combat?.started ? `${combat.id}:${combat.round}` : null;
  if (round && emperor.getFlag(game.system.id as any, CONDEMN_FLAG as any) === round) {
    ui.notifications?.warn(game.i18n.localize("lancer.emperor.condemned.used"));
    return;
  }
  if (round) await emperor.setFlag(game.system.id as any, CONDEMN_FLAG as any, round as any);
  const save = buttonsFor(emperor, { actor: target.actor, document: target, name: target.name } as unknown as Token, [
    { save: "eng", statuses: [], untilNextTurnEnd: false, custom: { id: "condemned", source: emperor.uuid! } },
  ]);
  await ChatMessage.create({
    speaker: ChatMessage.getSpeaker({ actor: emperor as any }),
    content: card(
      game.i18n.localize("lancer.emperor.condemned.title"),
      `<p>${game.i18n.format("lancer.emperor.condemned.text", { name: target.name ?? "" })}</p>
      <ul class="lancer-effect-targets">${li(target, save)}</ul>`
    ),
  } as any);
}

/**
 * XERXES APEX: "any mech targeted by an attack using the Marathon Arc Bow releases a bolt of lightning
 * after the attack resolves, striking a character of your choice within RANGE 3, which can be the
 * character it originated from. This lightning bolt either deals 2 AP damage (no attack or save) or
 * increases the target's OVERSHIELD by +2."
 */
export async function beginXerxesBolt(element: HTMLElement): Promise<void> {
  const messageId = (element.closest("[data-message-id]") as HTMLElement | null)?.dataset.messageId;
  const message = messageId ? game.messages?.get(messageId) : null;
  const attackData = (message?.flags as any)?.[game.system.id]?.attackData;
  const emperor = attackData ? actorAt(attackData.attackerUuid) : null;
  const origin = fromUuidSync(element.dataset.originUuid ?? "") as TokenDocument | null;
  if (!emperor || !origin) return;
  if (!emperor.isOwner) {
    ui.notifications?.error(game.i18n.format("lancer.npcFeatures.notOwner", { name: emperor.name ?? "" }));
    return;
  }
  if (origin.parent !== canvas.scene) {
    ui.notifications?.warn(game.i18n.localize("lancer.npcFeatures.otherScene"));
    return;
  }
  const target = await pickToken(game.i18n.format("lancer.emperor.xerxes.pickHint", { name: origin.name ?? "" }), t => {
    if (!isCharacter(t)) return game.i18n.localize("lancer.emperor.xerxes.notCharacter");
    const d = tokenDistance(origin, t);
    return d > 3 ? game.i18n.format("lancer.emperor.xerxes.tooFar", { name: t.name ?? "", distance: String(d) }) : null;
  });
  if (!target) return;
  await asGM({
    op: "bolt",
    source: emperor.uuid!,
    origin: origin.uuid!,
    target: target.uuid!,
    mode: element.dataset.mode === "overshield" ? "overshield" : "damage",
    message: messageId,
    bolt: Number(element.dataset.bolt),
  });
}

async function xerxesBolt(op: Extract<Op, { op: "bolt" }>) {
  const emperor = actorAt(op.source);
  const target = fromUuidSync(op.target) as TokenDocument | null;
  const actor = target?.actor as LancerActor | null;
  if (!emperor || !target || !actor) return;
  const message = op.message ? game.messages?.get(op.message) : null;
  // One bolt per mech: the card's buttons go once it's spent
  if (message && op.bolt !== undefined) {
    const doc = new DOMParser().parseFromString(message.content ?? "", "text/html");
    const span = doc.querySelector(`.lancer-xerxes-bolt[data-bolt="${op.bolt}"]`);
    if (!span) return;
    span.innerHTML = game.i18n.format(
      op.mode === "damage" ? "lancer.emperor.xerxes.struckDamage" : "lancer.emperor.xerxes.struckOvershield",
      { name: target.name ?? "" }
    );
    await message.update({ content: doc.body.innerHTML });
  }
  if (op.mode === "damage") {
    await actor.damageCalc(energy(2), { ap: true, source: emperor.uuid });
  } else {
    await grantOvershield(emperor, actor, 2, "add");
  }
}

// ===== Registration =====

export function registerEmperorSteps(flowSteps: Map<string, Step<any, any> | Flow<any>>) {
  flowSteps.set("emperorSystemUse", emperorSystemUse);
  flowSteps.set("applyEmperorAttackRules", applyEmperorAttackRules);
  flowSteps.set("applyEmperorDamageRules", applyEmperorDamageRules);
}

/** Start of a turn (active GM): an Emperor's condemnations run out ("until the start of the Emperor's next turn"). */
export async function emperorTurnStart(actor: LancerActor): Promise<void> {
  if (!game.users?.activeGM?.isSelf || !isEmperor(actor)) return;
  try {
    const actors = new Set<LancerActor>();
    for (const token of (canvas.scene?.tokens.contents ?? []) as TokenDocument[]) {
      if (token.actor) actors.add(token.actor as LancerActor);
    }
    for (const a of game.actors?.contents ?? []) actors.add(a as LancerActor);
    for (const a of actors) {
      const ids = marksOn(a, "condemned")
        .filter(e => {
          const source = actorAt(markOf(e)!.source);
          return !source || sameActor(source, actor);
        })
        .map(e => e.id!);
      if (ids.length) await a.deleteEmbeddedDocuments("ActiveEffect", ids);
    }
  } catch (e) {
    console.error(`${lp} Emperor turn start failed for ${actor.name}`, e);
  }
}

export function registerEmperorHooks() {
  registerCustomCondition("condemned", {
    label: () => game.i18n.localize("lancer.emperor.condemned.label"),
    apply: async (actor, source) => {
      const emperor = source ? actorAt(source) : null;
      if (emperor) await setMark(actor, "condemned", emperor);
    },
  });

  // STORM SHIELD: "at the start of any scene, the Emperor gains OVERSHIELD equal to 6+GRIT"
  Hooks.on("combatStart", (combat: Combat) => {
    if (!game.users?.activeGM?.isSelf) return;
    for (const combatant of combat.combatants.contents) {
      const actor = combatant.actor as LancerActor | null;
      if (actor && isEmperor(actor) && overshieldOf(actor) < stormShield(actor)) {
        actor.update({ "system.overshield.value": stormShield(actor) });
      }
    }
  });

  // "This OVERSHIELD refreshes any time the Emperor takes structure damage": note the drop before it's saved
  Hooks.on("preUpdateActor", (actor: LancerActor, changes: any, options: any) => {
    const structure = foundry.utils.getProperty(changes, "system.structure.value");
    if (structure === undefined || !isEmperor(actor)) return;
    if (Number(structure) < Number(actor.system.structure?.value)) options.lancerStructureDamage = true;
  });

  Hooks.on("updateActor", async (actor: LancerActor, changes: any, options: any) => {
    if (!game.users?.activeGM?.isSelf) return;
    try {
      if (options?.lancerStructureDamage && isEmperor(actor) && (actor.system.structure?.value ?? 0) > 0) {
        await actor.update({ "system.overshield.value": stormShield(actor) });
      }

      // THE WALK OF KINGS: taking damage from a hostile character sets off the blast
      const damage = options?.lancerDamage as { source?: string | null; dealt?: boolean } | undefined;
      if (damage?.dealt && damage.source && marksOn(actor, "walk").length) {
        const source = actorAt(damage.source);
        const own = sceneToken(actor);
        if (source && own && hostile(own.disposition as number, dispositionOf(source))) {
          const effect = marksOn(actor, "walk")[0];
          const key = turnKey();
          if (!key || markOf(effect)?.turn !== key) {
            await effect.setFlag(game.system.id as any, `${EMPEROR_FLAG}.turn` as any, key as any);
            await walkBlast(actor);
          }
        }
      }

      // Overshield gone: Dominion's Breadth pulses, the Walk of Kings and a supercharge end
      if (foundry.utils.getProperty(changes, "system.overshield.value") === undefined) return;
      if (overshieldOf(actor) > 0) return;
      const dominions = marksOn(actor, "dominion").map(e => markOf(e)!);
      await dropMarks(actor, "dominion");
      await dropMarks(actor, "walk");
      await dropMarks(actor, "supercharge");
      for (const mark of dominions) await dominionPulse(actor, mark);
    } catch (e) {
      console.error(`${lp} Emperor automation failed for ${actor.name}`, e);
    }
  });

  // MARATHON ARC BOW: "clearing all Overshield at the end of their next turn"
  Hooks.on("updateActiveEffect", async (effect: ActiveEffect, changed: any) => {
    if (changed?.duration?.expired !== true || !game.users?.activeGM?.isSelf) return;
    if (markOf(effect)?.kind !== "supercharge") return;
    const actor = effect.parent as LancerActor | null;
    await effect.delete();
    if (actor && overshieldOf(actor) > 0) await actor.update({ "system.overshield.value": 0 });
  });

  // ĀYAH OF THE SYZYGY lasts "for the rest of the scene"
  Hooks.on("deleteCombat", async () => {
    if (!game.users?.activeGM?.isSelf) return;
    for (const region of ayahRegions()) await region.delete();
  });
}
