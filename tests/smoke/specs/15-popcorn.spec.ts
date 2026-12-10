import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

/**
 * Popcorn turn prompts: the allied character who acted last nominates the next allied character
 * once a hostile turn ends; nobody to nominate means every player may claim the turn; the acting
 * character's owner gets an End Turn panel; an out-of-turn click asks the GM.
 */

const PLAYER = "Popcorn Player";

/** What the popcorn banner shows on a page */
async function hud(page: Page) {
  return page.evaluate(() => {
    const el = document.getElementById("lancer-popcorn");
    if (!el || el.classList.contains("is-empty")) return { shown: false, title: "", choices: [], end: false };
    return {
      shown: true,
      title: el.querySelector(".lancer-popcorn__title")?.textContent?.trim() ?? "",
      choices: [...el.querySelectorAll<HTMLElement>(".lancer-popcorn__choice span")]
        .map(s => s.textContent!.trim())
        .sort(),
      end: !!el.querySelector("[data-action=endTurn]"),
    };
  });
}

/** Wait until the banner on a page matches */
async function expectHud(page: Page, want: Partial<Awaited<ReturnType<typeof hud>>>) {
  await expect.poll(async () => hud(page), { timeout: 15_000 }).toMatchObject(want);
}

async function state(gm: Page) {
  return gm.evaluate(() => {
    const c = (globalThis as any).game.combat;
    return {
      acting: c.combatant?.name ?? null,
      prompt: c.getFlag("lancer", "popcorn")?.prompt ?? null,
      nominator: c.combatants.get(c.getFlag("lancer", "popcorn")?.nominator)?.name ?? null,
    };
  });
}

async function expectState(gm: Page, want: Partial<Awaited<ReturnType<typeof state>>>) {
  await expect.poll(async () => state(gm), { timeout: 15_000 }).toMatchObject(want);
}

/** As the GM, start or end the named combatant's turn */
async function gmAct(gm: Page, name: string, how: "activate" | "deactivate") {
  await gm.evaluate(
    async ([name, how]) => {
      const c = (globalThis as any).game.combat;
      const id = c.combatants.getName(name).id;
      if (how === "activate") await c.activateCombatant(id);
      else await c.deactivateCombatant(id);
    },
    [name, how] as const
  );
}

