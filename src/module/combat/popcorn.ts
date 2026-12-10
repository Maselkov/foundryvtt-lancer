/**
 * Popcorn turn prompts. Lancer alternates between hostile and allied characters, and the allied
 * character who acted last nominates the next allied character. Players forget to take their turn
 * and forget to end it, so this:
 *
 * - asks the last allied character's owner to nominate the next allied character once a hostile
 *   turn ends, or straight away when no hostile can still act,
 * - lets every eligible player claim the turn when nobody can nominate (start of a round, the
 *   nominator is offline, the first allied turn after the hostiles opened),
 * - shows the acting character's owner a panel with an End Turn button and the action tracker,
 * - forwards a player's out-of-turn activation click to the GM to approve.
 *
 * The prompt lives in a Combat flag that only the active GM writes, so every client draws the same
 * thing and a reload keeps it. Players send their picks to the active GM over the system socket,
 * which also keeps two simultaneous claims from both going through.
 */
import { LANCER } from "../config";
import type { LancerActor } from "../actor/lancer-actor";
import { type ActionType, actionIcon, getActions, toggleAction } from "../apps/action/actor-actions";
import type { LancerCombat, LancerCombatant } from "./lancer-combat";

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

export interface PopcornState {
  /** The allied combatant who acted most recently this round, who nominates the next one */
  lastAlly: string | null;
  /** What the allied side is being asked to do while nobody is acting */
  prompt: "nominate" | "claim" | null;
  /** The combatant whose owner nominates, when prompt is "nominate" */
  nominator: string | null;
}

declare module "fvtt-types/configuration" {
  interface FlagConfig {
    Combat: {
      lancer: {
        popcorn?: PopcornState;
      };
    };
  }
}

type PopcornRequest = {
  kind: "nominate" | "claim" | "request";
  combatId: string;
  combatantId: string;
  userId: string;
};

export function popcornEnabled(): boolean {
  return !!game.settings.get(game.system.id, LANCER.setting_popcorn);
}

export const isAlly = (c: LancerCombatant) => c.disposition > 0;
export const isHostile = (c: LancerCombatant) => c.disposition < 0;
export const canAct = (c: LancerCombatant) => (c.activations?.value ?? 0) > 0 && !c.isDefeated;

export function popcornState(combat: LancerCombat): PopcornState {
  const flag = (combat.getFlag("lancer", "popcorn") ?? {}) as Partial<PopcornState>;
  return { lastAlly: flag.lastAlly ?? null, prompt: flag.prompt ?? null, nominator: flag.nominator ?? null };
}

/** Allied combatants who still have an activation this round, in tracker order */
export function allyCandidates(combat: LancerCombat): LancerCombatant[] {
  return (combat.turns as LancerCombatant[]).filter(c => isAlly(c) && canAct(c));
}

function activePlayerOwners(c: LancerCombatant): User.Implementation[] {
  return game.users?.filter(u => u.active && !u.isGM && c.testUserPermission(u, "OWNER")) ?? [];
}

/** Is this user one of the players who own the combatant? */
function isPlayerOwner(c: LancerCombatant, user = game.user!): boolean {
  return !user.isGM && c.testUserPermission(user, "OWNER");
}

/**
 * Work out what the allied side should be asked after a turn change. Runs on the active GM, after
 * the turn's start and end events.
 * @param options - The update options of the change; `lancerPopcorn: "undo"` marks an undone turn
 */
