import type { LancerActor } from "../actor/lancer-actor";
import { registerAttackModifier, type AttackContext, type AutoModifier } from "../apps/acc_diff/auto-modifiers";
import { LANCER } from "../config";
import type { LancerItem } from "../item/lancer-item";
import type { Flow, FlowState, Step } from "./flow";
import type { LancerFlowState } from "./interfaces";

const lp = LANCER.log_prefix;

// ===== Type-3 Projected Shield =====

/** Flag on a Projected Shield effect (kept on the mech that projects it): the uuid of the nominated actor. */
export const PROJECTED_SHIELD_FLAG = "projectedShield";

function isProjectedShield(item: LancerItem | null | undefined): boolean {
  if (!item?.is_mech_system?.()) return false;
  const lid = (item.system as { lid?: string }).lid ?? "";
  if (lid === "ms_type_3_projected_shield") return true;
  return (
    (item.name ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim() === "type 3 projected shield"
  );
}

function nominatedBy(actor: LancerActor): string[] {
  return (actor.effects.contents as ActiveEffect[])
    .map(e => e.getFlag(game.system.id as any, PROJECTED_SHIELD_FLAG as any) as { target?: string } | undefined)
    .filter(f => !!f?.target)
    .map(f => f!.target!);
}

/** Whether `uuid` names `actor`, or the base actor of an unlinked token of it. */
function names(actor: LancerActor | null | undefined, uuid: string): boolean {
  if (!actor) return false;
  if (actor.uuid === uuid || (actor.isToken && (actor.token as any)?.baseActor?.uuid === uuid)) return true;
  // The other way round: `uuid` is an unlinked token of this (world) actor
  const other = fromUuidSync(uuid) as LancerActor | null;
  return !!other?.isToken && (other.token as any)?.baseActor?.uuid === actor.uuid;
}

/**
 * TYPE-3 PROJECTED SHIELD: "Nominate a character within line of sight: all ranged or melee attacks
 * that they make against you or that you make against them gain +2 Difficulty until the start of
 * your next turn." The nomination is an effect on your own mech, so no one else's sheet is touched.
 */
async function projectShield(mech: LancerActor, item: LancerItem): Promise<boolean> {
  const targets = Array.from(game.user?.targets ?? []) as Token[];
  if (targets.length !== 1 || !targets[0].actor) {
    ui.notifications?.warn(game.i18n.localize("lancer.mechSystems.projectedShield.pickOne"));
    return false;
  }
  const target = targets[0];
  await dropProjectedShield(mech);
  await mech.createEmbeddedDocuments("ActiveEffect", [
    {
      name: game.i18n.format("lancer.mechSystems.projectedShield.effect", { name: target.name ?? "" }),
      img: "icons/svg/shield.svg",
      description: (item.system as { effect?: string }).effect ?? "",
      showIcon: (CONST as any).ACTIVE_EFFECT_SHOW_ICON?.ALWAYS ?? 2,
      flags: { [game.system.id]: { [PROJECTED_SHIELD_FLAG]: { target: target.actor!.uuid } } },
    } as any,
  ]);
  return true;
}

async function dropProjectedShield(mech: LancerActor): Promise<void> {
  const ids = (mech.effects.contents as ActiveEffect[])
    .filter(e => e.getFlag(game.system.id as any, PROJECTED_SHIELD_FLAG as any))
    .map(e => e.id!);
  if (ids.length) await mech.deleteEmbeddedDocuments("ActiveEffect", ids);
}

function projectedShieldModifier(ctx: AttackContext): AutoModifier | null {
  if (ctx.tech || !ctx.attacker) return null;
  const target = ctx.target.actor as LancerActor | null;
  if (!target) return null;
  // You attacking the one you nominated, or them attacking you
  const mine = nominatedBy(ctx.attacker).some(uuid => names(target, uuid));
  const theirs = nominatedBy(target).some(uuid => names(ctx.attacker, uuid));
  if (!mine && !theirs) return null;
  const shield = mine ? ctx.attacker : target;
  return {
    difficulty: 2,
    label: game.i18n.format("lancer.mechSystems.projectedShield.modifier", { name: shield.name ?? "" }),
  };
}

registerAttackModifier(projectedShieldModifier);

// ===== Flow steps and hooks =====

/** Activation and system flow step, before the card: do what the system does. False stops the card. */
async function mechSystemUse(state: FlowState<LancerFlowState.ActionUseData | LancerFlowState.SystemUseData>) {
  const item = state.item as LancerItem | null;
  const actor = state.actor;
  if (!item || !actor?.is_mech()) return true;
  if (isProjectedShield(item)) return projectShield(actor, item);
  return true;
}

export function registerMechSystemSteps(flowSteps: Map<string, Step<any, any> | Flow<any>>) {
  flowSteps.set("mechSystemUse", mechSystemUse);
}

/** Start of a mech's turn (active GM): its Projected Shield runs out ("until the start of your next turn"). */
export async function mechSystemsTurnStart(actor: LancerActor): Promise<void> {
  if (!game.users?.activeGM?.isSelf || !actor.is_mech()) return;
  try {
    await dropProjectedShield(actor);
  } catch (e) {
    console.error(`${lp} Mech system turn start failed for ${actor.name}`, e);
  }
}
