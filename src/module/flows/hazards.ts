import { AppliedDamage } from "../actor/damage-calc";
import type { LancerActor } from "../actor/lancer-actor";
import { LANCER } from "../config";
import { DamageType } from "../enums";
import { Damage } from "../models/bits/damage";
import { buttonsFor, registerCustomCondition } from "./effect-actions";
import { isCharacter, tokenDistance } from "./mines";

import fields = foundry.data.fields;

const lp = LANCER.log_prefix;

// ===== Hazard regions =====

export const HAZARD_BEHAVIOR = "hazard";
const SAVES = ["agi", "hull", "sys", "eng", "none"] as const;
type HazardSave = (typeof SAVES)[number];

interface HazardData {
  save: HazardSave;
  saveTarget: number;
  damage: string;
  damageType: DamageType;
  ap: boolean;
  text: string;
}

/**
 * An area that hurts whoever is in it at the end of each round (a live reactor arcing, a fire, a
 * storm): each character inside makes the save, or takes the damage. Turn the behavior off to switch
 * the hazard off (a macro can do it when the scene's power dies).
 */
export class HazardRegionBehaviorType extends (foundry.data.regionBehaviors.RegionBehaviorType as any) {
  static LOCALIZATION_PREFIXES = ["lancer.hazard.behavior"];

  static defineSchema() {
    return {
      save: new fields.StringField({
        required: true,
        initial: "agi",
        choices: Object.fromEntries(SAVES.map(s => [s, `lancer.hazard.save.${s}`])),
      }),
      saveTarget: new fields.NumberField({ required: true, integer: true, min: 1, initial: 10 }),
      damage: new fields.StringField({ required: true, blank: true, initial: "2" }),
      damageType: new fields.StringField({
        required: true,
        initial: DamageType.Energy,
        choices: Object.fromEntries(Object.values(DamageType).map(t => [t, t])),
      }),
      ap: new fields.BooleanField({ initial: false }),
      text: new fields.StringField({ required: false, blank: true, initial: "" }),
    };
  }

  static events = {};
}

export function registerHazardBehavior() {
  const config = CONFIG.RegionBehavior as any;
  config.dataModels[HAZARD_BEHAVIOR] = HazardRegionBehaviorType;
  config.typeIcons[HAZARD_BEHAVIOR] = "fas fa-bolt";
  registerCustomCondition("hazard", {
    label: () => game.i18n.localize("lancer.hazard.damageLabel"),
    apply: async (actor, source) => {
      const behavior = source ? (fromUuidSync(source) as any) : null;
      if (behavior) await hurt(actor, behavior.system as HazardData, behavior.parent?.name ?? "");
    },
  });
}

async function hurt(actor: LancerActor, data: HazardData, name: string): Promise<void> {
  if (!data.damage) return;
  const roll = await new Roll(data.damage).evaluate();
  const amount = roll.total ?? 0;
  if (amount <= 0) return;
  await actor.damageCalc(new AppliedDamage([new Damage({ type: data.damageType, val: String(amount) })]), {
    ap: data.ap,
  });
  console.log(`${lp} ${actor.name} took ${amount} ${data.damageType} from ${name}`);
}

/** The enabled hazard behaviors on a scene. */
function hazards(scene: Scene): any[] {
  const out: any[] = [];
  for (const region of (scene as any).regions.contents as RegionDocument[]) {
    for (const behavior of (region as any).behaviors.contents) {
      if (behavior.type === HAZARD_BEHAVIOR && !behavior.disabled) out.push(behavior);
    }
  }
  return out;
}

/** Characters standing in a region, partly counting. */
function tokensIn(region: RegionDocument): TokenDocument[] {
  const scene = region.parent as Scene;
  return (scene.tokens.contents as TokenDocument[]).filter(t => {
    if (!isCharacter(t) || t.hidden) return false;
    const actor = t.actor as LancerActor | null;
    if (!actor || actor.statuses.has(CONFIG.specialStatusEffects.DEFEATED as string)) return false;
    const inside = (region as any).tokens as Set<TokenDocument> | undefined;
    if (inside?.has(t)) return true;
    // A big token can overlap the area without its centre being in it
    const offsets = ((t as any).getOccupiedGridSpaceOffsets?.() ?? []) as { i: number; j: number }[];
    const grid = (scene as any).grid;
    return offsets.some(o => (region as any).testPoint?.({ ...grid.getCenterPoint(o), elevation: t.elevation }));
  });
}

async function runHazard(behavior: any): Promise<void> {
  const region = behavior.parent as RegionDocument;
  const data = behavior.system as HazardData;
  const victims = tokensIn(region);
  if (!victims.length) return;
  const rows: string[] = [];
  for (const token of victims) {
    const actor = token.actor as LancerActor;
    let action = "";
    if (data.save === "none") {
      await hurt(actor, data, region.name ?? "");
      action = game.i18n.format("lancer.hazard.took", { damage: `${data.damage} ${data.damageType}` });
    } else {
      action = buttonsFor(
        null,
        { actor, document: token, name: token.name } as unknown as Token,
        [{ save: data.save, statuses: [], untilNextTurnEnd: false, custom: { id: "hazard", source: behavior.uuid } }],
        { saveTarget: data.saveTarget }
      );
    }
    rows.push(`<li class="lancer-effect-target" data-uuid="${token.uuid}"><b>${token.name}</b> ${action}</li>`);
  }
  const text =
    data.text ||
    (data.save === "none"
      ? game.i18n.format("lancer.hazard.defaultNoSave", { damage: `${data.damage} ${data.damageType}` })
      : game.i18n.format("lancer.hazard.defaultSave", {
          stat: game.i18n.localize(`lancer.mines.stat.${data.save}`),
          damage: `${data.damage} ${data.damageType}`,
        }));
  await ChatMessage.create({
    speaker: { alias: region.name ?? "" } as any,
    content: card(region.name ?? "", `<p>${text}</p><ul class="lancer-effect-targets">${rows.join("")}</ul>`),
  } as any);
}