export async function onPopcornTurnChange(
  combat: LancerCombat,
  previous: Combat.HistoryData,
  current: Combat.HistoryData,
  options: { lancerPopcorn?: string } = {}
): Promise<void> {
  if (!game.user?.isActiveGM || !popcornEnabled() || !combat.started) return;
  const state = popcornState(combat);
  const prior = previous.combatantId ? (combat.combatants.get(previous.combatantId) as LancerCombatant) : undefined;
  const next = current.combatantId ? (combat.combatants.get(current.combatantId) as LancerCombatant) : undefined;
  const prevRound = previous.round ?? 0;
  const round = current.round ?? 0;
  const newRound = round > prevRound;

  let lastAlly = state.lastAlly;
  let prompt: PopcornState["prompt"] = null;
  let nominator: string | null = null;
  let autoActivate: string | null = null;

  if (options.lancerPopcorn === "undo" || round < prevRound) {
    // An undone turn or a rewound round: let the GM pick again rather than prompt off stale state
    if (round < prevRound) lastAlly = null;
  } else {
    // Nothing started or stopped acting (the turn list was rebuilt): keep whatever is pending
    if (!prior && !next && !newRound) return;
    if (newRound) lastAlly = null;
    else if (prior && isAlly(prior) && prior !== next) lastAlly = prior.id!;

    if (!next) {
      const allies = allyCandidates(combat);
      const hostilesLeft = (combat.combatants.contents as LancerCombatant[]).some(c => isHostile(c) && canAct(c));
      const nom = lastAlly ? (combat.combatants.get(lastAlly) as LancerCombatant | undefined) : undefined;
      if (!allies.length) {
        // The allied side is done; the GM runs whatever is left
      } else if (newRound) {
        prompt = "claim";
      } else if (prior && isAlly(prior) && hostilesLeft) {
        // A hostile acts next, chosen by the GM
      } else if (!nom) {
        prompt = "claim";
      } else if (allies.length === 1) {
        autoActivate = allies[0].id!;
      } else if (nom.hasPlayerOwner && !activePlayerOwners(nom).length) {
        // The nominator's player is offline
        prompt = "claim";
      } else {
        prompt = "nominate";
        nominator = nom.id!;
      }
    }
  }

  const nextState: PopcornState = { lastAlly, prompt, nominator };
  if (!foundry.utils.objectsEqual(state as any, nextState as any)) {
    await combat.setFlag("lancer", "popcorn", nextState);
  }
  if (autoActivate) await combat.activateCombatant(autoActivate, true);
}

/* -------------------------------------------- */
/*  Requests from players, handled by the GM    */
/* -------------------------------------------- */

let gmQueue: Promise<unknown> = Promise.resolve();
const pendingRequests = new Set<string>();

/** Socket entry point: queue picks so two players claiming at once can't both get the turn */
export function handlePopcornSocket(data: PopcornRequest): void {
  if (!game.user?.isActiveGM) return;
  if (data.kind === "request") {
    void handleTurnRequest(data);
    return;
  }
  gmQueue = gmQueue
    .then(() => handlePick(data))
    .catch(e => console.error(`${LANCER.log_prefix} Popcorn pick failed`, e));
}

async function handlePick({ kind, combatId, combatantId, userId }: PopcornRequest): Promise<void> {
  const combat = game.combats?.get(combatId) as LancerCombat | undefined;
  const user = game.users?.get(userId);
  const chosen = combat?.combatants.get(combatantId) as LancerCombatant | undefined;
  if (!combat || !user || !chosen || combat.turn !== null) return;
  if (!isAlly(chosen) || !canAct(chosen)) return;
  const state = popcornState(combat);
  if (kind === "nominate") {
    const nom = state.nominator ? (combat.combatants.get(state.nominator) as LancerCombatant) : undefined;
    if (state.prompt !== "nominate" || !nom) return;
    if (!user.isGM && !nom.testUserPermission(user, "OWNER")) return;
  } else if (kind === "claim") {
    if (!user.isGM && !chosen.testUserPermission(user, "OWNER")) return;
  } else return;
  await combat.activateCombatant(chosen.id!, true);
}

/** A player tried to activate while someone else is acting: ask the GM */
async function handleTurnRequest({ combatId, combatantId, userId }: PopcornRequest): Promise<void> {
  const combat = game.combats?.get(combatId) as LancerCombat | undefined;
  const user = game.users?.get(userId);
  const c = combat?.combatants.get(combatantId) as LancerCombatant | undefined;
  if (!combat || !user || !c || !c.testUserPermission(user, "OWNER") || !canAct(c)) return;
  const key = `${combatId}.${combatantId}`;
  if (pendingRequests.has(key)) return;
  pendingRequests.add(key);
  try {
    const approved = await foundry.applications.api.DialogV2.confirm({
      window: { title: "lancer.popcorn.request.title" },
      content: `<p>${game.i18n!.format("lancer.popcorn.request.content", {
        user: foundry.utils.escapeHTML(user.name ?? ""),
        name: foundry.utils.escapeHTML(c.name ?? ""),
      })}</p>`,
      modal: false,
    } as any);
    if (approved && canAct(c) && combat.combatants.has(c.id!)) await combat.activateCombatant(c.id!, true);
  } finally {
    pendingRequests.delete(key);
  }
}

