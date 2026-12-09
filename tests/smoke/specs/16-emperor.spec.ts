import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

/**
 * The SSC Emperor: Storm Shield, Imperial Vestment, Sovereign Presence, Dominion's Breadth, the Walk
 * of Kings, Āyah of the Syzygy, the Marathon Arc Bow and Xerxes Apex.
 */

const MISSING_FX_ASSETS =
  /jb2a|could not find|not found in database|Sequencer \| Database|reading 'baseTexture'\)[\s\S]*sequencer\.js/i;

async function maxDice(gm: Page) {
  await gm.evaluate(() => {
    const g = globalThis as any;
    g.__smokeRandom ??= g.CONFIG.Dice.randomUniform;
    g.CONFIG.Dice.randomUniform = () => 0.0001;
  });
}
async function minDice(gm: Page) {
  await gm.evaluate(() => {
    const g = globalThis as any;
    g.__smokeRandom ??= g.CONFIG.Dice.randomUniform;
    g.CONFIG.Dice.randomUniform = () => 0.9999;
  });
}
async function restoreDice(gm: Page) {
  await gm.evaluate(() => {
    const g = globalThis as any;
    if (g.__smokeRandom) g.CONFIG.Dice.randomUniform = g.__smokeRandom;
  });
}

const FRAME = (extra: object = {}) => ({
  name: "Frame",
  type: "frame",
  system: {
    stats: { hp: 10, structure: 4, stress: 4, armor: 0, evasion: 8, edef: 8, sensor_range: 10, save: 10 },
    ...extra,
  },
});

const EMPEROR_FRAME = FRAME({
  lid: "mf_emperor",
  stats: { hp: 2, structure: 4, stress: 4, armor: 0, evasion: 10, edef: 8, sensor_range: 15, save: 11, speed: 5 },
  core_system: {
    name: "Darian Regalia",
    active_name: "Xerxes Apex",
    active_effect:
      "For the rest of this scene, any mech targeted by an attack using the Marathon Arc Bow releases a bolt.",
    activation: "Protocol",
  },
});

function system(name: string, lid: string, activation: string) {
  return {
    name,
    type: "mech_system",
    system: { lid, type: "System", actions: [{ name: "Action", activation, detail: `${name}.` }] },
  };
}

const ARC_BOW = {
  name: "Marathon Arc Bow",
  type: "mech_weapon",
  system: {
    lid: "mw_emperor_integrated",
    size: "Main",
    profiles: [
      {
        name: "Marathon Arc Bow",
        type: "Launcher",
        damage: [{ type: "Energy", val: "1d6" }],
        range: [{ type: "Line", val: 15 }],
        tags: [{ lid: "tg_ap" }],
      },
    ],
  },
};

const RIFLE = {
  name: "Rifle",
  type: "mech_weapon",
  system: {
    size: "Main",
    profiles: [
      { name: "Rifle", type: "Rifle", damage: [{ type: "Kinetic", val: "2" }], range: [{ type: "Range", val: 10 }] },
    ],
  },
};

/** A mech with a frame (and items), its token on the scene. */
async function mech(
  gm: Page,
  spec: { name: string; x: number; y: number; disposition: number; items?: object[]; pilot?: string }
) {
  await gm.evaluate(async spec => {
    const g = globalThis as any;
    // Mechs only fire with a pilot
    const pilot =
      spec.pilot ?? (await g.getDocumentClass("Actor").create({ name: `${spec.name} Pilot`, type: "pilot" })).uuid;
    const actor = await g.getDocumentClass("Actor").create({
      name: spec.name,
      type: "mech",
      system: { pilot },
      prototypeToken: { actorLink: true },
    });
    await actor.createEmbeddedDocuments("Item", spec.items ?? []);
    // The pilot passes its Grit down to its active mech
    await (await g.fromUuid(pilot)).update({ "system.active_mech": actor.uuid });
    await new Promise(r => setTimeout(r, 300));
    await actor.update({ "system.hp.value": actor.system.hp.max, "system.structure.value": 4 });
    const data = (await actor.getTokenDocument({ x: spec.x, y: spec.y, disposition: spec.disposition })).toObject();
    await g.canvas.scene.createEmbeddedDocuments("Token", [data]);
    await new Promise(r => setTimeout(r, 300));
  }, spec);
}

