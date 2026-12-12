import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";

/**
 * Forced movement on attack and tech cards: push, pull and knockback text (and the KNOCKBACK tag)
 * get a button per hit target that shades where the target may end up and moves it there on a
 * click. Knockback goes straight away from the attacker, "in any direction" anywhere free within
 * range; players move targets they don't own through the GM. Balance Control Lockout knocks Prone,
 * or Immobilizes a target that already is, once per scene.
 */

// With Lancer Weapon FX enabled, Sequencer reports each missing JB2A file
const MISSING_FX_ASSETS =
  /jb2a|could not find|not found in database|Sequencer \| Database|reading 'baseTexture'\)[\s\S]*sequencer\.js/i;

const PLAYER = "Forced Move Player";
const LOCKOUT =
  "<p>Push your target 2 spaces in any direction and knock them Prone. If they are already Prone, they become Immobilized until the end of their next turn. You may only Immobilize each character this way 1/scene.</p>";

async function pinD20(page: Page, d20: number) {
  await page.evaluate(async d20 => {
    const g = globalThis as any;
    g.__smokeRandom ??= g.CONFIG.Dice.randomUniform;
    const r = (d20 - 0.5) / 20;
    g.CONFIG.Dice.randomUniform = () => r;
    if ((await new g.Roll("1d20").evaluate()).total !== d20) g.CONFIG.Dice.randomUniform = () => 1 - r;
  }, d20);
}

async function unpinD20(page: Page) {
  await page.evaluate(() => {
    const g = globalThis as any;
    if (g.__smokeRandom) g.CONFIG.Dice.randomUniform = g.__smokeRandom;
  });
}

/** Make a scene with the shover, its target and a bystander, and view it. */
async function makeScene(gm: Page, name: string, gridType: number, tokens: Record<string, { i: number; j: number }>) {
  const id = await gm.evaluate(
    async ({ name, gridType, tokens }) => {
      const g = globalThis as any;
      const scene = await g.getDocumentClass("Scene").create({
        name,
        width: 1500,
        height: 1200,
        padding: 0,
        grid: { size: 100, type: gridType },
      });
      await scene.activate();
      await scene.view();
      for (let i = 0; i < 50 && !(g.canvas.ready && g.canvas.scene?.id === scene.id); i++) {
        await new Promise(r => setTimeout(r, 100));
      }
      const docs = await Promise.all(
        Object.entries(tokens).map(async ([actor, cell]: [string, any]) => {
          const pos = g.canvas.grid.getTopLeftPoint(cell);
          return (await g.game.actors.getName(actor).getTokenDocument({ x: pos.x, y: pos.y })).toObject();
        })
      );
      await scene.createEmbeddedDocuments("Token", docs);
      for (let i = 0; i < 20 && scene.tokens.some((t: any) => !t.object); i++) {
        await new Promise(r => setTimeout(r, 100));
      }
      return scene.id as string;
    },
    { name, gridType, tokens }
  );
  await gm.waitForFunction(id => (globalThis as any).canvas.scene?.id === id && (globalThis as any).canvas.ready, id);
  return id;
}

/** Target one token by actor name, attack with a feature, and wait for its card. */
async function attack(page: Page, feature: string, how: "weapon" | "tech", target: string) {
  const before = await page.evaluate(() => (globalThis as any).game.messages.size);
  await pinD20(page, 20);
  await page.evaluate(
    ({ feature, how, target }) => {
      const g = globalThis as any;
      for (const t of g.canvas.tokens.placeables) t.setTarget(t.name === target, { releaseOthers: false });
      const item = g.game.actors.getName("Shover").items.getName(feature);
      g.__smokeFlow = how === "weapon" ? item.beginWeaponAttackFlow() : item.beginTechAttackFlow();
    },
    { feature, how, target }
  );
  await page.waitForSelector("#accdiff-hud", { state: "visible" });
  await page.evaluate(() =>
    document.querySelector<HTMLButtonElement>('#accdiff-hud button[data-button="submit"]')!.click()
  );
  await page.waitForFunction(n => (globalThis as any).game.messages.size > n, before, { timeout: 15_000 });
  await unpinD20(page);
  return page.evaluate(() => {
    const m = (globalThis as any).game.messages.contents.at(-1);
    const section = m.content.match(/lancer-effect-actions[\s\S]*$/)?.[0] ?? "";
    return {
      id: m.id as string,
      text: section.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "),
      moves: (section.match(/data-flow-type="forcedMove"/g) ?? []).length,
      applies: (section.match(/data-flow-type="applyCondition"/g) ?? []).length,
    };
  });
}

