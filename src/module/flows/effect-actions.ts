import type { LancerActor } from "../actor/lancer-actor";
import type { LancerItem } from "../item/lancer-item";
import type { LancerFlowState } from "./interfaces";
import { StatRollFlow } from "./stat";
import { applyTableCondition } from "./table-conditions";
import { cardMessageId, cardRequestAllowed, type CardRequest } from "./card-requests";
import { forcedMoveButton, forcedMoveLabel, parseForcedMovement, type ForcedMove } from "./forced-movement";

export type SaveStat = "agi" | "sys" | "hull" | "eng";

const STAT_PATH: Record<SaveStat, string> = {
  agi: "system.agi",
  sys: "system.sys",
  hull: "system.hull",
  eng: "system.eng",
};

/** Conditions an effect inflicts: status ids, and whether they last until the end of the target's next turn. */
export interface EffectCondition {
  statuses: string[];
  untilNextTurnEnd: boolean;
  /**
   * What it inflicts instead on a target that already has `status`: "knock them Prone. If they are
   * already Prone, they become Immobilized". With `oncePerScene`, only once per scene on each target
   * (the key it's tracked by); after that, nothing.
   */
  ifAlready?: { status: string; statuses: string[]; untilNextTurnEnd: boolean; oncePerScene?: string };
  /** Something other than a status that failing inflicts (the Emperor's condemnation), by its handler's id. */
  custom?: { id: string; source?: string };
  /** Damage failing deals: "or take {4/5/6} Kinetic damage" (the tier picked when the card is made) */
  damage?: { formula: string; type: string }[];
  /** Forced movement failing inflicts: "...be pushed 5 spaces directly away", with the tokens it needs */
  move?: ForcedMove;
  moveTarget?: string;
  moveOrigin?: string;
  /** "Grappled by the Goliath": the source (this actor uuid) is Grappled too */
  grappledBy?: string;
  /** "...become Jammed until they are no longer Grappled": the other statuses end with the grapple */
  whileGrappled?: boolean;
}

/** What a custom condition does to whoever fails the save, and what to call it on the card. */
interface CustomCondition {
  label: () => string;
  apply: (actor: LancerActor, source: string | undefined) => Promise<void>;
}
const CUSTOM_CONDITIONS = new Map<string, CustomCondition>();

export function registerCustomCondition(id: string, handler: CustomCondition) {
  CUSTOM_CONDITIONS.set(id, handler);
}

/**
 * One thing an effect's text asks for: a save (with what failing it inflicts), conditions outright,
 * or forced movement (a push, pull or knockback).
 */
export interface ParsedEffect extends EffectCondition {
  save?: SaveStat;
}

// ===== Grunts =====

/**
 * Whether an NPC has the GRUNT template (core p.327): it takes no damage at all on a successful save,
 * and is destroyed by heat from anyone else.
 */
export function isGrunt(actor: LancerActor | null | undefined): boolean {
  if (!actor?.is_npc()) return false;
  if (actor.statuses.has("grunt")) return true;
  return actor.items.some(i => i.is_npc_template() && /^\s*grunt\s*$/i.test(i.name ?? ""));
}

// ===== Parsing =====

/** Condition names as effect text writes them, and their status ids. */
const STATUS_WORDS: [RegExp, string][] = [
  [/\bimpaired\b/i, "impaired"],
  [/\bslow(?:ed)?\b/i, "slow"],
  [/\bimmobili[sz]ed\b/i, "immobilized"],
  [/\bjammed\b/i, "jammed"],
  [/\bshredded\b/i, "shredded"],
  [/\bexposed\b/i, "exposed"],
  [/\bprone\b/i, "prone"],
  [/\bstunned\b/i, "stunned"],
  [/\block[\s-]?on\b/i, "lockon"],
  [/\bgrappled\b/i, "grappled"],
];

const SAVE_STATS: Record<string, SaveStat> = { hull: "hull", agility: "agi", systems: "sys", engineering: "eng" };

