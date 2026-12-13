import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

/** The Bombard: Cluster Munitions' damage per extra target, and Earthshaker Shells' saves and debris. */

// With Lancer Weapon FX enabled, Sequencer reports each missing JB2A file
const MISSING_FX_ASSETS =
  /jb2a|could not find|not found in database|Sequencer \| Database|reading 'baseTexture'\)[\s\S]*sequencer\.js/i;

/** Wait for a placement ghost, then click the centre of a space. */
async function clickCell(gm: Page, i: number, j: number) {
  await gm.waitForFunction(() => (globalThis as any).canvas.tokens.preview.children.length > 0);
  await gm.evaluate(
    ({ i, j }) => {
      const g = globalThis as any;
      const view = g.canvas.app.view as HTMLCanvasElement;
      const { x, y } = g.canvas.clientCoordinatesFromCanvas(g.canvas.grid.getCenterPoint({ i, j }));
      const init = { clientX: x, clientY: y, bubbles: true, cancelable: true, pointerId: 1, isPrimary: true };
      view.dispatchEvent(new PointerEvent("pointermove", init));
      view.dispatchEvent(new PointerEvent("pointerdown", { ...init, button: 0, buttons: 1 }));
    },
    { i, j }
  );
  await gm.waitForTimeout(300);
}

/** Roll the cannon's damage against these tokens; what each took and the card. */
async function cannon(gm: Page, names: string[]) {
  const before = await gm.evaluate(names => {
    const g = globalThis as any;
    for (const t of g.canvas.tokens.placeables) t.setTarget(names.includes(t.name), { releaseOthers: false });
    g.__smokeFlow = g.game.actors.getName("Bombard").items.getName("Cannon").beginDamageFlow();
    return g.game.messages.size as number;
  }, names);
  await gm.waitForSelector("#damage-hud");
  await gm.waitForTimeout(400);
  await gm.evaluate(() => document.querySelector<HTMLButtonElement>("#damage-hud button.submit")!.click());
  await gm.waitForFunction(n => (globalThis as any).game.messages.size > n, before);
  await gm.evaluate(() => (globalThis as any).__smokeFlow);
  return gm.evaluate(n => {
    const m = (globalThis as any).game.messages.contents.slice(n).find((m: any) => m.getFlag("lancer", "damageData"));
    const data = m.getFlag("lancer", "damageData");
    return {
      content: m.content as string,
      totals: data.targetDamageResults.map((t: any) =>
        t.damage.reduce((a: number, d: any) => a + d.amount, 0)
      ) as number[],
    };
  }, before);
}

async function earthshaker(gm: Page) {
  await gm.evaluate(() => {
    const g = globalThis as any;
    const item = g.game.actors.getName("Bombard").items.getName("Earthshaker Shells");
    g.__smokeFlow = item.beginSystemFlow();
  });
}

const debris = (gm: Page) =>
  gm.evaluate(() =>
    (globalThis as any).canvas.scene.regions.contents
      .filter((r: any) => r.getFlag("lancer", "earthshakerDebris"))
      .map((r: any) => ({ offsets: r.shapes[0].offsets, cover: r.behaviors.contents[0].system.cover }))
  );