async function target(gm: Page, names: string[]) {
  await gm.evaluate(names => {
    const g = globalThis as any;
    for (const t of g.canvas.tokens.placeables) t.setTarget(names.includes(t.name), { releaseOthers: false });
  }, names);
}

function stat(gm: Page, name: string, path: string) {
  return gm.evaluate(
    ({ name, path }) =>
      (globalThis as any).foundry.utils.getProperty((globalThis as any).game.actors.getName(name), path),
    { name, path }
  );
}

async function setStat(gm: Page, name: string, path: string, value: number) {
  await gm.evaluate(
    async ({ name, path, value }) => {
      await (globalThis as any).game.actors.getName(name).update({ [path]: value });
      await new Promise(r => setTimeout(r, 300));
    },
    { name, path, value }
  );
}

/** Deal damage to an actor as `source` would. */
async function damage(gm: Page, name: string, kinetic: number, source: string) {
  await gm.evaluate(
    async ({ name, kinetic, source }) => {
      const g = globalThis as any;
      const src = g.game.actors.getName(source);
      await g.game.actors
        .getName(name)
        .damageCalc({ Kinetic: kinetic, Energy: 0, Explosive: 0, Burn: 0, Heat: 0, Variable: 0 }, { source: src.uuid });
      await new Promise(r => setTimeout(r, 800));
    },
    { name, kinetic, source }
  );
}

function marks(gm: Page, name: string, kind: string) {
  return gm.evaluate(
    ({ name, kind }) =>
      (globalThis as any).game.actors
        .getName(name)
        .effects.filter((e: any) => e.getFlag("lancer", "emperor")?.kind === kind).length,
    { name, kind }
  );
}

/** Messages posted since `n` whose content includes `text`. */
function messagesWith(gm: Page, n: number, text: string) {
  return gm.evaluate(
    ({ n, text }) =>
      (globalThis as any).game.messages.contents
        .slice(n)
        .filter((m: any) => m.content.includes(text))
        .map((m: any) => m.content as string),
    { n, text }
  );
}

function messageCount(gm: Page) {
  return gm.evaluate(() => (globalThis as any).game.messages.size as number);
}

/** Start an attack (the expression returns the flow promise), roll it from the HUD, return the card. */
async function rollAttack(gm: Page, start: string) {
  const before = await messageCount(gm);
  await gm.evaluate(start => {
    (globalThis as any).__smokeFlow = new Function(`return ${start}`)();
  }, start);
  await gm.waitForSelector("#accdiff-hud");
  await gm.waitForTimeout(400);
  await gm.evaluate(() => document.querySelector<HTMLButtonElement>("#accdiff-hud button.submit")!.click());
  await gm.waitForFunction(n => (globalThis as any).game.messages.size > n, before);
  await gm.evaluate(() => (globalThis as any).__smokeFlow);
  await gm.waitForTimeout(800);
  return gm.evaluate(n => {
    const m = (globalThis as any).game.messages.contents.slice(n).find((m: any) => m.getFlag("lancer", "attackData"));
    return { content: m.content as string, attackData: m.getFlag("lancer", "attackData") };
  }, before);
}

async function activate(gm: Page, item: string) {
  await gm.evaluate(item => {
    (globalThis as any).__smokeUse = (globalThis as any).game.actors
      .getName("Emperor")
      .items.getName(item)
      .beginActivationFlow("system.actions.0");
  }, item);
}

async function clickScene(gm: Page, p: { x: number; y: number }, waitPreview = true) {
  if (waitPreview) await gm.waitForFunction(() => (globalThis as any).canvas.tokens.preview.children.length > 0);
  await gm.evaluate(p => {
    const g = globalThis as any;
    const view = g.canvas.app.view as HTMLCanvasElement;
    const { x, y } = g.canvas.clientCoordinatesFromCanvas(p);
    const init = { clientX: x, clientY: y, bubbles: true, cancelable: true, pointerId: 1, isPrimary: true };
    view.dispatchEvent(new PointerEvent("pointermove", init));
    view.dispatchEvent(new PointerEvent("pointerdown", { ...init, button: 0, buttons: 1 }));
  }, p);
}