function card(title: string, body: string): string {
  return `<div class="card clipped-bot" style="margin: 0px;">
    <div class="lancer-header lancer-system medium"><i class="fas fa-bolt i--4 i--light"></i><span>${title}</span></div>
    <div class="card clipped">${body}</div>
  </div>`;
}

// ===== Deployables that act at the end of each round =====

const ROUND_END = /\bend of (each|every|the) round\b/i;

interface RoundAction {
  index: number;
  name: string;
  range: number;
}

/** A deployable's actions that fire on their own at the end of each round, going by their trigger. */
export function roundEndActions(actor: LancerActor | null | undefined): RoundAction[] {
  if (!actor?.is_deployable?.()) return [];
  const actions = ((actor.system as any).actions ?? []) as any[];
  return actions
    .map((a, index) => ({ a, index }))
    .filter(({ a }) => ROUND_END.test(`${a.trigger ?? ""} ${a.frequency ?? ""}`) && (a.damage ?? []).length)
    .map(({ a, index }) => ({
      index,
      name: a.name ?? "",
      range: Number((a.range ?? []).find((r: any) => r.type === "Range")?.val) || 10,
    }));
}

function hostile(a: TokenDocument, b: TokenDocument): boolean {
  const H = CONST.TOKEN_DISPOSITIONS.HOSTILE;
  const F = CONST.TOKEN_DISPOSITIONS.FRIENDLY;
  return (a.disposition === H && b.disposition === F) || (a.disposition === F && b.disposition === H);
}

function nearest(from: TokenDocument, range: number): TokenDocument[] {
  let best = Infinity;
  let out: TokenDocument[] = [];
  for (const t of (from.parent as Scene).tokens.contents as TokenDocument[]) {
    if (t === from || !isCharacter(t) || t.hidden || !hostile(from, t)) continue;
    const a = t.actor as LancerActor | null;
    if (!a || a.statuses.has(CONFIG.specialStatusEffects.DEFEATED as string)) continue;
    const d = tokenDistance(from, t);
    if (d > range) continue;
    if (d < best) {
      best = d;
      out = [t];
    } else if (d === best) out.push(t);
  }
  return out;
}

/** The GM's card for every working deployable with an end-of-round attack: a button per nearest target. */
async function postRoundEndAttacks(scene: Scene): Promise<void> {
  const rows: string[] = [];
  for (const token of scene.tokens.contents as TokenDocument[]) {
    const actor = token.actor as LancerActor | null;
    if (!actor || token.hidden) continue;
    if (actor.statuses.has(CONFIG.specialStatusEffects.DEFEATED as string)) continue;
    if (Number((actor.system as any).hp?.value) <= 0) continue;
    for (const action of roundEndActions(actor)) {
      const targets = nearest(token, action.range);
      const buttons = targets.length
        ? targets
            .map(
              t => `<a class="flow-button lancer-button" data-flow-type="turretAttack" data-token-uuid="${token.uuid}"
                data-target-uuid="${t.uuid}" data-action-index="${action.index}">
                <i class="cci cci-reticule i--3"></i> ${game.i18n.format("lancer.npcFeatures.turret.attackTarget", {
                  name: t.name ?? "",
                })}</a>`
            )
            .join(" ")
        : `<i>${game.i18n.format("lancer.npcFeatures.turret.noTarget", { range: String(action.range) })}</i>`;
      rows.push(`<li data-uuid="${token.uuid}"><b>${token.name}</b> (${action.name}) ${buttons}</li>`);
    }
  }
  if (!rows.length) return;
  await ChatMessage.create({
    speaker: { alias: game.i18n.localize("lancer.hazard.roundEndTitle") } as any,
    content: card(
      game.i18n.localize("lancer.hazard.roundEndTitle"),
      `<p>${game.i18n.localize("lancer.hazard.roundEndNote")}</p><ul class="lancer-effect-targets">${rows.join("")}</ul>`
    ),
    whisper: ChatMessage.getWhisperRecipients("GM").map(u => u.id!),
  } as any);
}

/** End of a round (active GM): hazards go off, and deployables with an end-of-round attack get a card. */
export async function hazardsRoundEnd(scene: Scene | null | undefined): Promise<void> {
  if (!game.users?.activeGM?.isSelf || !scene) return;
  try {
    for (const behavior of hazards(scene)) await runHazard(behavior);
    await postRoundEndAttacks(scene);
  } catch (e) {
    console.error(`${lp} End of round hazards failed`, e);
  }
}