test.describe
  .serial("Bombard", () => {
    test.beforeEach(({ log }) => log.allow(MISSING_FX_ASSETS));

    test("set up a Bombard and targets", async ({ gm }) => {
      await gm.evaluate(async () => {
        const g = globalThis as any;
        const Actor = g.getDocumentClass("Actor");
        const proto = { prototypeToken: { actorLink: true } };
        await Actor.create([
          { name: "Bombard", type: "npc", ...proto },
          { name: "Near A", type: "npc", ...proto },
          { name: "Near B", type: "npc", ...proto },
          { name: "Lurker", type: "npc", ...proto },
          { name: "Far", type: "npc", ...proto },
        ]);
        const damage = [
          [{ type: "Explosive", val: "5" }],
          [{ type: "Explosive", val: "5" }],
          [{ type: "Explosive", val: "5" }],
        ];
        const bombard = g.game.actors.getName("Bombard");
        await bombard.update({ "system.tier": 2 });
        await bombard.createEmbeddedDocuments("Item", [
          {
            name: "Cannon",
            type: "npc_feature",
            system: { type: "Weapon", weapon_type: "Cannon", range: [{ type: "Range", val: 20 }], damage },
          },
          {
            name: "Cluster Munitions",
            type: "npc_feature",
            system: {
              type: "Trait",
              effect:
                "The Bombard\u2019s attacks deal +{2/3/4} damage to all targets for each target beyond the first.",
            },
          },
          {
            name: "Earthshaker Shells",
            type: "npc_feature",
            system: {
              lid: "npcf_earthshaker_shells_bombard",
              type: "System",
              charged: true,
              tags: [{ lid: "tg_recharge", val: "6" }],
              effect:
                "When attacking with the Bombard Cannon, the Bombard may also fire a special earthshaker shell. In addition to any damage, characters within Burst 3 of the targeted space must succeed on a Hull save or be knocked Prone. Debris or broken earth is thrown up by the impact, creating two Size 1 segments of hard cover in free spaces of the Bombard\u2019s choice (within the affected area).",
            },
          },
        ]);
        const scene = await g.getDocumentClass("Scene").create({
          name: "Bombard",
          width: 2000,
          height: 1000,
          padding: 0,
          grid: { size: 100, type: 1 },
        });
        await scene.view();
        await new Promise(r => setTimeout(r, 1_000));
        const at: [string, number, number, boolean][] = [
          ["Bombard", 100, 400, false],
          ["Near A", 800, 400, false],
          ["Near B", 1100, 400, false],
          ["Lurker", 900, 600, true],
          ["Far", 1600, 400, false],
        ];
        const tokens = [];
        for (const [name, x, y, hidden] of at) {
          tokens.push((await g.game.actors.getName(name).getTokenDocument({ x, y, hidden })).toObject());
        }
        await scene.createEmbeddedDocuments("Token", tokens);
        await g.canvas.animatePan({ x: 1000, y: 500, scale: 0.5, duration: 0 });
        await new Promise(r => setTimeout(r, 500));
      });
    });

    test("Cluster Munitions: +3 at tier 2 to every target, for each one past the first", async ({ gm }) => {
      const one = await cannon(gm, ["Near A"]);
      expect(one.totals).toEqual([5]);
      expect(one.content).not.toContain("Cluster Munitions");
      const three = await cannon(gm, ["Near A", "Near B", "Far"]);
      expect(three.totals).toEqual([11, 11, 11]);
      expect(three.content).toContain("Cluster Munitions");
    });

    test("Earthshaker Shells: cancelling the debris keeps the shell", async ({ gm }) => {
      await earthshaker(gm);
      await clickCell(gm, 4, 10);
      await gm.waitForFunction(() => (globalThis as any).canvas.tokens.preview.children.length > 0);
      await gm.evaluate(() =>
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
      );
      await gm.evaluate(() => (globalThis as any).__smokeFlow);
      expect(await debris(gm)).toHaveLength(0);
      const charged = await gm.evaluate(
        () => (globalThis as any).game.actors.getName("Bombard").items.getName("Earthshaker Shells").system.charged
      );
      expect(charged).toBe(true);
    });

    test("Earthshaker Shells: saves for everyone within 3, and two spaces of hard cover", async ({ gm }) => {
      const before = await gm.evaluate(() => {
        const g = globalThis as any;
        for (const t of g.canvas.tokens.placeables) t.setTarget(t.name === "Far", { releaseOthers: false });
        return g.game.messages.size as number;
      });
      await earthshaker(gm);
      await clickCell(gm, 4, 10);
      await clickCell(gm, 4, 8); // Near A stands here
      await clickCell(gm, 4, 15); // Outside the area
      await clickCell(gm, 3, 9);
      await clickCell(gm, 3, 9); // Already debris
      await clickCell(gm, 5, 9);
      await gm.evaluate(() => (globalThis as any).__smokeFlow);
      expect(await debris(gm)).toEqual([
        { offsets: [{ i: 3, j: 9 }], cover: "hard" },
        { offsets: [{ i: 5, j: 9 }], cover: "hard" },
      ]);
      const after = await gm.evaluate(n => {
        const g = globalThis as any;
        const card = g.game.messages.contents.slice(n).at(-1).content as string;
        return {
          card: card.match(/lancer-effect-actions[\s\S]*$/)?.[0] ?? "",
          targets: [...g.game.user.targets].map((t: any) => t.name),
          charged: g.game.actors.getName("Bombard").items.getName("Earthshaker Shells").system.charged,
        };
      }, before);
      expect(after.card.match(/data-flow-type="effectSave"/g)).toHaveLength(2);
      expect(after.card).toContain("Near A");
      expect(after.card).toContain("Near B");
      expect(after.card).not.toContain("Lurker");
      expect(after.card).not.toContain("Far");
      expect(after.card).toContain("Prone");
      // The cannon's own targets are untouched, and the shell is spent
      expect(after.targets).toEqual(["Far"]);
      expect(after.charged).toBe(false);
    });

    test("Earthshaker Shells on a hex map", async ({ gm }) => {
      await gm.evaluate(async () => {
        const g = globalThis as any;
        const scene = await g.getDocumentClass("Scene").create({
          name: "Bombard Hex",
          width: 2000,
          height: 1000,
          padding: 0,
          grid: { size: 100, type: g.CONST.GRID_TYPES.HEXODDR },
        });
        await scene.view();
        await new Promise(r => setTimeout(r, 1_000));
        const place = async (name: string, i: number, j: number) => {
          const { x, y } = g.canvas.grid.getTopLeftPoint({ i, j });
          return (await g.game.actors.getName(name).getTokenDocument({ x, y })).toObject();
        };
        await scene.createEmbeddedDocuments("Token", [
          await place("Bombard", 4, 1),
          await place("Near A", 4, 13), // 3 spaces from the target
          await place("Far", 4, 14), // 4 spaces
        ]);
        await g.game.actors.getName("Bombard").items.getName("Earthshaker Shells").update({ "system.charged": true });
        await g.canvas.animatePan({ x: 1000, y: 450, scale: 0.5, duration: 0 });
        await new Promise(r => setTimeout(r, 500));
      });
      await earthshaker(gm);
      await clickCell(gm, 4, 10);
      await clickCell(gm, 4, 14); // Outside the area
      await clickCell(gm, 4, 13); // Near A stands here
      await clickCell(gm, 3, 9);
      await clickCell(gm, 5, 11);
      await gm.evaluate(() => (globalThis as any).__smokeFlow);
      expect(await debris(gm)).toEqual([
        { offsets: [{ i: 3, j: 9 }], cover: "hard" },
        { offsets: [{ i: 5, j: 11 }], cover: "hard" },
      ]);
      const card = await gm.evaluate(() => {
        const content = (globalThis as any).game.messages.contents.at(-1).content as string;
        return content.match(/lancer-effect-actions[\s\S]*$/)?.[0] ?? "";
      });
      expect(card.match(/data-flow-type="effectSave"/g)).toHaveLength(1);
      expect(card).toContain("Near A");
    });
  });