/** Send a pick to the active GM, or act directly when this user is a GM */
async function sendPick(kind: PopcornRequest["kind"], combat: LancerCombat, combatantId: string): Promise<void> {
  const data: PopcornRequest = { kind, combatId: combat.id!, combatantId, userId: game.user!.id! };
  if (game.user!.isGM) {
    if (kind === "request") return void combat.activateCombatant(combatantId, true);
    return handlePick(data);
  }
  if (!game.users?.activeGM) {
    // Without a GM a player may still start their own turn while nobody acts
    if (kind === "claim" && combat.turn === null) return void combat.activateCombatant(combatantId);
    ui.notifications?.warn("lancer.popcorn.noGM", { localize: true });
    return;
  }
  game.socket!.emit(`system.${game.system.id}`, { action: "popcorn", data });
  if (kind === "request") ui.notifications?.info("lancer.popcorn.request.sent", { localize: true });
}

/* -------------------------------------------- */
/*  HUD                                         */
/* -------------------------------------------- */

type Choice = { id: string; name: string; img: string };

interface PopcornContext {
  mode: "turn" | "choose" | null;
  key: string;
  forMe: boolean;
  title?: string;
  hint?: string;
  choices?: Choice[];
  choiceAction?: "nominate" | "claim";
  turn?: Choice & { actions: { type: ActionType; icon: string; on: boolean; label: string }[] | null };
  spent?: boolean;
  canToggle?: boolean;
}

const choiceOf = (c: LancerCombatant): Choice => ({
  id: c.id!,
  name: c.name ?? "",
  img: c.token?.texture?.src || c.img || c.actor?.img || "icons/svg/mystery-man.svg",
});

const ACTION_LABELS: Record<string, string> = {
  protocol: "Protocol",
  move: "Standard Move",
  full: "Full Action",
  quick: "Quick Action",
  reaction: "Reaction",
};

/**
 * A frameless banner above the hotbar. It shows the acting character's owner their turn
 * panel, and asks the allied side to nominate or claim the next turn.
 */