const SAVE = /\b(?:succeed on|succeed at|pass|make|makes)\s+an?\s+(hull|agility|systems|engineering)\s+save\b/i;
// A verb that puts a condition on someone: "is Impaired", "becomes Slowed", "be knocked Prone", "gains Lock On"
const INFLICTS =
  /\b(?:is|are|be|becomes?|gains?|receives?|suffers?|knocked|knocks?\s+\w+)\b(?:\s+(?:also|then|immediately|knocked))*\s+(?:and\s+)?(?:lock[\s-]?on|impaired|slow(?:ed)?|immobili[sz]ed|jammed|shredded|exposed|prone|stunned)\b/i;
// The target's next turn, not the attacker's: anything else we leave for the GM to remove
const NEXT_TURN =
  /until the end of (?:their|its|his|her|the target'?s|the character'?s|that character'?s|each target'?s) next turn/i;
// Sentences about the user itself, not its target
const SELF = /\b(?:you|yourself|itself|this npc|the npc|this mech)\b/i;
// "If they are already Prone, they become Immobilized": instead of the earlier condition
const ALREADY = /\bif (?:they are|they're|the target is|it is|that character is) already (\w+)/i;
const ONCE_PER_SCENE = /\b1\s*\/\s*(?:scene|encounter)\b/i;
// Damage a failed save deals: "or take {4/5/6} Kinetic damage", "take 1d6+2 Energy"
const FAIL_DAMAGE = /\btakes?\s+(\{[\d/]+\}|\d+d\d+(?:\s*\+\s*\d+)?|\d+)\s+(kinetic|energy|explosive|burn|heat)\b/gi;
const GRAPPLED_BY = /\bgrappled by (?:the|this|that)\b/i;
const WHILE_GRAPPLED = /\buntil (?:they are|they're|it is|the target is) no longer grappled\b/i;

/** A short stable key for a piece of text. */
function textKey(text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (Math.imul(31, h) + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

function textOf(html: string | null | undefined): string {
  if (!html) return "";
  const div = document.createElement("div");
  div.innerHTML = html;
  return (div.textContent ?? "").replace(/\s+/g, " ").trim();
}

function statusesIn(text: string): string[] {
  const found: { at: number; id: string }[] = [];
  for (const [re, id] of STATUS_WORDS) {
    const m = text.match(re);
    if (m && m.index !== undefined) found.push({ at: m.index, id });
  }
  return found.sort((a, b) => a.at - b.at).map(f => f.id);
}

/**
 * What an effect's text asks for, sentence by sentence: "must succeed on a HULL save or be knocked
 * Prone" is a save, "the target is Impaired until the end of their next turn" a condition. Anything
 * it can't read (damage, movement, choices) is left out: the card still shows the text.
 *
 * `targetOnly` (for systems, whose text is about the user as often as its target) only takes
 * conditions from sentences that name a target or character.
 */
export function parseEffectText(html: string | null | undefined, opts: { targetOnly?: boolean } = {}): ParsedEffect[] {
  const text = textOf(html);
  if (!text) return [];
  const results: ParsedEffect[] = [];
  for (const sentence of text.split(/(?<=[.;!?])\s+|\n+/)) {
    const untilNextTurnEnd = NEXT_TURN.test(sentence);
    const save = sentence.match(SAVE);
    // What failing does comes after the save: "...save or be knocked Prone"
    const failure =
      save && save.index !== undefined
        ? (sentence.slice(save.index + save[0].length).match(/\bor\b(.*)$/i)?.[1] ?? "")
        : "";
    // Movement that's part of failing the save goes with the save, not on its own button
    const failMoves = failure ? parseForcedMovement(failure) : [];
    for (const move of parseForcedMovement(sentence)) {
      if (!failMoves.some(m => m.kind === move.kind)) results.push({ statuses: [], untilNextTurnEnd: false, move });
    }
    const already = sentence.match(ALREADY);
    if (already && already.index !== undefined) {
      const status = statusesIn(already[1])[0];
      const earlier = status ? [...results].reverse().find(r => !r.save && r.statuses.includes(status)) : undefined;
      const instead = statusesIn(sentence.slice(already.index + already[0].length)).filter(s => s !== status);
      if (earlier && instead.length) {
        earlier.ifAlready = {
          status,
          statuses: instead,
          untilNextTurnEnd,
          ...(ONCE_PER_SCENE.test(text) ? { oncePerScene: textKey(sentence) } : {}),
        };
        continue;
      }
    }
    if (save && save.index !== undefined) {
      const effect: ParsedEffect = {
        save: SAVE_STATS[save[1].toLowerCase()],
        statuses: statusesIn(failure),
        untilNextTurnEnd,
      };
      const damage = [...failure.matchAll(FAIL_DAMAGE)].map(m => ({
        formula: m[1].replace(/\s+/g, ""),
        type: m[2][0].toUpperCase() + m[2].slice(1).toLowerCase(),
      }));
      if (damage.length) effect.damage = damage;
      if (failMoves.length) effect.move = failMoves[0];
      if (GRAPPLED_BY.test(failure)) {
        effect.grappledBy = "source";
        if (!effect.statuses.includes("grappled")) effect.statuses.unshift("grappled");
      }
      if (WHILE_GRAPPLED.test(failure)) effect.whileGrappled = true;
      results.push(effect);
      continue;
    }
    if (!INFLICTS.test(sentence)) continue;
    if (SELF.test(sentence)) continue;
    if (opts.targetOnly && !/\b(?:target|targets|character|characters|hostile|they|them)\b/i.test(sentence)) continue;
    const statuses = statusesIn(sentence.slice(sentence.search(INFLICTS)));
    if (statuses.length) results.push({ statuses, untilNextTurnEnd });
  }
  return results;
}

// ===== Buttons =====

function attr(value: unknown): string {
  return foundry.utils.escapeHTML(JSON.stringify(value));
}

function statusLabel(id: string): string {
  const effect = CONFIG.statusEffects.find(e => e.id === id) as { name?: string; label?: string } | undefined;
  return game.i18n.localize(effect?.name ?? effect?.label ?? `lancer.statusIconsNames.${id}`);
}

function conditionLabel(c: EffectCondition): string {
  const custom = c.custom ? CUSTOM_CONDITIONS.get(c.custom.id)?.label() : null;
  const names = [
    ...(c.damage ?? []).map(d => `${d.formula} ${d.type}`),
    ...(c.move ? [forcedMoveLabel(c.move)] : []),
    ...c.statuses.map(statusLabel),
    ...(custom ? [custom] : []),
  ].join(", ");
  const label = c.untilNextTurnEnd ? game.i18n.format("lancer.effectActions.untilNextTurn", { names }) : names;
  if (!c.ifAlready) return label;
  const instead = conditionLabel({ statuses: c.ifAlready.statuses, untilNextTurnEnd: c.ifAlready.untilNextTurnEnd });
  return game.i18n.format(
    c.ifAlready.oncePerScene ? "lancer.effectActions.ifAlreadyOnce" : "lancer.effectActions.ifAlready",
    {
      label,
      status: statusLabel(c.ifAlready.status),
      instead,
    }
  );
}

function saveTargetOf(actor: LancerActor): number {
  const n = Number((actor.system as { save?: number }).save);
  return Number.isFinite(n) && n > 0 ? n : 10;
}

/** "{4/5/6}" at the source's tier (an NPC's; anyone else's is tier 1). */
function atTier(formula: string, source: LancerActor): string {
  const m = formula.match(/^\{([\d/]+)\}$/);
  if (!m) return formula;
  const tiers = m[1].split("/");
  const tier = source.is_npc() ? Number(source.system.tier) || 1 : 1;
  return tiers[Math.min(tier, tiers.length) - 1];
}

/** Whether failing a save does anything we can carry out. */
function inflicts(c: EffectCondition): boolean {
  return !!(c.statuses.length || c.custom || c.damage?.length || c.move || c.grappledBy);
}

/** The source's token on the canvas, which forced movement goes away from or toward. */
function sourceToken(source: LancerActor): Token | null {
  const own = (source.token as TokenDocument | null)?.object as Token | null | undefined;
  return own ?? ((source.getActiveTokens?.() ?? [])[0] as Token | undefined) ?? null;
}

export function buttonsFor(source: LancerActor, token: Token, effects: ParsedEffect[]): string {
  const actor = token.actor as LancerActor | null;
  if (!actor) return "";
  const stats: Record<SaveStat, string> = {
    agi: game.i18n.localize("lancer.mines.stat.agi"),
    sys: game.i18n.localize("lancer.mines.stat.sys"),
    hull: game.i18n.localize("lancer.mines.stat.hull"),
    eng: game.i18n.localize("lancer.mines.stat.eng"),
  };
  return effects
    .map(e => {
      if (e.move && !e.save) return forcedMoveButton(token, sourceToken(source), e.move);
      const condition: EffectCondition = {
        statuses: e.statuses,
        untilNextTurnEnd: e.untilNextTurnEnd,
        ...(e.custom ? { custom: e.custom } : {}),
        ...(e.ifAlready ? { ifAlready: e.ifAlready } : {}),
        ...(e.damage ? { damage: e.damage.map(d => ({ ...d, formula: atTier(d.formula, source) })) } : {}),
        ...(e.move
          ? {
              move: e.move,
              moveTarget: token.document.uuid,
              ...(sourceToken(source) ? { moveOrigin: sourceToken(source)!.document.uuid } : {}),
            }
          : {}),
        ...(e.grappledBy ? { grappledBy: source.uuid as string } : {}),
        ...(e.whileGrappled ? { whileGrappled: true } : {}),
      };
      if (e.save) {
        const target = saveTargetOf(source);
        const fails = inflicts(condition) ? ` → ${conditionLabel(condition)}` : "";
        return `<a class="flow-button lancer-button" data-flow-type="effectSave" data-actor-id="${actor.uuid}"
          data-check-type="${e.save}" data-save-target="${target}" data-condition="${attr(condition)}">
          <i class="cci cci-save i--3"></i> ${game.i18n.format("lancer.mines.saveButton", {
            stat: stats[e.save],
            target: String(target),
          })}${fails}</a>`;
      }
      return `<a class="flow-button lancer-button" data-flow-type="applyCondition" data-target-uuid="${token.document.uuid}"
        data-condition="${attr(condition)}">
        <i class="cci cci-condition-impaired i--3"></i> ${game.i18n.format("lancer.effectActions.apply", {
          names: conditionLabel(condition),
        })}</a>`;
    })
    .join(" ");
}

/**
 * The card section of buttons for an attack's or system's effects: per target, apply what the text
 * says it inflicts, or roll the save it calls for. Empty when the text asks for nothing we can do.
 *
 * - `onHit` applies to targets that were hit, `onCrit` to those critically hit (on top of `onHit`).
 * - `always` applies to every target, hit or not.
 * - With no hit results (a system), every target gets `always`.
 */
export function effectActionsHtml(args: {
  source: LancerActor;
  hitResults?: LancerFlowState.HitResult[];
  targets?: Token[];
  onHit?: string[];
  onCrit?: string[];
  always?: string[];
  targetOnly?: boolean;
  /** The weapon's KNOCKBACK tag: on a hit */
  knockback?: number | null;
}): string {
  const parse = (texts?: string[]) => (texts ?? []).flatMap(t => parseEffectText(t, { targetOnly: args.targetOnly }));
  const onHit = parse(args.onHit);
  if (args.knockback && args.knockback > 0) {
    const distance = args.knockback;
    // Already spelled out in the text ("knocked back 2"): once is enough
    if (!onHit.some(e => e.move?.kind === "knockback" && e.move.distance === distance)) {
      onHit.unshift({
        statuses: [],
        untilNextTurnEnd: false,
        move: { kind: "knockback", distance, anyDirection: false },
      });
    }
  }
  const onCrit = parse(args.onCrit);
  const always = parse(args.always);
  if (!onHit.length && !onCrit.length && !always.length) return "";

  const rows: string[] = [];
  const entries = args.hitResults?.length
    ? args.hitResults.map(hr => ({ token: hr.target, hit: hr.hit || hr.crit, crit: hr.crit }))
    : (args.targets ?? []).map(token => ({ token, hit: true, crit: false }));
  for (const { token, hit, crit } of entries) {
    if (!token?.actor) continue;
    const effects = [...always, ...(hit ? onHit : []), ...(crit ? onCrit : [])];
    const buttons = buttonsFor(args.source, token, effects);
    if (buttons) rows.push(`<li class="lancer-effect-target"><b>${token.name}</b> ${buttons}</li>`);
  }
  if (!rows.length) return "";
  return `<div class="card clipped lancer-effect-actions">
    <div class="lancer-mini-header">${game.i18n.localize("lancer.effectActions.title")}</div>
    <ul class="lancer-effect-targets">${rows.join("")}</ul>
  </div>`;
}

/** The effect texts of an NPC feature or mech weapon/system, by when they apply. */
export function itemEffectTexts(item: LancerItem | null | undefined): {
  onHit: string[];
  onCrit: string[];
  effect: string[];
} {
  const sys = (item?.system ?? {}) as { on_hit?: string; on_crit?: string; effect?: string };
  return {
    onHit: sys.on_hit ? [sys.on_hit] : [],
    onCrit: sys.on_crit ? [sys.on_crit] : [],
    effect: sys.effect ? [sys.effect] : [],
  };
}

// ===== Handlers =====

const strings = (a: unknown): string[] => (Array.isArray(a) ? a.filter((s): s is string => typeof s === "string") : []);

function parseCondition(raw: unknown): EffectCondition | null {
  try {
    const c = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(c?.statuses)) return null;
    const condition: EffectCondition = { statuses: strings(c.statuses), untilNextTurnEnd: !!c.untilNextTurnEnd };
    if (typeof c.custom?.id === "string") {
      condition.custom = {
        id: c.custom.id,
        ...(typeof c.custom.source === "string" ? { source: c.custom.source } : {}),
      };
    }
    if (Array.isArray(c.damage)) {
      const damage = c.damage
        .filter((d: any) => typeof d?.formula === "string" && typeof d?.type === "string")
        .filter((d: any) => /^[\dd+\s]+$/i.test(d.formula))
        .map((d: any) => ({ formula: d.formula, type: d.type }));
      if (damage.length) condition.damage = damage;
    }
    if (c.move && typeof c.move.kind === "string" && Number(c.move.distance) > 0) {
      condition.move = { kind: c.move.kind, distance: Number(c.move.distance), anyDirection: !!c.move.anyDirection };
      if (typeof c.moveTarget === "string") condition.moveTarget = c.moveTarget;
      if (typeof c.moveOrigin === "string") condition.moveOrigin = c.moveOrigin;
    }
    if (typeof c.grappledBy === "string") condition.grappledBy = c.grappledBy;
    if (c.whileGrappled) condition.whileGrappled = true;
    const a = c.ifAlready;
    if (a && typeof a.status === "string") {
      condition.ifAlready = {
        status: a.status,
        statuses: strings(a.statuses),
        untilNextTurnEnd: !!a.untilNextTurnEnd,
        ...(typeof a.oncePerScene === "string" ? { oncePerScene: a.oncePerScene.replace(/\W/g, "") } : {}),
      };
    }
    return condition;
  } catch {
    return null;
  }
}

/** Flag on a target's token: once-per-scene effects used on it, by key, and in which scene/combat. */
const ONCE_FLAG = "oncePerScene";

/** What a "1/scene" use is tracked against: the scene's active combat, or the scene itself. */
function sceneMarker(scene: Scene | null | undefined): string {
  const combat = game.combats?.find(c => (c as any).active && (c as any).scene?.id === scene?.id);
  return combat?.id ?? scene?.id ?? "";
}

/**
 * Apply what a card inflicts. With `ifAlready`, a target that already has its status gets that
 * instead, and a once-per-scene one only the first time this scene (tracked on `token`).
 */
export async function applyEffectCondition(
  actor: LancerActor,
  condition: EffectCondition,
  token?: TokenDocument | null
): Promise<void> {
  const already = condition.ifAlready;
  if (already && actor.statuses.has(already.status)) {
    if (already.oncePerScene && token) {
      const path = `${ONCE_FLAG}.${already.oncePerScene}`;
      const marker = sceneMarker(token.parent as Scene);
      if ((token as any).getFlag(game.system.id, path) === marker) {
        ui.notifications?.warn(game.i18n.format("lancer.effectActions.oncePerSceneUsed", { name: token.name ?? "" }));
        return;
      }
      await (token as any).setFlag(game.system.id, path, marker);
    }
    for (const status of already.statuses) {
      await applyTableCondition(actor, { status, untilNextTurnEnd: already.untilNextTurnEnd });
    }
    return;
  }
  for (const status of condition.statuses) {
    await applyStatus(actor, status, condition.untilNextTurnEnd);
  }
  if (condition.custom) await CUSTOM_CONDITIONS.get(condition.custom.id)?.apply(actor, condition.custom.source);
  if (condition.damage?.length) await applyFailDamage(actor, condition.damage);
  if (condition.whileGrappled) {
    const others = condition.statuses.filter(s => s !== "grappled");
    await actor.setFlag(game.system.id as any, WHILE_GRAPPLED_FLAG as any, others as any);
  }
  if (condition.grappledBy) {
    const grappler = (await fromUuid(condition.grappledBy)) as LancerActor | null;
    if (grappler?.isOwner && !grappler.statuses.has("grappled")) {
      await applyStatus(grappler, "grappled", false);
    }
  }
}

/**
 * Put a status on an actor. Grappled is only a status icon in some icon sets: without one, it's a
 * plain effect that carries the status, so it still shows and can be checked and removed.
 */
async function applyStatus(actor: LancerActor, status: string, untilNextTurnEnd: boolean): Promise<void> {
  if ((CONFIG.statusEffects as any[]).some(e => e.id === status)) {
    await applyTableCondition(actor, { status, untilNextTurnEnd });
    return;
  }
  if (actor.statuses.has(status)) return;
  await actor.createEmbeddedDocuments("ActiveEffect", [
    { name: statusLabel(status), img: "icons/svg/net.svg", statuses: [status] } as any,
  ]);
}

/** Actor flag: statuses that last only while it stays Grappled ("Jammed until no longer grappled"). */
const WHILE_GRAPPLED_FLAG = "whileGrappled";

/** When a character stops being Grappled, what was meant to last as long as the grapple ends too. */
export async function endWhileGrappled(actor: LancerActor): Promise<void> {
  const statuses = actor.getFlag(game.system.id as any, WHILE_GRAPPLED_FLAG as any) as string[] | undefined;
  if (!statuses || actor.statuses.has("grappled")) return;
  for (const status of statuses) {
    if (actor.statuses.has(status)) await actor.toggleStatusEffect(status, { active: false } as any);
  }
  await actor.unsetFlag(game.system.id as any, WHILE_GRAPPLED_FLAG as any);
}

/** Roll and deal a failed save's damage (armor and the like apply as usual). */
async function applyFailDamage(actor: LancerActor, damage: { formula: string; type: string }[]): Promise<void> {
  const totals: Record<string, number> = { Kinetic: 0, Energy: 0, Explosive: 0, Burn: 0, Heat: 0, Variable: 0 };
  for (const d of damage) {
    if (!(d.type in totals)) continue;
    const roll = await new Roll(d.formula).evaluate();
    totals[d.type] += roll.total ?? 0;
  }
  await (actor as any).damageCalc(totals, {});
}

interface ConditionRequest extends CardRequest {
  condition: EffectCondition;
}

/**
 * Apply a card's condition to a target. Whoever doesn't own the target (a player hitting an NPC)
 * asks the active GM, who checks the card is theirs.
 */
export async function requestApplyCondition(element: HTMLElement): Promise<void> {
  const tokenUuid = element.dataset.targetUuid ?? "";
  const condition = parseCondition(element.dataset.condition);
  const token = fromUuidSync(tokenUuid) as TokenDocument | null;
  const actor = token?.actor as LancerActor | null;
  if (!condition || !actor) return;
  if (actor.isOwner) {
    await applyEffectCondition(actor, condition, token);
    return;
  }
  if (!game.users?.activeGM) {
    ui.notifications?.error(game.i18n.localize("lancer.deploy.noGM"));
    return;
  }
  const request: ConditionRequest = { tokenUuid, condition, messageId: cardMessageId(element), userId: game.user!.id! };
  game.socket?.emit(`system.${game.system.id}`, { action: "applyCondition", data: request });
}

/** Socket handler: the active GM applies a condition from a card the requesting user posted. */
export async function handleApplyCondition(request: ConditionRequest): Promise<void> {
  if (!game.users?.activeGM?.isSelf) return;
  if (!cardRequestAllowed(request, "applyCondition")) return;
  const token = (await fromUuid(request.tokenUuid)) as TokenDocument | null;
  const actor = token?.actor as LancerActor | null;
  const condition = parseCondition(request.condition);
  if (!actor || !condition) return;
  await applyEffectCondition(actor, condition, token);
}

/** A save a card asks a target to make. */
export async function beginEffectSave(element: HTMLElement, actor: LancerActor): Promise<boolean> {
  const stat = (element.dataset.checkType ?? "hull") as SaveStat;
  const target = Number(element.dataset.saveTarget) || 10;
  const condition = parseCondition(element.dataset.condition) ?? { statuses: [], untilNextTurnEnd: false };
  const flow = new StatRollFlow(actor, {
    path: STAT_PATH[stat] ?? STAT_PATH.hull,
    title: game.i18n.format("lancer.mines.saveTitle", { stat: game.i18n.localize(`lancer.mines.stat.${stat}`) }),
    save: { target, fail: condition },
  });
  return flow.begin();
}

/** Once a card's save is rolled: on a failure, apply what it inflicts. Returns the card's text. */
export async function resolveEffectSave(
  actor: LancerActor,
  save: { target: number; fail?: EffectCondition; success?: boolean },
  total: number
): Promise<string> {
  const success = total >= save.target;
  save.success = success;
  const failed = !success && !!save.fail && inflicts(save.fail);
  if (failed) await applyEffectCondition(actor, save.fail!);
  let text = game.i18n.format(success ? "lancer.mines.saved" : "lancer.mines.failed", { target: String(save.target) });
  if (failed) text += " " + conditionLabel(save.fail!) + ".";
  // The move still needs a place picked: a button on the result
  if (failed && save.fail!.move && save.fail!.moveTarget) {
    const token = (uuid: string) => ({ document: { uuid } }) as unknown as Token;
    const origin = save.fail!.moveOrigin ? token(save.fail!.moveOrigin) : null;
    text += " " + forcedMoveButton(token(save.fail!.moveTarget), origin, save.fail!.move);
  }
  if (success && isGrunt(actor)) text += " " + game.i18n.localize("lancer.effectActions.gruntSaved");
  return text;
}