test("popcorn prompts nominate, claim, end turns and forward requests", async ({ gm, browser, log }) => {
  test.setTimeout(300_000);
  // Weapon FX animations from earlier specs can still be loading their (absent) JB2A assets
  log.allow(/jb2a|Invalid Asset|baseTexture/);
  const sceneId = await gm.evaluate(async player => {
    const g = globalThis as any;
    const user = g.game.users.getName(player) ?? (await g.User.create({ name: player, role: 1 }));
    const own = { default: 0, [user.id]: 3 };
    const actors = await g.Actor.create([
      { name: "Ally A", type: "npc", ownership: own },
      { name: "Ally B", type: "npc", ownership: own },
      { name: "Ally C", type: "npc" },
      { name: "Foe X", type: "npc" },
      { name: "Foe Y", type: "npc" },
    ]);
    const scene = await g.Scene.create({ name: "Popcorn smoke", width: 1500, height: 1000, grid: { size: 100 } });
    await scene.activate();
    await new Promise(r => setTimeout(r, 1_000));
    const tokens = await Promise.all(
      actors.map(async (actor: any, i: number) => {
        const doc = await actor.getTokenDocument({ x: 100 + i * 200, y: 400, disposition: i < 3 ? 1 : -1 });
        return doc.toObject();
      })
    );
    await scene.createEmbeddedDocuments("Token", tokens);
    return scene.id;
  }, PLAYER);
  await gm.waitForFunction(
    id => (globalThis as any).canvas.scene?.id === id && (globalThis as any).canvas.ready,
    sceneId
  );

  const context = await browser.newContext();
  const player = await context.newPage();
  try {
    await player.goto("/join");
    await player.selectOption('select[name="userId"]', { label: PLAYER });
    await Promise.all([player.waitForURL(/\/game/), player.click('button[name="join"]')]);
    await player.waitForFunction(() => (globalThis as any).game?.ready && (globalThis as any).canvas.ready, null, {
      timeout: 60_000,
    });
    // A player's first login opens their User Configuration over the banner
    await player.waitForTimeout(2_000);
    await player.evaluate(async () => {
      const g = globalThis as any;
      for (const app of Array.from(g.foundry.applications.instances.values()) as any[]) {
        if (app.hasFrame && app.rendered) await app.close();
      }
    });

    await gm.evaluate(async id => {
      const g = globalThis as any;
      const scene = g.game.scenes.get(id);
      const combat = await g.getDocumentClass("Combat").create({ scene: id, active: true });
      await combat.createEmbeddedDocuments(
        "Combatant",
        scene.tokens.map((t: any) => ({ tokenId: t.id, sceneId: id, actorId: t.actorId }))
      );
      await combat.startCombat();
    }, sceneId);

    // Round start: anyone on the allied side may claim. Players see their own characters.
    await expectState(gm, { acting: null, prompt: "claim" });
    await expectHud(player, { shown: true, title: "YOUR SIDE IS UP", choices: ["Ally A", "Ally B"] });
    await expectHud(gm, { shown: true, choices: ["Ally A", "Ally B", "Ally C"] });

    // The player claims through the banner; the GM's client starts the turn
    await player.click('#lancer-popcorn [data-combatant-id] >> text="Ally A"');
    await expectState(gm, { acting: "Ally A", prompt: null });
    await expectHud(player, { shown: true, title: "YOUR TURN", end: true });

    // Ending the turn with hostiles left hands over to the GM: no prompt
    await player.click("#lancer-popcorn [data-action=endTurn]");
    await expectState(gm, { acting: null, prompt: null });
    await expectHud(player, { shown: false });

    // When the hostile turn ends, Ally A's player nominates
    await gmAct(gm, "Foe X", "activate");
    await gmAct(gm, "Foe X", "deactivate");
    await expectState(gm, { acting: null, prompt: "nominate", nominator: "Ally A" });
    await expectHud(player, { shown: true, title: "WHO ACTS NEXT?", choices: ["Ally B", "Ally C"] });
    await expectHud(gm, { shown: true, title: "WHO ACTS NEXT?", choices: ["Ally B", "Ally C"] });

    // Nominating a GM-run ally: the player can't start its turn themselves, the GM's client does
    await player.click('#lancer-popcorn [data-combatant-id] >> text="Ally C"');
    await expectState(gm, { acting: "Ally C", prompt: null });
    await expectHud(player, { shown: false });
    await expectHud(gm, { shown: true, end: true });

    // Ally C ends, Foe Y acts, then Ally C (GM-run) would nominate, but only Ally B is left
    await gmAct(gm, "Ally C", "deactivate");
    await expectState(gm, { acting: null, prompt: null });
    await gmAct(gm, "Foe Y", "activate");
    await gmAct(gm, "Foe Y", "deactivate");
    await expectState(gm, { acting: "Ally B", prompt: null });
    await expectHud(player, { shown: true, title: "YOUR TURN" });

    // Taking the turn back doesn't prompt anyone, and refunds the activation
    await gm.evaluate(() => (globalThis as any).game.combat.previousTurn());
    await expectState(gm, { acting: null, prompt: null });
    expect(
      await gm.evaluate(() => (globalThis as any).game.combat.combatants.getName("Ally B").activations.value)
    ).toBe(1);

    // A player clicking to act while someone else acts asks the GM
    await gm.evaluate(async () => {
      const c = (globalThis as any).game.combat;
      await c.combatants.getName("Foe X").addActivations(1);
    });
    await gmAct(gm, "Foe X", "activate");
    await player.evaluate(() => {
      const c = (globalThis as any).game.combat;
      return c.activateCombatant(c.combatants.getName("Ally B").id);
    });
    const dialog = gm.locator(".application.dialog", { hasText: "wants to act with" });
    await expect(dialog).toBeVisible();
    await dialog.locator('button[data-action="yes"]').click();
    await expectState(gm, { acting: "Ally B" });

    // A new round opens the claim again
    await gm.evaluate(() => (globalThis as any).game.combat.nextRound());
    await expectState(gm, { acting: null, prompt: "claim" });
    await expectHud(player, { shown: true, choices: ["Ally A", "Ally B"] });

    // Turned off, nothing shows
    await gm.evaluate(() => (globalThis as any).game.settings.set("lancer", "popcornTurns", false));
    await expectHud(player, { shown: false });
    await expectHud(gm, { shown: false });
    await gm.evaluate(() => (globalThis as any).game.settings.set("lancer", "popcornTurns", true));
  } finally {
    await context.close();
    await gm.evaluate(async id => {
      const g = globalThis as any;
      await g.game.combat?.delete();
      await g.game.scenes.get(id)?.delete();
      for (const name of ["Ally A", "Ally B", "Ally C", "Foe X", "Foe Y"]) await g.game.actors.getName(name)?.delete();
    }, sceneId);
  }
});
