import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

/**
 * Siege Armor, Crush Targeting, Defense Net, Regenerative Shielding, Repulsion Field and the Type-3
 * Projected Shield.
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
async function restoreDice(gm: Page) {
  await gm.evaluate(() => {
    const g = globalThis as any;
    if (g.__smokeRandom) g.CONFIG.Dice.randomUniform = g.__smokeRandom;
  });
}

function feature(name: string, type = "System", extra: object = {}) {
  return { name, type: "npc_feature", system: { type, effect: `${name} effect.`, ...extra } };
}

const SHOTGUN = feature("Drum Shotgun", "Weapon", {
  weapon_type: "CQB",
  range: [{ type: "Range", val: 10 }],
  damage: [[{ type: "Kinetic", val: 5 }], [{ type: "Kinetic", val: 5 }], [{ type: "Kinetic", val: 5 }]],
});

const FRAME = {
  name: "Frame",
  type: "frame",
  system: {
    stats: { hp: 20, structure: 4, stress: 4, armor: 0, evasion: 8, edef: 8, heatcap: 8, sensor_range: 10, save: 10 },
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

const TYPE_3 = {
  name: "Type-3 Projected Shield",
  type: "mech_system",
  system: {
    lid: "ms_type_3_projected_shield",
    type: "System",
    actions: [{ name: "Project Shield", activation: "Protocol", detail: "Nominate a character." }],
  },
};

async function mech(gm: Page, spec: { name: string; x: number; y: number; items: object[] }) {
  await gm.evaluate(async spec => {
    const g = globalThis as any;
    const pilot = await g.getDocumentClass("Actor").create({ name: `${spec.name} Pilot`, type: "pilot" });
    const actor = await g.getDocumentClass("Actor").create({
      name: spec.name,
      type: "mech",
      system: { pilot: pilot.uuid },
      prototypeToken: { actorLink: true },
    });
    await actor.createEmbeddedDocuments("Item", spec.items);
    await pilot.update({ "system.active_mech": actor.uuid });
    await new Promise(r => setTimeout(r, 300));
    await actor.update({ "system.hp.value": actor.system.hp.max, "system.structure.value": 4 });
    const data = (await actor.getTokenDocument({ x: spec.x, y: spec.y, disposition: 1 })).toObject();
    await g.canvas.scene.createEmbeddedDocuments("Token", [data]);
    await new Promise(r => setTimeout(r, 300));
  }, spec);
}

async function npc(gm: Page, spec: { name: string; x: number; y: number; items: object[] }) {
  await gm.evaluate(async spec => {
    const g = globalThis as any;
    const actor = await g.getDocumentClass("Actor").create({
      name: spec.name,
      type: "npc",
      prototypeToken: { actorLink: true },
    });
    await actor.createEmbeddedDocuments("Item", spec.items);
    const data = (await actor.getTokenDocument({ x: spec.x, y: spec.y, disposition: -1 })).toObject();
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

function messageCount(gm: Page) {
  return gm.evaluate(() => (globalThis as any).game.messages.size as number);
}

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

/** Start an attack (the expression returns the flow promise), roll it from the HUD, return the card and roll formulas. */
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
    return {
      content: m.content as string,
      formulas: m.rolls.map((r: any) => r.formula as string).join(" | "),
    };
  }, before);
}

const shoot = (who: string, at: string, weapon: string) =>
  `(() => { const g = globalThis; for (const t of g.canvas.tokens.placeables) t.setTarget(t.name === "${at}", { releaseOthers: false }); return g.game.actors.getName("${who}").items.getName("${weapon}").beginWeaponAttackFlow(); })()`;

async function systemFlow(gm: Page, actor: string, item: string) {
  await gm.evaluate(
    async ({ actor, item }) => (globalThis as any).game.actors.getName(actor).items.getName(item).beginSystemFlow(),
    { actor, item }
  );
  await gm.waitForTimeout(500);
}