test.describe
  .serial("the Emperor", () => {
    let storm = 0;
    let grit = 0;
    test.beforeEach(({ log }) => log.allow(MISSING_FX_ASSETS));
    test.afterEach(async ({ gm }) => restoreDice(gm));

    test("set up an Emperor, an ally and two foes", async ({ gm }) => {
      await gm.evaluate(async () => {
        const g = globalThis as any;
        const scene = await g.getDocumentClass("Scene").create({
          name: "Emperor",
          width: 2000,
          height: 1200,
          grid: { size: 100, type: 1 },
        });
        await scene.view();
        await new Promise(r => setTimeout(r, 1_000));
      });
      const pilot = await gm.evaluate(async () => {
        const g = globalThis as any;
        const pilot = await g
          .getDocumentClass("Actor")
          .create({ name: "Witness", type: "pilot", system: { level: 4 } });
        return pilot.uuid;
      });
      // Row 5: Emperor (column 2), Knight (column 4), Brute (column 5); Brute 2 two rows below the Brute
      await mech(gm, {
        name: "Emperor",
        x: 200,
        y: 500,
        disposition: 1,
        pilot,
        items: [
          EMPEROR_FRAME,
          system("Dominion's Breadth", "ms_dominions_breadth", "Quick Tech"),
          system("The Walk of Kings", "ms_the_walk_of_kings", "Quick Tech"),
          system("Āyah of the Syzygy", "ms_ayah_of_the_syzygy", "Quick"),
          ARC_BOW,
        ],
      });
      await mech(gm, { name: "Knight", x: 400, y: 500, disposition: 1, items: [FRAME(), RIFLE] });
      await mech(gm, { name: "Brute", x: 500, y: 500, disposition: -1, items: [FRAME()] });
      await mech(gm, { name: "Brute 2", x: 500, y: 700, disposition: -1, items: [FRAME()] });
      grit = await stat(gm, "Emperor", "system.grit");
      storm = 6 + grit;
      // A level 4 pilot: Grit 2
      expect(grit).toBe(2);
    });

    test("Storm Shield: Overshield 6 + Grit when combat starts, refreshed by structure damage", async ({ gm }) => {
      await gm.evaluate(async () => {
        const g = globalThis as any;
        const scene = g.canvas.scene;
        const combat = await g.getDocumentClass("Combat").create({ scene: scene.id, active: true });
        await combat.createEmbeddedDocuments(
          "Combatant",
          ["Emperor", "Knight", "Brute", "Brute 2"].map(n => {
            const t = scene.tokens.getName(n);
            return { tokenId: t.id, sceneId: scene.id, actorId: t.actorId };
          })
        );
        await combat.startCombat();
        await new Promise(r => setTimeout(r, 800));
      });
      expect(await stat(gm, "Emperor", "system.overshield.value")).toBe(storm);

      await setStat(gm, "Emperor", "system.overshield.value", 0);
      await setStat(gm, "Emperor", "system.structure.value", 3);
      await gm.waitForTimeout(500);
      expect(await stat(gm, "Emperor", "system.overshield.value")).toBe(storm);
    });

    test("the Walk of Kings: Overshield 4 + Grit, shared by Imperial Vestment; damage sets off the blast once a turn", async ({
      gm,
    }) => {
      await gm.evaluate(async () => {
        const g = globalThis as any;
        const combat = g.game.combat;
        await combat.activateCombatant(combat.combatants.find((c: any) => c.name === "Emperor").id);
        await new Promise(r => setTimeout(r, 500));
      });
      await setStat(gm, "Emperor", "system.overshield.value", 1);
      await target(gm, ["Knight"]);
      await activate(gm, "The Walk of Kings");
      await gm.evaluate(() => (globalThis as any).__smokeUse);
      await gm.waitForTimeout(500);
      expect(await stat(gm, "Knight", "system.overshield.value")).toBe(4 + grit);
      expect(await stat(gm, "Emperor", "system.overshield.value")).toBe(Math.min(storm, 1 + 4 + grit));
      expect(await marks(gm, "Knight", "walk")).toBe(1);

      const hp = await stat(gm, "Brute", "system.hp.value");
      const n = await messageCount(gm);
      await damage(gm, "Knight", 1, "Brute");
      expect(await messagesWith(gm, n, "Knight's blast")).toHaveLength(1);
      expect(await stat(gm, "Brute", "system.hp.value")).toBe(hp - 1);
      // Once a turn
      await damage(gm, "Knight", 1, "Brute");
      expect(await messagesWith(gm, n, "Knight's blast")).toHaveLength(1);
    });

    test("Dominion's Breadth: losing its Overshield sets off a Burst 2 pulse with Engineering saves", async ({
      gm,
    }) => {
      await target(gm, ["Knight"]);
      await activate(gm, "Dominion's Breadth");
      await gm.evaluate(() => (globalThis as any).__smokeUse);
      await gm.waitForTimeout(500);
      expect(await marks(gm, "Knight", "dominion")).toBe(1);

      const n = await messageCount(gm);
      await damage(gm, "Knight", 7, "Brute");
      const pulse = await messagesWith(gm, n, "Knight's pulse");
      expect(pulse).toHaveLength(1);
      // Both foes are within 2 spaces of the Knight; the Emperor isn't hostile to itself
      expect(pulse[0]).toContain("Brute");
      expect(pulse[0]).toContain("Brute 2");
      expect((pulse[0].match(/data-flow-type="effectSave"/g) ?? []).length).toBe(2);
      expect(await marks(gm, "Knight", "dominion")).toBe(0);
      expect(await marks(gm, "Knight", "walk")).toBe(0);
    });

    test("the Marathon Arc Bow supercharges allies instead of attacking them, and the Emperor can condemn", async ({
      gm,
    }) => {
      await setStat(gm, "Knight", "system.overshield.value", 0);
      await setStat(gm, "Emperor", "system.overshield.value", 0);
      await target(gm, ["Knight", "Brute"]);
      await maxDice(gm);
      const card = await rollAttack(
        gm,
        `game.actors.getName("Emperor").items.getName("Marathon Arc Bow").beginWeaponAttackFlow()`
      );
      expect(card.attackData.targets).toHaveLength(1);
      expect(card.content).toContain("not attacked");
      await gm.waitForTimeout(500);
      // No Overshield: they gain 2, and so does the Emperor
      expect(await stat(gm, "Knight", "system.overshield.value")).toBe(2);
      expect(await stat(gm, "Emperor", "system.overshield.value")).toBe(2);
      expect(card.content).toContain('data-flow-type="emperorCondemn"');

      // Condemn the Brute, who fails its save
      const n = await messageCount(gm);
      await gm.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('#chat .flow-button[data-flow-type="emperorCondemn"]')]
          .at(-1)!
          .click()
      );
      await gm.waitForFunction(n => (globalThis as any).game.messages.size > n, n);
      await minDice(gm);
      await gm.evaluate(() => {
        [...document.querySelectorAll<HTMLElement>('#chat .flow-button[data-flow-type="effectSave"]')].at(-1)!.click();
      });
      await gm.waitForSelector("#accdiff-hud");
      await gm.waitForTimeout(400);
      await gm.evaluate(() => document.querySelector<HTMLButtonElement>("#accdiff-hud button.submit")!.click());
      await gm.waitForTimeout(1_000);
      expect(await marks(gm, "Brute", "condemned")).toBe(1);

      // A second condemnation this round is refused
      const m = await messageCount(gm);
      await gm.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('#chat .flow-button[data-flow-type="emperorCondemn"]')]
          .at(-1)!
          .click()
      );
      await gm.waitForTimeout(500);
      expect(await messageCount(gm)).toBe(m);

      // Condemned: +1 damage
      const hp = await stat(gm, "Brute", "system.hp.value");
      await damage(gm, "Brute", 2, "Knight");
      expect(await stat(gm, "Brute", "system.hp.value")).toBe(hp - 3);

      // It lasts until the start of the Emperor's next turn
      await gm.evaluate(async () => {
        const g = globalThis as any;
        const combat = g.game.combat;
        await combat.nextRound();
        await new Promise(r => setTimeout(r, 500));
        await combat.activateCombatant(combat.combatants.find((c: any) => c.name === "Emperor").id);
        await new Promise(r => setTimeout(r, 800));
      });
      expect(await marks(gm, "Brute", "condemned")).toBe(0);
    });

    test("Āyah of the Syzygy: a field that discharges when a foe in it is hit, once a turn", async ({ gm }) => {
      await activate(gm, "Āyah of the Syzygy");
      await clickScene(gm, { x: 550, y: 750 });
      await gm.evaluate(() => (globalThis as any).__smokeUse);
      await gm.waitForTimeout(500);
      const cells = await gm.evaluate(
        () =>
          (globalThis as any).canvas.scene.regions.find((r: any) => r.getFlag("lancer", "ayah"))?.shapes[0].offsets
            .length
      );
      expect(cells).toBeGreaterThan(9);

      await target(gm, ["Brute 2"]);
      await maxDice(gm);
      const n = await messageCount(gm);
      await rollAttack(gm, `game.actors.getName("Knight").items.getName("Rifle").beginWeaponAttackFlow()`);
      await gm.waitForTimeout(500);
      const discharge = await messagesWith(gm, n, "sets off the field");
      expect(discharge).toHaveLength(1);
      // Both foes are at least partly in the field
      expect(discharge[0]).toContain("Brute 2");
      expect(discharge[0]).toMatch(/<b>Brute<\/b>/);

      await rollAttack(gm, `game.actors.getName("Knight").items.getName("Rifle").beginWeaponAttackFlow()`);
      await gm.waitForTimeout(500);
      expect(await messagesWith(gm, n, "sets off the field")).toHaveLength(1);
    });

    test("Xerxes Apex: each mech the Arc Bow targets sends a bolt the Emperor aims", async ({ gm }) => {
      await gm.evaluate(async () => {
        const g = globalThis as any;
        const emperor = g.game.actors.getName("Emperor");
        await emperor.update({ "system.core_energy": 1 });
        await emperor.items.getName("Frame").beginCoreActiveFlow();
      });
      expect(
        await gm.evaluate(() =>
          (globalThis as any).game.actors
            .getName("Emperor")
            .effects.some((e: any) => e.getFlag("lancer", "corePower") === "xerxes")
        )
      ).toBe(true);

      await target(gm, ["Brute"]);
      await maxDice(gm);
      const card = await rollAttack(
        gm,
        `game.actors.getName("Emperor").items.getName("Marathon Arc Bow").beginWeaponAttackFlow()`
      );
      expect(card.content).toContain('data-flow-type="xerxesBolt"');

      const hp = await stat(gm, "Brute 2", "system.hp.value");
      await gm.evaluate(() =>
        [
          ...document.querySelectorAll<HTMLElement>(
            '#chat .flow-button[data-flow-type="xerxesBolt"][data-mode="damage"]'
          ),
        ]
          .at(-1)!
          .click()
      );
      await gm.waitForTimeout(300);
      await clickScene(gm, { x: 550, y: 750 }, false);
      await gm.waitForTimeout(1_000);
      expect(await stat(gm, "Brute 2", "system.hp.value")).toBe(hp - 2);
      const struck = await gm.evaluate(() =>
        (globalThis as any).game.messages.contents.some((m: any) => m.content.includes("bolt struck Brute 2"))
      );
      expect(struck).toBe(true);
      await gm.evaluate(async () => {
        await (globalThis as any).game.combat?.delete();
        await new Promise(r => setTimeout(r, 500));
      });
      const regions = await gm.evaluate(
        () => (globalThis as any).canvas.scene.regions.filter((r: any) => r.getFlag("lancer", "ayah")).length
      );
      expect(regions).toBe(0);
    });
  });
