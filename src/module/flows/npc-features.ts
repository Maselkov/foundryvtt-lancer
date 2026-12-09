import type { LancerActor, LancerDEPLOYABLE } from "../actor/lancer-actor";
import { AccDiffHudData } from "../apps/acc_diff";
import { firebreakShieldsBetween } from "../canvas/cover";
import { LANCER } from "../config";
import { AttackType, DamageType, DeployableType } from "../enums";
import type { LancerItem } from "../item/lancer-item";
import { BasicAttackFlow } from "./attack";
import { DEPLOYER_FLAG, changeDeployedTokens, pickDeployPositions } from "./deploy";
import type { FlowState, Step, Flow } from "./flow";
import type { LancerFlowState } from "./interfaces";
import { isCharacter, tokenDistance } from "./mines";
import { nextTurnEndTiming } from "./table-conditions";

const lp = LANCER.log_prefix;

type Offset = { i: number; j: number };
type Point = { x: number; y: number };

// ===== Recognising features =====

/**
 * NPC features this module automates, by the slug of their name (core NPCs' LIDs are
 * `npcf_<slug>_<class>`, e.g. `npcf_snipers_mark_sniper`).
 */
export type FeatureKey =
  | "snipers_mark"
  | "engineers_mark"
  | "deployable_turret"
  | "firebreak_shield"
  | "anti_materiel_rifle";