export class PopcornHud extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "lancer-popcorn",
    tag: "section",
    classes: ["lancer-popcorn"],
    window: { frame: false, positioned: false },
    actions: {
      endTurn: PopcornHud.#onEndTurn,
      nominate: PopcornHud.#onChoose,
      claim: PopcornHud.#onChoose,
      toggleAction: PopcornHud.#onToggleAction,
    },
  };

  static PARTS = {
    main: { template: "systems/lancer/templates/combat/popcorn-hud.hbs" },
  };

  #lastKey = "";

  get combat(): LancerCombat | null {
    return (game.combat as LancerCombat | null) ?? null;
  }

  /** Sit just above the hotbar, where players look and notifications don't cover it */
  protected _insertElement(element: HTMLElement): void {
    const hotbar = document.getElementById("hotbar");
    if (hotbar?.parentElement) hotbar.before(element);
    else document.body.append(element);
  }

  async _prepareContext(_options: any): Promise<any> {
    const empty: PopcornContext = { mode: null, key: "", forMe: false };
    const combat = this.combat;
    if (!popcornEnabled() || !combat?.started) return empty;
    const user = game.user!;
    const current = combat.combatant as LancerCombatant | null | undefined;

    if (current) {
      const mine = isPlayerOwner(current) || (user.isGM && !activePlayerOwners(current).length);
      if (!mine) return empty;
      const actor = current.actor as LancerActor | null;
      const tracked = actor ? getActions(actor) : null;
      const actions = tracked
        ? (["protocol", "move", "full", "quick", "reaction"] as ActionType[]).map(type => ({
            type,
            icon: actionIcon(type),
            on: !!tracked[type],
            label: ACTION_LABELS[type],
          }))
        : null;
      return {
        mode: "turn",
        key: `turn.${combat.id}.${combat.round}.${current.id}`,
        forMe: !user.isGM,
        turn: { ...choiceOf(current), actions },
        spent: !!tracked && !tracked.full && !tracked.quick,
        canToggle: user.isGM || !!game.settings.get(game.system.id, LANCER.setting_actionTracker).allowPlayers,
      };
    }

    const state = popcornState(combat);
    const allies = allyCandidates(combat);
    if (!state.prompt || !allies.length) return empty;
    const nom = state.nominator ? (combat.combatants.get(state.nominator) as LancerCombatant | undefined) : undefined;
    // The nominating player left mid-prompt: let anyone on the allied side take the turn
    const prompt =
      state.prompt === "nominate" && nom?.hasPlayerOwner && !activePlayerOwners(nom).length ? "claim" : state.prompt;
    const key = `${prompt}.${combat.id}.${combat.round}.${state.nominator}.${state.lastAlly}`;

    if (prompt === "nominate") {
      if (!nom) return empty;
      const mine = isPlayerOwner(nom);
      if (!mine && !user.isGM) return empty;
      const owners = activePlayerOwners(nom);
      const name = nom.name ?? "";
      let hint: string;
      if (mine) hint = game.i18n!.format("lancer.popcorn.nominate.hint", { name });
      else if (owners.length)
        hint = game.i18n!.format("lancer.popcorn.nominate.gmWaiting", {
          user: owners.map(u => u.name).join(", "),
          name,
        });
      else hint = game.i18n!.format("lancer.popcorn.nominate.gmHint", { name });
      return {
        mode: "choose",
        key,
        forMe: mine,
        title: game.i18n!.localize("lancer.popcorn.nominate.title"),
        hint,
        choices: allies.map(choiceOf),
        choiceAction: "nominate",
      };
    }

    // Claim: players see their own characters, the GM sees everyone
    const choices = user.isGM ? allies : allies.filter(c => isPlayerOwner(c));
    if (!choices.length) return empty;
    return {
      mode: "choose",
      key,
      forMe: !user.isGM,
      title: game.i18n!.localize("lancer.popcorn.claim.title"),
      hint: game.i18n!.localize(user.isGM ? "lancer.popcorn.claim.gmHint" : "lancer.popcorn.claim.hint"),
      choices: choices.map(choiceOf),
      choiceAction: "claim",
    };
  }

  async _onRender(context: any, options: any): Promise<void> {
    await super._onRender(context, options);
    const ctx = context as PopcornContext;
    this.element.classList.toggle("is-empty", !ctx.mode);
    if (ctx.key === this.#lastKey) return;
    this.#lastKey = ctx.key;
    if (!ctx.mode || !ctx.forMe) return;
    // Something new for this player: get their attention
    void foundry.audio.AudioHelper.play({
      src: CONFIG.sounds.notification,
      volume: 0.8,
      autoplay: true,
      loop: false,
    } as any);
    if (ctx.mode === "turn") this.#focusToken();
  }

  /** Pan to the acting character's token and select it, so the action tracker shows it */
  #focusToken() {
    const token = (this.combat?.combatant as LancerCombatant | undefined)?.token?.object;
    if (!token || !canvas?.ready || token.scene !== canvas.scene) return;
    if (token.isOwner) token.control({ releaseOthers: true });
    void canvas.animatePan({ x: token.center.x, y: token.center.y, duration: 500 } as any);
  }

  static async #onEndTurn(this: PopcornHud) {
    const combat = this.combat;
    const id = combat?.combatant?.id;
    if (combat && id) await combat.deactivateCombatant(id);
  }

  static async #onChoose(this: PopcornHud, _ev: Event, target: HTMLElement) {
    const combat = this.combat;
    const id = target.dataset.combatantId;
    const kind = target.dataset.action as "nominate" | "claim";
    if (!combat || !id) return;
    // Stop a double click from sending the pick twice
    this.element.querySelectorAll<HTMLButtonElement>("button").forEach(b => (b.disabled = true));
    await sendPick(kind, combat, id);
  }

  static async #onToggleAction(this: PopcornHud, _ev: Event, target: HTMLElement) {
    const actor = this.combat?.combatant?.actor as LancerActor | undefined;
    const type = target.dataset.type as ActionType | undefined;
    if (!actor || !type) return;
    const allowed = game.user!.isGM || game.settings.get(game.system.id, LANCER.setting_actionTracker).allowPlayers;
    if (allowed && actor.isOwner) await toggleAction(actor, type);
  }
}

let hud: PopcornHud | null = null;

const renderHud = foundry.utils.debounce(() => {
  if (!hud) return;
  void hud.render({ force: true });
}, 50);

export function renderPopcornHud() {
  renderHud();
}

/** Register the HUD's hooks. Call during init. */
export function registerPopcorn() {
  Hooks.once("ready", () => {
    hud = new PopcornHud();
    renderHud();
  });
  for (const hook of [
    "updateCombat",
    "createCombat",
    "deleteCombat",
    "combatStart",
    "updateCombatant",
    "createCombatant",
    "deleteCombatant",
    "userConnected",
    "canvasReady",
  ] as const) {
    Hooks.on(hook as any, renderHud);
  }
  Hooks.on("updateActor", (actor: Actor.Implementation) => {
    if (game.combat?.combatant?.actor === actor) renderHud();
  });
  // A player clicked to activate while someone else is acting
  Hooks.on("LancerCombatRequestActivate" as any, (combat: LancerCombat, id: string) => {
    const c = combat.combatants.get(id) as LancerCombatant | undefined;
    if (!popcornEnabled() || game.user?.isGM || !c?.isOwner || !canAct(c)) return;
    void sendPick("request", combat, id);
  });
}