test.describe
  .serial("NPC defenses and attack modifiers", () => {
    test.beforeEach(({ log }) => log.allow(MISSING_FX_ASSETS));
    test.afterEach(async ({ gm }) => restoreDice(gm));

    test("set up a shooter, a Goliath and an Aegis", async ({ gm }) => {
      await gm.evaluate(async () => {
        const g = globalThis as any;
        const scene = await g.getDocumentClass("Scene").create({
          name: "Scrapline",
          width: 2000,
          height: 1400,
          grid: { size: 100, type: 1 },
        });
        await scene.view();
        await new Promise(r => setTimeout(r, 1_000));
      });
      // Row 5: Net Shooter (column 1), Kell (column 8); the Aegis three rows below Kell
      await mech(gm, { name: "Net Shooter", x: 100, y: 500, items: [FRAME, RIFLE, TYPE_3] });
      await npc(gm, {
        name: "Kell",
        x: 800,
        y: 500,
        items: [
          feature("SIEGE ARMOR", "Trait"),
          feature("CRUSH TARGETING", "Tech"),
          feature("REPULSION FIELD", "System"),
          SHOTGUN,
        ],
      });
      await npc(gm, {
        name: "Aegis",
        x: 800,
        y: 800,
        items: [feature("DEFENSE NET", "System"), feature("REGENERATIVE SHIELDING", "Trait")],
      });
    });

    test("Siege Armor: damage from beyond Range 3 starts at Resist", async ({ gm }) => {
      await target(gm, ["Kell"]);
      const before = await messageCount(gm);
      await gm.evaluate(() => {
        (globalThis as any).__smokeFlow = (globalThis as any).game.actors
          .getName("Net Shooter")
          .items.getName("Rifle")
          .beginDamageFlow();
      });
      await gm.waitForSelector("#damage-hud");
      await gm.waitForTimeout(400);
      await gm.evaluate(() => document.querySelector<HTMLButtonElement>("#damage-hud button.submit")!.click());
      await gm.waitForFunction(n => (globalThis as any).game.messages.size > n, before);
      await gm.waitForTimeout(500);
      const card = await gm.evaluate(n => {
        const m = (globalThis as any).game.messages.contents
          .slice(n)
          .find((m: any) => m.getFlag("lancer", "damageData"));
        return { content: m.content as string, resist: m.getFlag("lancer", "damageData").resistAllTargets };
      }, before);
      expect(Object.keys(card.resist ?? {})).toHaveLength(1);
      expect(card.content).toContain("Siege Armor");
      expect(card.content).toMatch(/value="0.5" selected/);
    });

    test("Crush Targeting: +3 Difficulty attacking anyone but the Goliath", async ({ gm }) => {
      await target(gm, ["Net Shooter"]);
      await systemFlow(gm, "Kell", "CRUSH TARGETING");
      const vsAegis = await rollAttack(gm, shoot("Net Shooter", "Aegis", "Rifle"));
      expect(vsAegis.formulas).toContain("3d6kh1");
      expect(vsAegis.content).toContain("Crush Targeting");
      const vsKell = await rollAttack(gm, shoot("Net Shooter", "Kell", "Rifle"));
      expect(vsKell.formulas).not.toContain("d6kh1");
    });

    test("Defense Net: +2 Difficulty from outside, no crits, allies immune to Impaired and Slowed", async ({ gm }) => {
      await systemFlow(gm, "Aegis", "DEFENSE NET");
      expect(
        await gm.evaluate(() => (globalThis as any).game.actors.getName("Aegis").statuses.has("immobilized"))
      ).toBe(true);
      expect(
        await gm.evaluate(
          () => (globalThis as any).canvas.scene.regions.filter((r: any) => r.getFlag("lancer", "defenseNet")).length
        )
      ).toBe(1);

      const card = await rollAttack(gm, shoot("Net Shooter", "Kell", "Rifle"));
      expect(card.formulas).toContain("2d6kh1");
      expect(card.content).toContain("Defense Net");

      // Kell is inside and allied to the Aegis; the Aegis has Regenerative Shielding
      await gm.evaluate(async () => {
        const g = globalThis as any;
        await g.game.actors.getName("Kell").toggleStatusEffect("impaired", { active: true });
        await g.game.actors.getName("Aegis").toggleStatusEffect("slow", { active: true });
        await new Promise(r => setTimeout(r, 300));
      });
      expect(await gm.evaluate(() => (globalThis as any).game.actors.getName("Kell").statuses.has("impaired"))).toBe(
        false
      );
      expect(await gm.evaluate(() => (globalThis as any).game.actors.getName("Aegis").statuses.has("slow"))).toBe(
        false
      );

      // Stunned: the net drops
      await gm.evaluate(async () => {
        await (globalThis as any).game.actors.getName("Aegis").toggleStatusEffect("stunned", { active: true });
        await new Promise(r => setTimeout(r, 800));
      });
      expect(
        await gm.evaluate(
          () => (globalThis as any).canvas.scene.regions.filter((r: any) => r.getFlag("lancer", "defenseNet")).length
        )
      ).toBe(0);
      expect(
        await gm.evaluate(() => (globalThis as any).game.actors.getName("Aegis").statuses.has("immobilized"))
      ).toBe(false);

      // Regenerative Shielding: no crits on the Aegis (Crush Targeting cleared, so there's no Difficulty)
      await gm.evaluate(async () => {
        const kell = (globalThis as any).game.actors.getName("Kell");
        await kell.deleteEmbeddedDocuments(
          "ActiveEffect",
          kell.effects.filter((e: any) => e.getFlag("lancer", "npcMark")).map((e: any) => e.id)
        );
      });
      await maxDice(gm);
      const crit = await rollAttack(gm, shoot("Net Shooter", "Aegis", "Rifle"));
      expect(crit.formulas).not.toContain("d6kh1");
      expect(crit.content).toContain("critical hit is a normal hit");
    });

    test("Type-3 Projected Shield: +2 Difficulty between the mech and the one it nominates", async ({ gm }) => {
      await target(gm, ["Kell"]);
      await gm.evaluate(async () =>
        (globalThis as any).game.actors
          .getName("Net Shooter")
          .items.getName("Type-3 Projected Shield")
          .beginActivationFlow("system.actions.0")
      );
      await gm.waitForTimeout(500);
      expect(
        await gm.evaluate(
          () =>
            (globalThis as any).game.actors
              .getName("Net Shooter")
              .effects.filter((e: any) => e.getFlag("lancer", "projectedShield")).length
        )
      ).toBe(1);
      const card = await rollAttack(gm, shoot("Kell", "Net Shooter", "Drum Shotgun"));
      expect(card.formulas).toContain("2d6kh1");
      expect(card.content).toContain("Projected Shield");
    });

    test("Repulsion Field: next to the Ultra on your turn, once a turn", async ({ gm }) => {
      await gm.evaluate(async () => {
        const g = globalThis as any;
        const scene = g.canvas.scene;
        const combat = await g.getDocumentClass("Combat").create({ scene: scene.id, active: true });
        await combat.createEmbeddedDocuments(
          "Combatant",
          ["Net Shooter", "Kell", "Aegis"].map(n => {
            const t = scene.tokens.getName(n);
            return { tokenId: t.id, sceneId: scene.id, actorId: t.actorId };
          })
        );
        await combat.startCombat();
        await new Promise(r => setTimeout(r, 500));
        await combat.activateCombatant(combat.combatants.find((c: any) => c.name === "Net Shooter").id);
        await new Promise(r => setTimeout(r, 800));
      });
      // The Projected Shield ran out at the start of the Net Shooter's turn
      expect(
        await gm.evaluate(
          () =>
            (globalThis as any).game.actors
              .getName("Net Shooter")
              .effects.filter((e: any) => e.getFlag("lancer", "projectedShield")).length
        )
      ).toBe(0);

      // Moving next to Kell on its turn: 2 Energy (Tier 1) and 2 heat, and a Systems save
      const hp = await stat(gm, "Net Shooter", "system.hp.value");
      const heat = await stat(gm, "Net Shooter", "system.heat.value");
      const n = await messageCount(gm);
      await gm.evaluate(async () => {
        await (globalThis as any).canvas.scene.tokens.getName("Net Shooter").update({ x: 700, y: 500 });
        await new Promise(r => setTimeout(r, 1_500));
      });
      const repulsion = await messagesWith(gm, n, "REPULSION FIELD");
      expect(repulsion).toHaveLength(1);
      expect(repulsion[0]).toContain('data-check-type="sys"');
      expect(await stat(gm, "Net Shooter", "system.hp.value")).toBe(hp - 2);
      expect(await stat(gm, "Net Shooter", "system.heat.value")).toBe(heat + 2);
      // Only the first time this turn
      await gm.evaluate(async () => {
        const t = (globalThis as any).canvas.scene.tokens.getName("Net Shooter");
        await t.update({ x: 600 });
        await new Promise(r => setTimeout(r, 500));
        await t.update({ x: 700 });
        await new Promise(r => setTimeout(r, 1_000));
      });
      expect(await messagesWith(gm, n, "REPULSION FIELD")).toHaveLength(1);
    });
  });