function nameSlug(name: string | null | undefined): string {
  return (name ?? "")
    .toLowerCase()
    .replace(/[’'`]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

export function isFeature(item: LancerItem | null | undefined, key: FeatureKey): boolean {
  if (!item || item.type !== "npc_feature") return false;
  const lid = (item.system as { lid?: string }).lid ?? "";
  return lid === `npcf_${key}` || lid.startsWith(`npcf_${key}_`) || nameSlug(item.name) === key;
}

function featureOf(actor: LancerActor | null | undefined, key: FeatureKey): LancerItem | null {
  if (!actor?.is_npc()) return null;
  return (actor.items.contents as LancerItem[]).find(i => isFeature(i, key)) ?? null;
}

function tierOf(actor: LancerActor | null | undefined): 1 | 2 | 3 {
  const tier = Number((actor?.system as { tier?: number } | undefined)?.tier);
  return tier >= 3 ? 3 : tier === 2 ? 2 : 1;
}

/** Whether `actor` is the actor `uuid` names, or an unlinked token of it. */
function actorMatches(actor: LancerActor | null | undefined, uuid: string | null | undefined): boolean {
  if (!actor || !uuid) return false;
  return actor.uuid === uuid || (actor.isToken && (actor.token as any)?.baseActor?.uuid === uuid);
}

function isDefeated(actor: LancerActor | null | undefined): boolean {
  return !!actor?.statuses.has(CONFIG.specialStatusEffects.DEFEATED as string);
}

/** The actor's token on the current scene: the controlled one if it has several. */
function sceneToken(actor: LancerActor): Token | null {
  const tokens = actor.getActiveTokens(false) as Token[];
  return tokens.find(t => t.controlled) ?? tokens[0] ?? null;
}

function hostileTo(a: TokenDocument, b: TokenDocument): boolean {
  const H = CONST.TOKEN_DISPOSITIONS.HOSTILE;
  const F = CONST.TOKEN_DISPOSITIONS.FRIENDLY;
  return (a.disposition === H && b.disposition === F) || (a.disposition === F && b.disposition === H);
}

async function whisperGM(speaker: LancerActor, content: string) {
  await ChatMessage.create({
    speaker: ChatMessage.getSpeaker({ actor: speaker as any }),
    content,
    whisper: ChatMessage.getWhisperRecipients("GM").map(u => u.id!),
  } as any);
}

function card(title: string, body: string): string {
  return `<div class="card clipped-bot" style="margin: 0px;">
    <div class="lancer-header lancer-system medium"><i class="cci cci-system i--4 i--light"></i><span>${title}</span></div>
    <div class="card clipped">${body}</div>
  </div>`;
}

// ===== Marks (Sniper's Mark, Engineer's Mark) =====

/** Flag on a mark's ActiveEffect: which mark, and the uuid of the NPC that placed it. */
export const MARK_FLAG = "npcMark";
interface MarkFlag {
  kind: "sniper" | "engineer";
  source: string;
}

function markOf(effect: ActiveEffect): MarkFlag | null {
  return (effect.getFlag(game.system.id as any, MARK_FLAG as any) as MarkFlag | undefined) ?? null;
}

/** The marks of a kind on an actor, optionally only those `source` placed. */
function marksOn(actor: LancerActor, kind: MarkFlag["kind"], source?: LancerActor): ActiveEffect[] {
  return (actor.effects.contents as ActiveEffect[]).filter(e => {
    const mark = markOf(e);
    if (mark?.kind !== kind) return false;
    if ((e as any).duration?.expired) return false;
    return !source || actorMatches(source, mark.source) || mark.source === source.uuid;
  });
}

/**
 * SNIPER'S MARK: "A character within line of sight and range 25 gains the Sniper's Mark ... The
 * Sniper can only mark one character at a time but can transfer the Sniper's Mark to another
 * character as a full action."
 */
async function placeSnipersMark(sniper: LancerActor, item: LancerItem): Promise<boolean> {
  const targets = Array.from(game.user?.targets ?? []) as Token[];
  if (targets.length !== 1 || !targets[0].actor) {
    ui.notifications?.warn(game.i18n.localize("lancer.npcFeatures.snipersMark.pickOne"));
    return false;
  }
  const target = targets[0];
  const targetActor = target.actor as LancerActor;
  if (!targetActor.isOwner) {
    ui.notifications?.warn(game.i18n.format("lancer.npcFeatures.notOwner", { name: target.name ?? "" }));
    return false;
  }
  const from = sceneToken(sniper);
  if (from) {
    const range = tokenDistance(from.document, target.document);
    if (range > 25) {
      ui.notifications?.warn(game.i18n.format("lancer.npcFeatures.snipersMark.outOfRange", { range: String(range) }));
    }
  }
  // One mark at a time: take it off whoever has it now
  for (const token of (canvas.scene?.tokens.contents ?? []) as TokenDocument[]) {
    const actor = token.actor as LancerActor | null;
    if (!actor || actor === targetActor) continue;
    const old = marksOn(actor, "sniper", sniper);
    if (old.length && actor.isOwner)
      await actor.deleteEmbeddedDocuments(
        "ActiveEffect",
        old.map(e => e.id!)
      );
  }
  if (marksOn(targetActor, "sniper", sniper).length) return true;
  await targetActor.createEmbeddedDocuments("ActiveEffect", [
    {
      name: game.i18n.format("lancer.npcFeatures.snipersMark.effect", { name: sniper.name ?? "" }),
      img: "icons/svg/target.svg",
      description: (item.system as { effect?: string }).effect ?? "",
      showIcon: (CONST as any).ACTIVE_EFFECT_SHOW_ICON?.ALWAYS ?? 2,
      flags: { [game.system.id]: { [MARK_FLAG]: { kind: "sniper", source: sniper.uuid! } satisfies MarkFlag } },
    } as any,
  ]);
  return true;
}

/**
 * ENGINEER'S MARK: "Until the end of the Engineer's next turn, the Engineer's Deployable Turrets will
 * attack a target of their choice (within Range) instead of attacking the nearest hostile character."
 * Kept as an effect on the Engineer that runs out at the end of its next turn.
 */
async function placeEngineersMark(engineer: LancerActor, item: LancerItem): Promise<boolean> {
  const old = marksOn(engineer, "engineer");
  if (old.length)
    await engineer.deleteEmbeddedDocuments(
      "ActiveEffect",
      old.map(e => e.id!)
    );
  const timing = nextTurnEndTiming(engineer);
  await engineer.createEmbeddedDocuments("ActiveEffect", [
    {
      name: game.i18n.localize("lancer.npcFeatures.engineersMark.effect"),
      img: "icons/svg/target.svg",
      description: (item.system as { effect?: string }).effect ?? "",
      showIcon: (CONST as any).ACTIVE_EFFECT_SHOW_ICON?.ALWAYS ?? 2,
      ...(timing ?? {}),
      flags: { [game.system.id]: { [MARK_FLAG]: { kind: "engineer", source: engineer.uuid! } satisfies MarkFlag } },
    } as any,
  ]);
  return true;
}

function hasEngineersMark(engineer: LancerActor): boolean {
  return marksOn(engineer, "engineer").length > 0;
}

/** A mark that has run out is cleared at the end of its owner's turn. */
async function clearExpiredMarks(actor: LancerActor): Promise<void> {
  const expired = (actor.effects.contents as ActiveEffect[]).filter(e => markOf(e) && (e as any).duration?.expired);
  if (expired.length)
    await actor.deleteEmbeddedDocuments(
      "ActiveEffect",
      expired.map(e => e.id!)
    );
}

// ===== Deployable Turrets =====

/** Flag on an Engineer's turret actor: the uuid of the Engineer. */
export const TURRET_FLAG = "npcTurret";
const MAX_TURRETS = 6;

const TURRET_HP = { 1: 5, 2: 8, 3: 10 } as const;
const TURRET_DAMAGE = { 1: 4, 2: 5, 3: 6 } as const;
const TURRET_RANGE = 10;

/**
 * The deployable actor an Engineer's turrets are tokens of, made the first time it deploys one:
 * "Deployable Turret (Size 1/2, HP 5/8/10, Evasion 10, E-Defense 10, Tags: Drone)".
 */
async function turretActorFor(engineer: LancerActor, item: LancerItem): Promise<LancerDEPLOYABLE | null> {
  const existing = game.actors?.find(
    (a: any) => a.is_deployable() && a.getFlag(game.system.id, TURRET_FLAG) === engineer.uuid
  ) as LancerDEPLOYABLE | undefined;
  const tier = tierOf(engineer);
  const stats = { hp: String(TURRET_HP[tier]), evasion: 10, edef: 10, size: 0.5, armor: 0, speed: 0, heatcap: 0 };
  if (existing) {
    if (existing.system.stats.hp !== stats.hp) await existing.update({ "system.stats.hp": stats.hp } as any);
    return existing;
  }
  if (!game.user?.can("ACTOR_CREATE" as any)) {
    ui.notifications?.warn(game.i18n.localize("lancer.npcFeatures.turret.cantCreate"));
    return null;
  }
  const base = (engineer.isToken ? (engineer.token as any)?.baseActor : engineer) as LancerActor | null;
  const created = (await (Actor as any).create({
    name: game.i18n.format("lancer.npcFeatures.turret.name", { name: engineer.name ?? "" }),
    type: "deployable",
    folder: base?.folder?.id ?? null,
    ownership: foundry.utils.deepClone((base as any)?.ownership ?? {}),
    system: {
      lid: "dep_npc_deployable_turret",
      type: DeployableType.Drone,
      stats,
      // Placement reads this: "deployed to any free, adjacent space"
      detail:
        (item.system as { effect?: string }).effect ||
        "One of these self-constructing turrets can be deployed to any free, adjacent space.",
      owner: engineer.uuid,
      activation: "Quick",
    },
    prototypeToken: { actorLink: false, width: 0.5, height: 0.5 },
    flags: { [game.system.id]: { [TURRET_FLAG]: engineer.uuid } },
  })) as LancerDEPLOYABLE | null;
  return created;
}

/** The Engineer's turret tokens on a scene that are still working. */
function turretTokens(engineer: LancerActor, scene: Scene | null | undefined): TokenDocument[] {
  return ((scene?.tokens.contents ?? []) as TokenDocument[]).filter(t => {
    const deployer = t.getFlag(game.system.id as any, DEPLOYER_FLAG as any) as string | undefined;
    const actor = t.actor as LancerActor | null;
    return (
      !!actor?.is_deployable() &&
      !!actor.getFlag(game.system.id as any, TURRET_FLAG as any) &&
      (deployer === engineer.uuid || actorMatches(engineer, deployer)) &&
      !isDefeated(actor)
    );
  });
}

/**
 * DEPLOYABLE TURRET: "One of these self-constructing turrets can be deployed to any free, adjacent
 * space ... The Engineer may have six turrets deployed at one time." Picks the space before the card
 * is posted, so cancelling costs nothing.
 */
async function deployTurret(engineer: LancerActor, item: LancerItem): Promise<boolean> {
  const scene = canvas?.ready ? canvas.scene : null;
  if (!scene) return true;
  if (turretTokens(engineer, scene).length >= MAX_TURRETS) {
    ui.notifications?.warn(game.i18n.format("lancer.npcFeatures.turret.max", { max: String(MAX_TURRETS) }));
    return false;
  }
  const dep = await turretActorFor(engineer, item);
  if (!dep) return true;
  const positions = await pickDeployPositions(dep, 1);
  if (!positions) return false;
  await changeDeployedTokens({ actorUuid: dep.uuid!, sceneId: scene.id!, positions });
  return true;
}

/** Characters hostile to the turret within its range, nearest first: the ones tied for nearest. */
function nearestHostiles(turret: TokenDocument): TokenDocument[] {
  const scene = turret.parent as Scene;
  let best = Infinity;
  let nearest: TokenDocument[] = [];
  for (const t of scene.tokens.contents as TokenDocument[]) {
    if (t === turret || !isCharacter(t) || !hostileTo(turret, t) || t.hidden) continue;
    if (isDefeated(t.actor as LancerActor)) continue;
    const d = tokenDistance(turret, t);
    if (d > TURRET_RANGE) continue;
    if (d < best) {
      best = d;
      nearest = [t];
    } else if (d === best) nearest.push(t);
  }
  return nearest;
}

/**
 * "On the Engineer's turn, deployed turrets attack the nearest hostile character within Range 10."
 * At the start of its turn the GM gets a card with an Attack button per turret, aimed at the nearest
 * hostile (a button each if several are tied). With Engineer's Mark up, each turret attacks whoever
 * the GM has targeted.
 */
async function postTurretCard(engineer: LancerActor): Promise<void> {
  if (!featureOf(engineer, "deployable_turret") || isDefeated(engineer)) return;
  const turrets = turretTokens(engineer, canvas?.scene);
  if (!turrets.length) return;
  const marked = hasEngineersMark(engineer);
  const rows = turrets.map((turret, n) => {
    const label = `${turret.name ?? ""} ${n + 1}`;
    const button = (target?: TokenDocument) =>
      `<a class="flow-button lancer-button" data-flow-type="turretAttack" data-token-uuid="${turret.uuid}"
        ${target ? `data-target-uuid="${target.uuid}"` : ""}>
        <i class="cci cci-reticule i--3"></i> ${
          target
            ? game.i18n.format("lancer.npcFeatures.turret.attackTarget", { name: target.name ?? "" })
            : game.i18n.localize("lancer.npcFeatures.turret.attackChosen")
        }</a>`;
    if (marked) return `<li data-uuid="${turret.uuid}"><b>${label}</b> ${button()}</li>`;
    const nearest = nearestHostiles(turret);
    const buttons = nearest.length
      ? nearest.map(t => button(t)).join(" ")
      : `<i>${game.i18n.format("lancer.npcFeatures.turret.noTarget", { range: String(TURRET_RANGE) })}</i>`;
    return `<li data-uuid="${turret.uuid}"><b>${label}</b> ${buttons}</li>`;
  });
  const note = marked
    ? `<p>${game.i18n.localize("lancer.npcFeatures.turret.markedNote")}</p>`
    : `<p>${game.i18n.format("lancer.npcFeatures.turret.nearestNote", { range: String(TURRET_RANGE) })}</p>`;
  await whisperGM(
    engineer,
    card(
      game.i18n.format("lancer.npcFeatures.turret.cardTitle", { name: engineer.name ?? "" }),
      `${note}<ul class="lancer-effect-targets">${rows.join("")}</ul>`
    )
  );
}

/** A turret's attack: Range 10, +1/2/3, 4/5/6 kinetic, against the given target or the current ones. */
export class TurretAttackFlow extends BasicAttackFlow {
  name = "TurretAttackFlow";
  static steps = [
    "initAttackData",
    "initTurretAttack",
    "setAttackTags",
    "setAttackEffects",
    "setAttackTargets",
    "showAttackHUD",
    "rollAttacks",
    "applyFeatureAttackRules",
    "printAttackCard",
  ];
}

async function initTurretAttack(state: FlowState<LancerFlowState.AttackRollData>): Promise<boolean> {
  if (!state.data) throw new TypeError(`Attack flow state missing!`);
  const dep = state.actor;
  const owner = dep.is_deployable() && dep.system.owner?.id ? (fromUuidSync(dep.system.owner.id) as any) : null;
  const tier = tierOf(owner as LancerActor | null);
  state.data.title = game.i18n.localize("lancer.npcFeatures.turret.attackTitle");
  state.data.attack_type = AttackType.Ranged;
  state.data.grit = tier;
  state.data.flat_bonus = 0;
  (state.data as any).feature_damage = [{ type: DamageType.Kinetic, val: String(TURRET_DAMAGE[tier]) }];
  state.data.acc_diff = AccDiffHudData.fromParams(
    dep,
    [],
    state.data.title,
    Array.from(game.user!.targets) as any,
    state.data.grit,
    0
  );
  return true;
}

/** From a turret card's button: aim at the given target (or keep the current ones) and attack. */
export async function beginTurretAttack(tokenUuid: string, targetUuid?: string): Promise<boolean> {
  const turret = fromUuidSync(tokenUuid) as TokenDocument | null;
  const actor = turret?.actor as LancerActor | null;
  if (!turret || !actor) return false;
  if (!actor.isOwner) {
    ui.notifications?.error(game.i18n.format("lancer.npcFeatures.notOwner", { name: turret.name ?? "" }));
    return false;
  }
  if (turret.parent !== canvas?.scene) {
    ui.notifications?.warn(game.i18n.localize("lancer.npcFeatures.otherScene"));
    return false;
  }
  (turret.object as any)?.control({ releaseOthers: true });
  if (targetUuid) {
    const target = fromUuidSync(targetUuid) as TokenDocument | null;
    for (const t of Array.from(game.user?.targets ?? []) as Token[]) t.setTarget(false, { releaseOthers: false });
    (target?.object as Token | undefined)?.setTarget(true, { releaseOthers: true });
  }
  if (!game.user?.targets.size) {
    ui.notifications?.warn(game.i18n.localize("lancer.npcFeatures.turret.needTarget"));
    return false;
  }
  return new TurretAttackFlow(actor).begin();
}

/**
 * "... all of which are disabled if the Engineer is destroyed." When the Engineer goes down, its
 * turrets are marked destroyed.
 */
async function disableTurrets(engineer: LancerActor): Promise<void> {
  const status = CONFIG.specialStatusEffects.DEFEATED as string;
  for (const scene of game.scenes?.contents ?? []) {
    for (const token of turretTokens(engineer, scene)) {
      const actor = token.actor as LancerActor | null;
      if (actor && !actor.statuses.has(status)) {
        await actor.toggleStatusEffect(status, { active: true, overlay: true } as any);
      }
    }
  }
}

// ===== Firebreak Shield =====

/** Flag on a Firebreak Shield region: the uuid of the Pyro. */
export const FIREBREAK_FLAG = "firebreak";
const FIREBREAK_LENGTH = 4;

function firebreakRegions(pyro: LancerActor): RegionDocument[] {
  const out: RegionDocument[] = [];
  for (const scene of game.scenes?.contents ?? []) {
    for (const region of (scene as any).regions.contents as RegionDocument[]) {
      const flag = region.getFlag(game.system.id as any, FIREBREAK_FLAG as any) as { actorUuid?: string } | undefined;
      if (flag && (flag.actorUuid === pyro.uuid || actorMatches(pyro, flag.actorUuid))) out.push(region);
    }
  }
  return out;
}

/** "This lasts until the start of the Pyro's next turn, or if the Pyro moves or is Stunned." */
async function dropFirebreak(pyro: LancerActor): Promise<void> {
  for (const region of firebreakRegions(pyro)) await region.delete();
}

/** Spaces in a straight line `length` long from `start` toward `toward`. */
function lineCells(start: Offset, toward: Point, length: number): Offset[] {
  const grid = canvas.grid!;
  const c = grid.getCenterPoint(start);
  let dx = toward.x - c.x;
  let dy = toward.y - c.y;
  const len = Math.hypot(dx, dy);
  if (len < grid.size / 2) {
    dx = 1;
    dy = 0;
  } else {
    dx /= len;
    dy /= len;
  }
  const far = { x: c.x + dx * grid.size * (length + 1), y: c.y + dy * grid.size * (length + 1) };
  const path = (grid as any).getDirectPath([start, grid.getOffset(far)]) as Offset[];
  const cells: Offset[] = [];
  for (const o of path) {
    if (!cells.some(p => p.i === o.i && p.j === o.j)) cells.push({ i: o.i, j: o.j });
    if (cells.length >= length) break;
  }
  return cells;
}

/** What's wrong with a shield in these spaces, or null: it needs a space next to the Pyro, and free spaces. */
function firebreakProblem(cells: Offset[], pyro: TokenDocument): string | null {
  const grid = canvas.grid!;
  const occupied = (t: TokenDocument) => ((t as any).getOccupiedGridSpaceOffsets() as Offset[]) ?? [];
  const own = occupied(pyro);
  const key = (o: Offset) => `${o.i},${o.j}`;
  const ownKeys = new Set(own.map(key));
  if (cells.some(c => ownKeys.has(key(c)))) return "lancer.npcFeatures.firebreak.notFree";
  const adjacent = cells.some(c => own.some(o => grid.measurePath([o, c], {}).spaces <= 1));
  if (!adjacent) return "lancer.npcFeatures.firebreak.notAdjacent";
  const taken = new Set(
    ((pyro.parent as Scene).tokens.contents as TokenDocument[])
      .filter(t => t !== pyro)
      .flatMap(occupied)
      .map(key)
  );
  if (cells.some(c => taken.has(key(c)))) return "lancer.npcFeatures.firebreak.notFree";
  return null;
}

/**
 * Let the user lay out a Line of spaces: the first click picks the first space (it follows the
 * cursor), the second the direction. Right click steps back, Escape cancels. Shift-click places
 * anyway when the line breaks the rules.
 */
async function pickFirebreakLine(pyro: TokenDocument): Promise<Offset[] | null> {
  const grid = canvas.grid!;
  if (grid.isGridless) {
    ui.notifications?.warn(game.i18n.localize("lancer.npcFeatures.firebreak.gridless"));
    return null;
  }
  canvas.tokens?.activate();
  const gfx = new PIXI.Graphics();
  canvas.tokens!.preview!.addChild(gfx);
  const view = canvas.app!.view as HTMLCanvasElement;
  let start: Offset | null = null;
  let cells: Offset[] = [];
  const draw = (ok: boolean) => {
    gfx.clear();
    const color = ok ? 0xff7a1a : 0xff3333;
    gfx.lineStyle(2, color, 0.9).beginFill(color, 0.3);
    for (const cell of cells) {
      const vertices = grid.getVertices(cell) as Point[];
      gfx.drawPolygon(vertices.flatMap(v => [v.x, v.y]));
    }
    gfx.endFill();
  };
  const update = (e: PointerEvent) => {
    const p = canvas.canvasCoordinatesFromClient({ x: e.clientX, y: e.clientY });
    if (!start) {
      // Before the first click the line runs away from the Pyro from the space under the cursor
      const here = grid.getOffset(p);
      const c = grid.getCenterPoint(here);
      const from = (pyro.object as Token).center;
      cells = lineCells(here, { x: c.x + (c.x - from.x), y: c.y + (c.y - from.y) }, FIREBREAK_LENGTH);
    } else {
      cells = lineCells(start, p, FIREBREAK_LENGTH);
    }
    draw(!firebreakProblem(cells, pyro));
  };
  ui.notifications?.info(game.i18n.format("lancer.npcFeatures.firebreak.placeHint", { name: pyro.name ?? "" }));
  return new Promise(resolve => {
    const finish = (result: Offset[] | null) => {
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
      if (e.button === 2) {
        if (!start) return finish(null);
        start = null;
        return update(e);
      }
      if (e.button !== 0) return;
      update(e);
      if (!start) {
        start = cells[0] ?? null;
        return update(e);
      }
      const why = e.shiftKey ? null : firebreakProblem(cells, pyro);
      if (why) {
        ui.notifications?.warn(game.i18n.localize(why));
        return;
      }
      finish(cells);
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

/**
 * FIREBREAK SHIELD: "At the end of the Pyro's turn, they create a Line 4 Energy damage shield, 4
 * spaces high, in free spaces within line of sight and with at least 1 space adjacent to the Pyro.
 * It doesn't block line of sight but provides soft cover". The shield is a soft-cover region; the
 * 4+ on 1d6 miss chance is rolled by the attack flow (applyFeatureAttackRules).
 */
export async function raiseFirebreak(pyro: LancerActor): Promise<boolean> {
  const token = sceneToken(pyro);
  if (!token || !canvas.scene) return false;
  if (pyro.statuses.has("stunned") || isDefeated(pyro)) return false;
  const cells = await pickFirebreakLine(token.document);
  if (!cells) return false;
  await dropFirebreak(pyro);
  const grid = canvas.scene.grid as any;
  const bottom = token.document.elevation ?? 0;
  await canvas.scene.createEmbeddedDocuments("Region", [
    {
      name: game.i18n.format("lancer.npcFeatures.firebreak.region", { name: pyro.name ?? "" }),
      color: "#ff7a1a",
      shapes: [{ type: "grid", offsets: cells }],
      elevation: { bottom, top: bottom + FIREBREAK_LENGTH * (grid.distance ?? 1) },
      behaviors: [{ type: "cover", name: "Firebreak Shield", system: { cover: "soft", size: null } }],
      flags: { [game.system.id]: { [FIREBREAK_FLAG]: { actorUuid: pyro.uuid } } },
    },
  ] as any);
  return true;
}

// ===== Flow steps =====

/**
 * SystemFlow step, before the card is posted: do what the feature does. Returning false (a mark with
 * no target, a cancelled placement) stops the card, so nothing is spent.
 */
async function npcFeatureUse(state: FlowState<LancerFlowState.SystemUseData>): Promise<boolean> {
  const item = state.item as LancerItem | null;
  const actor = state.actor;
  if (!item?.is_npc_feature() || !actor?.is_npc()) return true;
  if (isFeature(item, "snipers_mark")) return placeSnipersMark(actor, item);
  if (isFeature(item, "engineers_mark")) return placeEngineersMark(actor, item);
  if (isFeature(item, "deployable_turret")) return deployTurret(actor, item);
  if (isFeature(item, "firebreak_shield")) {
    await raiseFirebreak(actor);
    return true;
  }
  return true;
}

/**
 * Attack flow step, once attacks are rolled:
 * - FIREBREAK SHIELD: "when an attack is made against a character benefiting from the cover, it
 *   misses on a 4+ on 1d6 ... It doesn't stack with Invisible."
 * - SNIPER'S MARK: "Against targets with the Sniper's Mark, the Anti-Materiel Rifle deals 1 structure
 *   damage instead of its usual damage ... They ignore it and take damage normally if they are in
 *   cover or Prone."
 */
async function applyFeatureAttackRules(
  state: FlowState<LancerFlowState.AttackRollData | LancerFlowState.WeaponRollData>
): Promise<boolean> {
  if (!state.data || !state.data.hit_results.length) return true;
  const notes: string[] = [];
  const attacker = sceneToken(state.actor);
  const ranged = state.data.attack_type === AttackType.Ranged;
  const amr = isFeature(state.item as LancerItem | null, "anti_materiel_rifle");

  for (const hr of state.data.hit_results) {
    const target = hr.target as unknown as Token;
    const targetActor = target.actor as LancerActor | null;
    if (!targetActor) continue;

    if (ranged && attacker && (hr.hit || hr.crit) && !targetActor.statuses.has("invisible")) {
      const shields = firebreakShieldsBetween(attacker, target);
      if (shields.length) {
        const roll = await new Roll("1d6").evaluate();
        const missed = (roll.total ?? 0) >= 4;
        if (missed) {
          hr.hit = false;
          hr.crit = false;
        }
        notes.push(
          `<li data-uuid="${target.document.uuid}"><b>${target.name}</b> ${game.i18n.format(
            missed ? "lancer.npcFeatures.firebreak.missed" : "lancer.npcFeatures.firebreak.through",
            { roll: String(roll.total) }
          )}</li>`
        );
      }
    }

    if (amr && marksOn(targetActor, "sniper", state.actor).length) {
      const accTarget = state.data.acc_diff?.targets.find(t => t.targetUuid === target.document.uuid);
      const cover = (accTarget?.cover ?? 0) > 0;
      const prone = targetActor.statuses.has("prone");
      if (cover || prone) {
        notes.push(
          `<li data-uuid="${target.document.uuid}"><b>${target.name}</b> ${game.i18n.localize(
            prone ? "lancer.npcFeatures.snipersMark.ignoredProne" : "lancer.npcFeatures.snipersMark.ignoredCover"
          )}</li>`
        );
      } else if (hr.hit || hr.crit) {
        (hr as any).structure = true;
        notes.push(
          `<li data-uuid="${target.document.uuid}"><b>${target.name}</b> ${game.i18n.localize(
            "lancer.npcFeatures.snipersMark.structure"
          )} <a class="flow-button lancer-button" data-flow-type="directStructure" data-actor-id="${targetActor.uuid}">
            <i class="cci cci-structure i--3"></i> ${game.i18n.localize("lancer.npcFeatures.snipersMark.button")}</a></li>`
        );
      }
    }
  }
  if (notes.length) {
    (state.data as any).feature_notes = `<div class="card clipped lancer-effect-actions">
      <div class="lancer-mini-header">${game.i18n.localize("lancer.npcFeatures.notesTitle")}</div>
      <ul class="lancer-effect-targets">${notes.join("")}</ul>
    </div>`;
  }
  return true;
}

export function registerNpcFeatureSteps(flowSteps: Map<string, Step<any, any> | Flow<any>>) {
  flowSteps.set("npcFeatureUse", npcFeatureUse);
  flowSteps.set("applyFeatureAttackRules", applyFeatureAttackRules);
  flowSteps.set("initTurretAttack", initTurretAttack);
}

// ===== Turn hooks and cleanup =====

/** Start of an NPC's turn (active GM): its Firebreak Shield comes down, its turrets get their card. */
export async function npcFeaturesTurnStart(actor: LancerActor): Promise<void> {
  if (!game.users?.activeGM?.isSelf || !actor.is_npc()) return;
  try {
    await dropFirebreak(actor);
    await clearExpiredMarks(actor);
    await postTurretCard(actor);
  } catch (e) {
    console.error(`${lp} NPC feature turn start failed for ${actor.name}`, e);
  }
}

/** End of an NPC's turn (active GM): marks run out, and the Pyro raises its Firebreak Shield. */
export async function npcFeaturesTurnEnd(actor: LancerActor): Promise<void> {
  if (!game.users?.activeGM?.isSelf || !actor.is_npc()) return;
  try {
    await clearExpiredMarks(actor);
    if (featureOf(actor, "firebreak_shield") && canvas.scene && sceneToken(actor)) await raiseFirebreak(actor);
  } catch (e) {
    console.error(`${lp} NPC feature turn end failed for ${actor.name}`, e);
  }
}

export function registerNpcFeatureHooks() {
  // The Pyro moving drops its shield
  Hooks.on("updateToken", (token: TokenDocument, changes: any) => {
    if (!game.users?.activeGM?.isSelf) return;
    if (!("x" in changes || "y" in changes)) return;
    const actor = token.actor as LancerActor | null;
    if (actor?.is_npc() && firebreakRegions(actor).length) dropFirebreak(actor);
  });
  // Stunned or destroyed: the Pyro's shield drops, the Engineer's turrets shut down
  const onStatus = (effect: ActiveEffect) => {
    if (!game.users?.activeGM?.isSelf) return;
    const actor = effect.parent as LancerActor | null;
    if (!actor?.is_npc?.()) return;
    const defeated = effect.statuses.has(CONFIG.specialStatusEffects.DEFEATED as string);
    if ((effect.statuses.has("stunned") || defeated) && firebreakRegions(actor).length) dropFirebreak(actor);
    if (defeated) disableTurrets(actor);
  };
  Hooks.on("createActiveEffect", onStatus);
  Hooks.on("updateActor", (actor: LancerActor, changes: any) => {
    if (!game.users?.activeGM?.isSelf || !actor.is_npc()) return;
    if (changes.system?.structure?.value === undefined) return;
    if (actor.system.structure.value <= 0) {
      dropFirebreak(actor);
      disableTurrets(actor);
    }
  });
}
