import type { LancerActor } from "../../actor/lancer-actor";

/** An attack the accuracy/difficulty HUD is being opened for, as features see it. */
export interface AttackContext {
  attacker: LancerActor | null;
  target: Token;
  tech: boolean;
  melee: boolean;
}

/** Accuracy or difficulty a feature puts on an attack against one target, and why. */
export interface AutoModifier {
  accuracy?: number;
  difficulty?: number;
  label: string;
}

type ModifierSource = (ctx: AttackContext) => AutoModifier | AutoModifier[] | null;

const SOURCES: ModifierSource[] = [];

/**
 * Register something that adds accuracy or difficulty to attacks on its own (Defense Net, Crush
 * Targeting, Type-3 Projected Shield). The HUD starts each target at the sum; the user can still
 * change it. Kept apart from the HUD so feature modules don't import it (and it doesn't import them).
 */
export function registerAttackModifier(source: ModifierSource) {
  SOURCES.push(source);
}

export function attackModifiers(ctx: AttackContext): AutoModifier[] {
  const out: AutoModifier[] = [];
  for (const source of SOURCES) {
    try {
      const found = source(ctx);
      if (Array.isArray(found)) out.push(...found);
      else if (found) out.push(found);
    } catch (e) {
      console.error("Lancer | attack modifier failed", e);
    }
  }
  return out;
}

/** The accuracy and difficulty a target starts at in the HUD. */
export function startingModifiers(ctx: AttackContext): { accuracy: number; difficulty: number } {
  let accuracy = 0;
  let difficulty = 0;
  for (const m of attackModifiers(ctx)) {
    accuracy += m.accuracy ?? 0;
    difficulty += m.difficulty ?? 0;
  }
  return { accuracy, difficulty };
}
