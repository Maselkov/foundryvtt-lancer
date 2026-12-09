// Import TypeScript modules
import { LANCER } from "../config";
import { LancerActor } from "../actor/lancer-actor";
import { LancerFlowState } from "./interfaces";
import { ActivationFlow } from "./activation";
import type { FlowState } from "./flow";
import { LancerItem } from "../item/lancer-item";

const lp = LANCER.log_prefix;

export function registerCoreActiveSteps(flowSteps: Map<string, any>) {
  flowSteps.set("checkCorePower", checkCorePower);
  flowSteps.set("consumeCorePower", consumeCorePower);
  flowSteps.set("applyCorePowerEffect", applyCorePowerEffect);
}

/** Flag on the effect a core power leaves on the mech for the rest of the scene. */
export const CORE_POWER_FLAG = "corePower";

/** Core powers whose lasting effect is automated: the core system's name, and the effect's id. */
const SCENE_CORE_POWERS: Record<string, string> = {
  // Everest: "For the rest of this scene, you gain +1 Accuracy on all attacks, checks, and saves;
  // additionally, 1/turn, you can Boost as a free action."
  "hyperspec fuel injector": "hyperspec",
  // Emperor: "For the rest of this scene, any mech targeted by an attack using the Marathon Arc Bow
  // releases a bolt of lightning" (the bolts are buttons on the Arc Bow's attack card)
  "darian regalia": "xerxes",
};

/**
 * A core power that lasts the rest of the scene leaves an effect on the mech (shown on its token and
 * in its effects), removed when combat ends.
 */
export async function applyCorePowerEffect(state: FlowState<LancerFlowState.ActionUseData>) {
  const item = state.item;
  if (!state.actor?.is_mech() || !item?.is_frame()) return true;
  const core = item.system.core_system;
  const id = SCENE_CORE_POWERS[(core.name ?? "").trim().toLowerCase()];
  if (!id) return true;
  const existing = state.actor.effects.filter((e: any) => e.getFlag(game.system.id, CORE_POWER_FLAG) === id);
  if (existing.length) return true;
  await state.actor.createEmbeddedDocuments("ActiveEffect", [
    {
      name: core.active_name || core.name,
      img: item.img,
      description: core.active_effect,
      showIcon: (CONST as any).ACTIVE_EFFECT_SHOW_ICON?.ALWAYS ?? 2,
      flags: { [game.system.id]: { [CORE_POWER_FLAG]: id } },
    } as any,
  ]);
  return true;
}

/** Core power effects last the scene: drop them when combat ends. */
export function registerCorePowerHooks() {
  Hooks.on("deleteCombat", (combat: Combat) => {
    if (!game.users?.activeGM?.isSelf) return;
    for (const combatant of combat.combatants.contents) {
      const actor = combatant.actor as LancerActor | null;
      const ids = (actor?.effects.contents ?? [])
        .filter((e: any) => e.getFlag(game.system.id, CORE_POWER_FLAG))
        .map(e => e.id!);
      if (actor && ids.length) actor.deleteEmbeddedDocuments("ActiveEffect", ids);
    }
  });
}

export class CoreActiveFlow extends ActivationFlow {
  // Same as ActivationFlow, except:
  //  - Add "checkCorePower" after "checkItemCharged"
  //  - Add "consumeCorePower" before "printActionUseCard"
  static steps = [
    "initActivationData",
    "checkItemDestroyed",
    "checkItemLimited",
    "checkItemCharged",
    "checkCorePower",
    "applySelfHeat",
    "updateItemAfterAction",
    "consumeCorePower",
    "applyCorePowerEffect",
    // TODO: deduct action from actor's action tracker
    "printActionUseCard",
  ];

  constructor(uuid: string | LancerItem | LancerActor, data?: Partial<LancerFlowState.ActionUseData>) {
    super(uuid, data);
  }
}

export async function checkCorePower(state: FlowState<LancerFlowState.ActionUseData>) {
  if (!state.actor || !state.actor.is_mech()) throw new TypeError(`Cannot consume core power on a non-mech!`);
  if (state.actor.system.core_energy == 0) {
    ui.notifications!.warn(`No core power remaining on this frame!`);
    return false;
  }
  return true;
}

export async function consumeCorePower(state: FlowState<LancerFlowState.ActionUseData>) {
  if (!state.actor || !state.actor.is_mech()) throw new TypeError(`Cannot consume core power on a non-mech!`);
  state.actor.update({ "system.core_energy": 0 });
  console.log(`${lp} Automatically consumed core power for ${state.actor.system.lid}`);
  return true;
}
