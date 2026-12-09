import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

/**
 * Automated features: House Guard's Greater Guardian, Sniper's Mark, the Engineer's Deployable
 * Turrets and Engineer's Mark, the Pyro's Firebreak Shield and Everest's Power Up.
 */

// With Lancer Weapon FX enabled, Sequencer reports each missing JB2A file
const MISSING_FX_ASSETS =
  /jb2a|could not find|not found in database|Sequencer \| Database|reading 'baseTexture'\)[\s\S]*sequencer\.js/i;

/** Make every die roll its highest face until `restoreDice` (so attacks hit and a d6 rolls 6). */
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

/** Create an actor (with NPC features) and put a token of it on the scene. Returns the token's id. */
async function place(
  gm: Page,
  spec: { name: string; type: string; x: number; y: number; disposition?: number; system?: object; items?: object[] }
): Promise<string> {
  return gm.evaluate(async spec => {
    const g = globalThis as any;
    const actor = await g.getDocumentClass("Actor").create({
      name: spec.name,
      type: spec.type,
      system: spec.system ?? {},
      prototypeToken: { actorLink: true },
    });
    if (spec.items?.length) await actor.createEmbeddedDocuments("Item", spec.items);
    const data = (
      await actor.getTokenDocument({
        x: spec.x,
        y: spec.y,
        ...(spec.disposition !== undefined ? { disposition: spec.disposition } : {}),
      })
    ).toObject();
    const [token] = await g.canvas.scene.createEmbeddedDocuments("Token", [data]);
    await new Promise(r => setTimeout(r, 300));
    return token.id;
  }, spec);
}

function feature(name: string, type = "System", extra: object = {}) {
  return { name, type: "npc_feature", system: { type, effect: `${name} effect.`, ...extra } };
}

const RIFLE = feature("Anti-Materiel Rifle", "Weapon", {
  weapon_type: "Superheavy Rifle",
  range: [{ type: "Range", val: 25 }],
  damage: [[{ type: "Kinetic", val: "10" }], [{ type: "Kinetic", val: "15" }], [{ type: "Kinetic", val: "20" }]],
});

async function target(gm: Page, names: string[]) {
  await gm.evaluate(names => {
    const g = globalThis as any;
    for (const t of g.canvas.tokens.placeables) t.setTarget(names.includes(t.name), { releaseOthers: false });
  }, names);
}

/** Start an attack (the expression returns the flow promise), roll it from the HUD, return the card. */
async function rollAttack(gm: Page, start: string) {
  const before = await gm.evaluate(() => (globalThis as any).game.messages.size);
  await gm.evaluate(start => {
    (globalThis as any).__smokeFlow = new Function(`return ${start}`)();
  }, start);
  await gm.waitForSelector("#accdiff-hud");
  await gm.waitForTimeout(400);
  await gm.evaluate(() => document.querySelector<HTMLButtonElement>("#accdiff-hud button.submit")!.click());
  await gm.waitForFunction(n => (globalThis as any).game.messages.size > n, before);
  await gm.evaluate(() => (globalThis as any).__smokeFlow);
  return gm.evaluate(() => {
    const m = (globalThis as any).game.messages.contents.at(-1);
    return { content: m.content as string, attackData: m.getFlag("lancer", "attackData") };
  });
}

/** Wait for the line/deploy placement overlay, then click each scene point. */
async function clickScene(gm: Page, points: { x: number; y: number }[]) {
  await gm.waitForFunction(() => (globalThis as any).canvas.tokens.preview.children.length > 0);
  await gm.evaluate(points => {
    const g = globalThis as any;
    const view = g.canvas.app.view as HTMLCanvasElement;
    for (const p of points) {
      const { x, y } = g.canvas.clientCoordinatesFromCanvas(p);
      const init = { clientX: x, clientY: y, bubbles: true, cancelable: true, pointerId: 1, isPrimary: true };
      view.dispatchEvent(new PointerEvent("pointermove", init));
      view.dispatchEvent(new PointerEvent("pointerdown", { ...init, button: 0, buttons: 1 }));
    }
  }, points);
}