async function click(page: Page, messageId: string, flowType: string, nth = 0) {
  const sel = `[data-message-id="${messageId}"] [data-flow-type="${flowType}"]`;
  await page.waitForSelector(sel, { state: "attached" });
  await page.evaluate(({ sel, nth }) => document.querySelectorAll<HTMLElement>(sel)[nth]!.click(), { sel, nth });
}

/** Wait for the picker and count the shaded spaces. */
async function shadedSpaces(page: Page): Promise<number> {
  await page.waitForFunction(() =>
    (globalThis as any).canvas.tokens.preview.children.some((c: any) => c.getChildByName?.("forced-move-range"))
  );
  return page.evaluate(() => {
    const g = globalThis as any;
    const container = g.canvas.tokens.preview.children.find((c: any) => c.getChildByName?.("forced-move-range"));
    return container.getChildByName("forced-move-range").geometry.graphicsData.length as number;
  });
}

/** Click the centre of a grid space while picking. */
async function clickSpace(page: Page, cell: { i: number; j: number }, shift = false) {
  await page.evaluate(
    ({ cell, shift }) => {
      const g = globalThis as any;
      const view = g.canvas.app.view as HTMLCanvasElement;
      const { x, y } = g.canvas.clientCoordinatesFromCanvas(g.canvas.grid.getCenterPoint(cell));
      const init = {
        clientX: x,
        clientY: y,
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        shiftKey: shift,
      };
      view.dispatchEvent(new PointerEvent("pointermove", init));
      view.dispatchEvent(new PointerEvent("pointerdown", { ...init, button: 0, buttons: 1 }));
    },
    { cell, shift }
  );
}

async function picking(page: Page): Promise<boolean> {
  return page.evaluate(() =>
    (globalThis as any).canvas.tokens.preview.children.some((c: any) => c.getChildByName?.("forced-move-range"))
  );
}

/** The grid space a token by actor name is in, as seen by `page`. */
async function cellOf(page: Page, name: string) {
  return page.evaluate(name => {
    const g = globalThis as any;
    const t = g.canvas.scene.tokens.getName(name);
    const { i, j } = g.canvas.grid.getOffset(t.getCenterPoint({ x: t.x, y: t.y }));
    return { i, j };
  }, name);
}

async function waitForCell(page: Page, name: string, cell: { i: number; j: number }) {
  await page.waitForFunction(
    ({ name, cell }) => {
      const g = globalThis as any;
      const t = g.canvas.scene.tokens.getName(name);
      const o = g.canvas.grid.getOffset(t.getCenterPoint({ x: t.x, y: t.y }));
      return o.i === cell.i && o.j === cell.j;
    },
    { name, cell },
    { timeout: 10_000 }
  );
}

async function statuses(page: Page, name: string): Promise<string[]> {
  return page.evaluate(name => [...(globalThis as any).canvas.scene.tokens.getName(name).actor.statuses].sort(), name);
}