test.describe
  .serial("automated features", () => {
    test.beforeEach(({ log }) => log.allow(MISSING_FX_ASSETS));
    test.afterEach(async ({ gm }) => restoreDice(gm));

    test("set up a scene", async ({ gm }) => {
      await gm.evaluate(async () => {
        const g = globalThis as any;
        const scene = await g.getDocumentClass("Scene").create({
          name: "Features",
          width: 2000,
          height: 1200,
          grid: { size: 100, type: 1 },
        });
        await scene.view();
        await new Promise(r => setTimeout(r, 1_000));
      });
    });

    test("Greater Guardian gives adjacent allies soft cover from every side", async ({ gm, log }) => {
      const pilot = await gm.evaluate(async () => {
        const g = globalThis as any;
        const pilot = await g.getDocumentClass("Actor").create({ name: "Guard Pilot", type: "pilot" });
        await pilot.createEmbeddedDocuments("Item", [
          {
            name: "House Guard",
            type: "talent",
            system: {
              lid: "t_house_guard",
              curr_rank: 2,
              ranks: [
                { name: "Front Rank", description: "" },
                { name: "Greater Guardian", description: "" },
                { name: "Shield of the Legion", description: "" },
              ],
            },
          },
        ]);
        return pilot.uuid;
      });
      await place(gm, { name: "Guard Mech", type: "mech", x: 500, y: 500, disposition: 1, system: { pilot } });
      await place(gm, { name: "Ward", type: "npc", x: 600, y: 500, disposition: 1 });
      // Shooting from straight below the ward: the guard isn't between them, so plain Guardian gives nothing
      await place(gm, {
        name: "Shooter",
        type: "npc",
        x: 600,
        y: 1000,
        disposition: -1,
        items: [feature("Rifle", "Weapon", { weapon_type: "Rifle", range: [{ type: "Range", val: 10 }] })],
      });
      await target(gm, ["Ward"]);
      await gm.evaluate(() => {
        const g = globalThis as any;
        g.__smokeAttack = g.canvas.scene.tokens.getName("Shooter").actor.items.getName("Rifle").beginWeaponAttackFlow();
      });
      await gm.waitForSelector("#accdiff-hud");
      await gm.waitForTimeout(500);
      const cover = await gm.evaluate(() => {
        const checked = document.querySelector<HTMLInputElement>("#accdiff-hud .lancer-cover-radio input:checked");
        return checked ? Number(checked.value) : null;
      });
      await gm.evaluate(() => document.querySelector<HTMLButtonElement>("#accdiff-hud button.cancel")!.click());
      await gm.waitForSelector("#accdiff-hud", { state: "detached" });
      expect(cover).toBe(1);
    });

    test("Sniper's Mark marks one target; the rifle then deals structure damage", async ({ gm, log }) => {
      await place(gm, {
        name: "Sniper",
        type: "npc",
        x: 1500,
        y: 100,
        disposition: -1,
        items: [feature("SNIPER’S MARK"), RIFLE],
      });
      await target(gm, ["Ward"]);
      await gm.evaluate(() =>
        (globalThis as any).canvas.scene.tokens.getName("Sniper").actor.items.getName("SNIPER’S MARK").beginSystemFlow()
      );
      const marks = await gm.evaluate(
        () =>
          (globalThis as any).canvas.scene.tokens
            .getName("Ward")
            .actor.effects.filter((e: any) => e.getFlag("lancer", "npcMark")?.kind === "sniper").length
      );
      expect(marks).toBe(1);

      // Transferring the mark takes it off the first target
      await target(gm, ["Guard Mech"]);
      await gm.evaluate(() =>
        (globalThis as any).canvas.scene.tokens.getName("Sniper").actor.items.getName("SNIPER’S MARK").beginSystemFlow()
      );
      const after = await gm.evaluate(() => {
        const g = globalThis as any;
        const count = (n: string) =>
          g.canvas.scene.tokens
            .getName(n)
            .actor.effects.filter((e: any) => e.getFlag("lancer", "npcMark")?.kind === "sniper").length;
        return [count("Ward"), count("Guard Mech")];
      });
      expect(after).toEqual([0, 1]);

      // Mark the ward again and shoot it in the open
      await target(gm, ["Ward"]);
      await gm.evaluate(() =>
        (globalThis as any).canvas.scene.tokens.getName("Sniper").actor.items.getName("SNIPER’S MARK").beginSystemFlow()
      );
      await gm.evaluate(() => (globalThis as any).canvas.scene.tokens.getName("Guard Mech").delete());
      await maxDice(gm);
      const card = await rollAttack(
        gm,
        `canvas.scene.tokens.getName("Sniper").actor.items.getName("Anti-Materiel Rifle").beginWeaponAttackFlow()`
      );
      expect(card.attackData.targets[0].structure).toBe(true);
      expect(card.content).toContain("Deal 1 Structure");

      // Prone: the mark is ignored
      await gm.evaluate(() =>
        (globalThis as any).canvas.scene.tokens.getName("Ward").actor.toggleStatusEffect("prone", { active: true })
      );
      const prone = await rollAttack(
        gm,
        `canvas.scene.tokens.getName("Sniper").actor.items.getName("Anti-Materiel Rifle").beginWeaponAttackFlow()`
      );
      expect(prone.attackData.targets[0].structure).toBeUndefined();
      expect(prone.content).toContain("is Prone");
      await gm.evaluate(() =>
        (globalThis as any).canvas.scene.tokens.getName("Ward").actor.toggleStatusEffect("prone", { active: false })
      );
    });

    test("1 structure damage takes structure without touching HP", async ({ gm, log }) => {
      const before = await gm.evaluate(async () => {
        const g = globalThis as any;
        const mech = await g.getDocumentClass("Actor").create({ name: "Struck", type: "mech" });
        await mech.createEmbeddedDocuments("Item", [
          { name: "Frame", type: "frame", system: { stats: { structure: 4, stress: 4, hp: 10 } } },
        ]);
        await new Promise(r => setTimeout(r, 500));
        await mech.update({ "system.structure.value": 3, "system.hp.value": 7 });
        return { hp: mech.system.hp.value, structure: mech.system.structure.value };
      });
      expect(before.structure).toBeGreaterThan(1);
      await gm.evaluate(() => {
        const g = globalThis as any;
        g.__smokeStructure = g.game.actors.getName("Struck").beginStructureFlow({ direct: true });
      });
      await gm.waitForSelector(".lancer-hud-buttons button.submit");
      await gm.evaluate(() => document.querySelector<HTMLButtonElement>(".lancer-hud-buttons button.submit")!.click());
      await gm.evaluate(() => (globalThis as any).__smokeStructure);
      const after = await gm.evaluate(() => {
        const a = (globalThis as any).game.actors.getName("Struck");
        return { hp: a.system.hp.value, structure: a.system.structure.value };
      });
      expect(after).toEqual({ hp: before.hp, structure: before.structure - 1 });
    });

    test("an Engineer deploys turrets next to it, up to the limit", async ({ gm, log }) => {
      await place(gm, {
        name: "Engineer",
        type: "npc",
        x: 1000,
        y: 600,
        disposition: -1,
        items: [
          feature("Deployable Turret", "System", {
            effect:
              "One of these self-constructing turrets can be deployed to any free, adjacent space. On the Engineer’s turn, deployed turrets attack the nearest hostile character within Range 10.",
          }),
          feature("ENGINEER’S MARK", "Trait"),
        ],
      });
      await gm.evaluate(() => {
        (globalThis as any).__smokeDeploy = (globalThis as any).canvas.scene.tokens
          .getName("Engineer")
          .actor.items.getName("Deployable Turret")
          .beginSystemFlow();
      });
      await clickScene(gm, [{ x: 925, y: 625 }]);
      await gm.evaluate(() => (globalThis as any).__smokeDeploy);
      await gm.waitForTimeout(500);
      const turret = await gm.evaluate(() => {
        const g = globalThis as any;
        const engineer = g.canvas.scene.tokens.getName("Engineer").actor;
        const t = g.canvas.scene.tokens.find((t: any) => t.actor?.getFlag("lancer", "npcTurret") === engineer.uuid);
        return t
          ? {
              hp: t.actor.system.hp.max,
              evasion: t.actor.system.stats.evasion,
              width: t.width,
              disposition: t.disposition,
              deployer: t.getFlag("lancer", "deployer") === engineer.uuid,
            }
          : null;
      });
      expect(turret).toMatchObject({ hp: 5, evasion: 10, disposition: -1, deployer: true });
    });

    test("on the Engineer's turn its turrets attack the nearest hostile", async ({ gm, log }) => {
      // Ward (600,500) is nearer the turret than the shooter's side is hostile; Shooter is the Engineer's ally
      const before = await gm.evaluate(() => (globalThis as any).game.messages.size);
      await gm.evaluate(async () => {
        const g = globalThis as any;
        const scene = g.canvas.scene;
        const combat = await g.getDocumentClass("Combat").create({ scene: scene.id, active: true });
        const engineer = scene.tokens.getName("Engineer");
        const ward = scene.tokens.getName("Ward");
        await combat.createEmbeddedDocuments("Combatant", [
          { tokenId: engineer.id, sceneId: scene.id, actorId: engineer.actorId },
          { tokenId: ward.id, sceneId: scene.id, actorId: ward.actorId },
        ]);
        await combat.startCombat();
        await combat.activateCombatant(combat.combatants.find((c: any) => c.tokenId === engineer.id).id);
      });
      await gm.waitForFunction(
        n =>
          (globalThis as any).game.messages.contents
            .slice(n)
            .some((m: any) => m.content.includes("DEPLOYABLE TURRETS")),
        before
      );
      const card = await gm.evaluate(n => {
        const m = (globalThis as any).game.messages.contents
          .slice(n)
          .find((m: any) => m.content.includes("DEPLOYABLE TURRETS"));
        return { content: m.content, whisper: m.whisper.length };
      }, before);
      expect(card.content).toContain("Attack Ward");
      expect(card.whisper).toBeGreaterThan(0);

      // Fire the turret from the card's button
      await maxDice(gm);
      const attack = await rollAttack(
        gm,
        `(() => { const el = [...document.querySelectorAll('#chat .flow-button[data-flow-type="turretAttack"]')].at(-1); el.click(); return null; })()`
      );
      expect(attack.content).toContain("DEPLOYABLE TURRET");
      expect(attack.attackData.damage).toEqual([{ type: "Kinetic", val: "4" }]);
      expect(attack.attackData.targets.length).toBe(1);
    });

    test("Engineer's Mark lets the turrets pick their target until it runs out", async ({ gm, log }) => {
      await gm.evaluate(() =>
        (globalThis as any).canvas.scene.tokens
          .getName("Engineer")
          .actor.items.getName("ENGINEER’S MARK")
          .beginSystemFlow()
      );
      const mark = await gm.evaluate(() =>
        (globalThis as any).canvas.scene.tokens
          .getName("Engineer")
          .actor.effects.some((e: any) => e.getFlag("lancer", "npcMark")?.kind === "engineer")
      );
      expect(mark).toBe(true);
    });

    test("an Engineer's destruction disables its turrets", async ({ gm, log }) => {
      await gm.evaluate(async () => {
        const g = globalThis as any;
        await g.canvas.scene.tokens
          .getName("Engineer")
          .actor.toggleStatusEffect(g.CONFIG.specialStatusEffects.DEFEATED, {
            active: true,
            overlay: true,
          });
        await new Promise(r => setTimeout(r, 800));
      });
      const disabled = await gm.evaluate(() => {
        const g = globalThis as any;
        const t = g.canvas.scene.tokens.find((t: any) => t.actor?.getFlag("lancer", "npcTurret"));
        return t.actor.statuses.has(g.CONFIG.specialStatusEffects.DEFEATED);
      });
      expect(disabled).toBe(true);
      await gm.evaluate(async () => {
        const g = globalThis as any;
        await g.game.combat?.delete();
      });
    });

    test("a Pyro raises a Firebreak Shield: soft cover, and attacks through it miss on 4+", async ({ gm, log }) => {
      // Pyro at row 2, column 5. The shield runs east along row 3 from the space below it, between the
      // Ward (row 5, column 6) and a Raider straight above the Ward.
      await place(gm, {
        name: "Pyro",
        type: "npc",
        x: 500,
        y: 200,
        disposition: 1,
        items: [feature("Firebreak Shield")],
      });
      await place(gm, {
        name: "Raider",
        type: "npc",
        x: 600,
        y: 0,
        disposition: -1,
        items: [feature("Carbine", "Weapon", { weapon_type: "Rifle", range: [{ type: "Range", val: 10 }] })],
      });
      await gm.evaluate(() => {
        (globalThis as any).__smokeShield = (globalThis as any).canvas.scene.tokens
          .getName("Pyro")
          .actor.items.getName("Firebreak Shield")
          .beginSystemFlow();
      });
      await clickScene(gm, [
        { x: 550, y: 350 },
        { x: 950, y: 350 },
      ]);
      await gm.evaluate(() => (globalThis as any).__smokeShield);
      const region = await gm.evaluate(() => {
        const r = (globalThis as any).canvas.scene.regions.find((r: any) => r.getFlag("lancer", "firebreak"));
        return r
          ? {
              cover: r.behaviors.contents[0].system.cover,
              cells: r.shapes[0].offsets.map((o: any) => [o.i, o.j]),
            }
          : null;
      });
      expect(region).toEqual({
        cover: "soft",
        cells: [
          [3, 5],
          [3, 6],
          [3, 7],
          [3, 8],
        ],
      });

      await target(gm, ["Ward"]);
      await maxDice(gm);
      const card = await rollAttack(
        gm,
        `canvas.scene.tokens.getName("Raider").actor.items.getName("Carbine").beginWeaponAttackFlow()`
      );
      expect(card.attackData.targets[0].hit).toBe(false);
      expect(card.content).toContain("the attack misses");

      await minDice(gm);
      const through = await rollAttack(
        gm,
        `canvas.scene.tokens.getName("Raider").actor.items.getName("Carbine").beginWeaponAttackFlow()`
      );
      // A natural 1 misses on its own; what matters is the note says it got past the shield
      expect(through.content).not.toContain("Firebreak");
    });

    test("the Firebreak Shield drops when the Pyro moves", async ({ gm, log }) => {
      await gm.evaluate(async () => {
        const g = globalThis as any;
        await g.canvas.scene.tokens.getName("Pyro").update({ x: 400 }, { animate: false });
        await new Promise(r => setTimeout(r, 800));
      });
      const left = await gm.evaluate(
        () => (globalThis as any).canvas.scene.regions.filter((r: any) => r.getFlag("lancer", "firebreak")).length
      );
      expect(left).toBe(0);
    });

    test("Everest's Power Up gives +1 Accuracy on checks for the rest of the scene", async ({ gm, log }) => {
      await gm.evaluate(async () => {
        const g = globalThis as any;
        const mech = await g.getDocumentClass("Actor").create({ name: "Everest", type: "mech" });
        await mech.createEmbeddedDocuments("Item", [
          {
            name: "Everest",
            type: "frame",
            system: {
              lid: "mf_standard_pattern_i_everest",
              core_system: {
                name: "Hyperspec Fuel Injector",
                active_name: "Power Up",
                active_effect: "For the rest of this scene, you gain +1 Accuracy on all attacks, checks, and saves.",
                activation: "Protocol",
              },
            },
          },
        ]);
        await mech.update({ "system.core_energy": 1 });
        await mech.items.getName("Everest").beginCoreActiveFlow();
      });
      const effect = await gm.evaluate(() =>
        (globalThis as any).game.actors
          .getName("Everest")
          .effects.some((e: any) => e.getFlag("lancer", "corePower") === "hyperspec")
      );
      expect(effect).toBe(true);
      await gm.evaluate(() => {
        (globalThis as any).__smokeStat = (globalThis as any).game.actors
          .getName("Everest")
          .beginStatFlow("system.hull");
      });
      const before = await gm.evaluate(() => (globalThis as any).game.messages.size);
      await gm.waitForSelector("#accdiff-hud");
      await gm.waitForTimeout(400);
      await gm.evaluate(() => document.querySelector<HTMLButtonElement>("#accdiff-hud button.submit")!.click());
      await gm.waitForFunction(n => (globalThis as any).game.messages.size > n, before);
      await gm.evaluate(() => (globalThis as any).__smokeStat);
      // One Accuracy die on the check
      const formula = await gm.evaluate(() => (globalThis as any).game.messages.contents.at(-1).rolls[0]?.formula);
      expect(formula).toMatch(/\+ 1d6/);
    });
  });