test.describe
  .serial("forced movement", () => {
    test.beforeEach(({ log }) => log.allow(MISSING_FX_ASSETS));

    test("set up an attacker with push, pull and knockback", async ({ gm }) => {
      await gm.evaluate(
        async ({ lockout, player }) => {
          const g = globalThis as any;
          const Actor = g.getDocumentClass("Actor");
          const [shover] = await Actor.create([
            { name: "Shover", type: "npc", prototypeToken: { actorLink: true } },
            { name: "Shoved", type: "npc", prototypeToken: { actorLink: true } },
            { name: "Bystander", type: "npc", prototypeToken: { actorLink: true } },
          ]);
          const weapon = (name: string, on_hit: string, tags: any[] = []) => ({
            name,
            type: "npc_feature",
            system: {
              type: "Weapon",
              weapon_type: "Rifle",
              range: [{ type: "Range", val: 10 }],
              damage: [
                [{ type: "Kinetic", val: "1" }],
                [{ type: "Kinetic", val: "1" }],
                [{ type: "Kinetic", val: "1" }],
              ],
              on_hit,
              tags,
            },
          });
          await shover.createEmbeddedDocuments("Item", [
            weapon("Ram Cannon", "<p>The target is knocked back 2 spaces.</p>"),
            weapon("Kick Rifle", "", [{ lid: "tg_knockback", val: "1" }]),
            weapon("Tractor Beam", "<p>Pull the target 2 spaces.</p>"),
            weapon("Shove Field", "<p>Push the target 2 spaces in any direction.</p>"),
            {
              name: "Balance Control Lockout",
              type: "npc_feature",
              system: { type: "Tech", tech_attack: true, effect: lockout },
            },
          ]);
          const user = g.game.users.getName(player) ?? (await g.User.create({ name: player, role: 1 }));
          await shover.update({ [`ownership.${user.id}`]: 3 });
        },
        { lockout: LOCKOUT, player: PLAYER }
      );
    });

    test("square grid: knockback only goes straight away from the attacker", async ({ gm }) => {
      // Shover at column 2, Shoved at 4, Bystander right behind at 7
      await makeScene(gm, "Forced square", 1, {
        Shover: { i: 5, j: 2 },
        Shoved: { i: 5, j: 4 },
        Bystander: { i: 5, j: 7 },
      });
      const card = await attack(gm, "Ram Cannon", "weapon", "Shoved");
      expect(card.moves).toBe(1);
      expect(card.text).toContain("Knockback 2");
      await click(gm, card.id, "forcedMove");
      // Columns 5 and 6, in line; the Bystander at 7 is beyond reach anyway
      expect(await shadedSpaces(gm)).toBe(2);
      // Sideways isn't away: refused, still picking
      await clickSpace(gm, { i: 6, j: 5 });
      expect(await picking(gm)).toBe(true);
      await clickSpace(gm, { i: 5, j: 6 });
      await waitForCell(gm, "Shoved", { i: 5, j: 6 });
      expect(await picking(gm)).toBe(false);

      // KNOCKBACK 1 from the tag: one space, and the Bystander right behind blocks it
      const kick = await attack(gm, "Kick Rifle", "weapon", "Shoved");
      expect(kick.text).toContain("Knockback 1");
      await click(gm, kick.id, "forcedMove");
      // Nowhere to go: no picker
      await gm.waitForTimeout(500);
      expect(await picking(gm)).toBe(false);
      expect(await cellOf(gm, "Shoved")).toEqual({ i: 5, j: 6 });
    });

    test("square grid: pulled toward, and pushed in any direction", async ({ gm }) => {
      const pull = await attack(gm, "Tractor Beam", "weapon", "Shoved");
      expect(pull.text).toContain("Pull 2");
      await click(gm, pull.id, "forcedMove");
      expect(await shadedSpaces(gm)).toBe(2);
      await clickSpace(gm, { i: 5, j: 4 });
      await waitForCell(gm, "Shoved", { i: 5, j: 4 });

      const shove = await attack(gm, "Shove Field", "weapon", "Shoved");
      expect(shove.text).toContain("Push 2 (any direction)");
      await click(gm, shove.id, "forcedMove");
      // 5x5 around it, less itself and the Shover two to its left
      expect(await shadedSpaces(gm)).toBe(23);
      await clickSpace(gm, { i: 3, j: 4 });
      await waitForCell(gm, "Shoved", { i: 3, j: 4 });
    });

    test("hex grid: knockback in a line, push in any direction", async ({ gm }) => {
      // Row-offset hexes: same row is a straight line
      await makeScene(gm, "Forced hex", 2, {
        Shover: { i: 4, j: 2 },
        Shoved: { i: 4, j: 5 },
        Bystander: { i: 8, j: 10 },
      });
      const card = await attack(gm, "Ram Cannon", "weapon", "Shoved");
      await click(gm, card.id, "forcedMove");
      expect(await shadedSpaces(gm)).toBe(2);
      await clickSpace(gm, { i: 3, j: 5 });
      expect(await picking(gm)).toBe(true);
      await clickSpace(gm, { i: 4, j: 7 });
      await waitForCell(gm, "Shoved", { i: 4, j: 7 });

      const shove = await attack(gm, "Shove Field", "weapon", "Shoved");
      await click(gm, shove.id, "forcedMove");
      // Two rings of hexes: 6 + 12
      expect(await shadedSpaces(gm)).toBe(18);
      await clickSpace(gm, { i: 2, j: 7 });
      await waitForCell(gm, "Shoved", { i: 2, j: 7 });
    });

    test("Balance Control Lockout: push 2, Prone, then Immobilized once per scene", async ({ gm }) => {
      const card = await attack(gm, "Balance Control Lockout", "tech", "Shoved");
      expect(card.moves).toBe(1);
      expect(card.applies).toBe(1);
      expect(card.text).toContain("Push 2 (any direction)");
      expect(card.text).toContain("Prone");
      expect(card.text).toContain("Immobilized");
      expect(card.text).toContain("1/scene");
      expect(await statuses(gm, "Shoved")).not.toContain("prone");
      await click(gm, card.id, "applyCondition");
      await gm.waitForFunction(() =>
        (globalThis as any).canvas.scene.tokens.getName("Shoved").actor.statuses.has("prone")
      );
      expect(await statuses(gm, "Shoved")).not.toContain("immobilized");

      // Already Prone: Immobilized instead
      const again = await attack(gm, "Balance Control Lockout", "tech", "Shoved");
      await click(gm, again.id, "applyCondition");
      await gm.waitForFunction(() =>
        (globalThis as any).canvas.scene.tokens.getName("Shoved").actor.statuses.has("immobilized")
      );

      // Only once this scene
      await gm.evaluate(async () => {
        const actor = (globalThis as any).canvas.scene.tokens.getName("Shoved").actor;
        await actor.toggleStatusEffect("immobilized", { active: false });
      });
      const third = await attack(gm, "Balance Control Lockout", "tech", "Shoved");
      await click(gm, third.id, "applyCondition");
      await gm.waitForTimeout(1_000);
      const now = await statuses(gm, "Shoved");
      expect(now).toContain("prone");
      expect(now).not.toContain("immobilized");
    });

    test("a player pushes an NPC they don't own through the GM, only where allowed", async ({ gm, browser }) => {
      test.setTimeout(180_000);
      const sceneId = await makeScene(gm, "Forced player", 1, {
        Shover: { i: 5, j: 2 },
        Shoved: { i: 5, j: 4 },
        Bystander: { i: 9, j: 12 },
      });
      const context = await browser.newContext();
      const player = await context.newPage();
      try {
        await player.goto("/join");
        await player.selectOption('select[name="userId"]', { label: PLAYER });
        await Promise.all([player.waitForURL(/\/game/), player.click('button[name="join"]')]);
        await player.waitForFunction(
          id =>
            (globalThis as any).game?.ready &&
            (globalThis as any).canvas.scene?.id === id &&
            (globalThis as any).canvas.ready,
          sceneId,
          { timeout: 60_000 }
        );
        expect(await player.evaluate(() => (globalThis as any).game.user.isGM)).toBe(false);
        expect(await player.evaluate(() => (globalThis as any).canvas.scene.tokens.getName("Shoved").isOwner)).toBe(
          false
        );

        const card = await attack(player, "Ram Cannon", "weapon", "Shoved");
        expect(card.moves).toBe(1);
        await click(player, card.id, "forcedMove");
        expect(await shadedSpaces(player)).toBe(2);
        // Players can't shift-click past the rules
        await clickSpace(player, { i: 2, j: 4 }, true);
        expect(await picking(player)).toBe(true);
        await clickSpace(player, { i: 5, j: 6 });
        await waitForCell(gm, "Shoved", { i: 5, j: 6 });
        await waitForCell(player, "Shoved", { i: 5, j: 6 });

        // A request for somewhere the card doesn't allow is ignored by the GM
        await player.evaluate(
          ({ id }) => {
            const g = globalThis as any;
            const t = g.canvas.scene.tokens.getName("Shoved");
            const shover = g.canvas.scene.tokens.getName("Shover");
            g.game.socket.emit(`system.${g.game.system.id}`, {
              action: "forcedMove",
              data: {
                tokenUuid: t.uuid,
                originUuid: shover.uuid,
                move: { kind: "knockback", distance: 2, anyDirection: false },
                to: { x: 100, y: 100 },
                messageId: id,
                userId: g.game.user.id,
              },
            });
          },
          { id: card.id }
        );
        await gm.waitForTimeout(1_000);
        expect(await cellOf(gm, "Shoved")).toEqual({ i: 5, j: 6 });
      } finally {
        await context.close();
      }
    });
  });
