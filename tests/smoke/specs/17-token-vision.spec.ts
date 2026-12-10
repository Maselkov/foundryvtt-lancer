import { expect, test } from "../fixtures";

/**
 * New scenes start with token vision off unless the world setting turns it on; a scene created with
 * its own value keeps it. A token sees out to its actor's Sensors, follows Sensors as they change,
 * and is left alone when its vision is set by hand or the automation is off.
 */
test("scene token vision defaults to off, and the setting turns it on", async ({ gm }) => {
  const result = await gm.evaluate(async () => {
    const g = globalThis as any;
    const plain = await g.Scene.create({ name: "Vision default" });
    const explicit = await g.Scene.create({ name: "Vision explicit", tokenVision: true });
    await g.game.settings.set("lancer", "sceneTokenVision", true);
    const enabled = await g.Scene.create({ name: "Vision setting on" });
    await g.game.settings.set("lancer", "sceneTokenVision", false);
    const out = {
      plain: plain.tokenVision,
      explicit: explicit.tokenVision,
      enabled: enabled.tokenVision,
    };
    await g.Scene.deleteDocuments([plain.id, explicit.id, enabled.id]);
    return out;
  });
  expect(result).toEqual({ plain: false, explicit: true, enabled: true });
});

test("token sight follows the actor's Sensors", async ({ gm }) => {
  test.setTimeout(120_000);
  const sceneId = await gm.evaluate(async () => {
    const g = globalThis as any;
    const scene = await g.Scene.create({
      name: "Vision smoke",
      width: 3000,
      height: 3000,
      tokenVision: true,
      grid: { type: g.CONST.GRID_TYPES.HEXODDR, size: 100, distance: 5, units: "ft" },
    });
    await scene.activate();
    return scene.id;
  });
  await gm.waitForFunction(
    id => (globalThis as any).canvas.scene?.id === id && (globalThis as any).canvas.ready,
    sceneId
  );

  const result = await gm.evaluate(async () => {
    const g = globalThis as any;
    const canvas = g.canvas;
    const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
    const sightOf = (doc: any) => ({
      enabled: doc.sight.enabled,
      range: doc.sight.range,
      basic: doc.detectionModes.basicSight?.range ?? null,
      light: doc.detectionModes.lightPerception?.range ?? null,
    });

    const mech = await g.Actor.create({ name: "Vision Everest", type: "mech" });
    const frame = await g.game.lancer.fromLid("mf_standard_pattern_i_everest");
    if (!frame) throw new Error("Everest frame not found: did the content spec run?");
    const [owned] = await mech.createEmbeddedDocuments("Item", [frame.toObject()]);
    await mech.update({ "system.loadout.frame": owned.id });
    const sensors = mech.system.sensor_range;

    const start = canvas.grid.getTopLeftPoint({ i: 10, j: 10 });
    const [doc] = await canvas.scene.createEmbeddedDocuments("Token", [
      { actorId: mech.id, x: start.x, y: start.y, actorLink: true },
    ]);
    await wait(300);
    // A GM's token has a vision source only while controlled
    doc.object.control({ releaseOthers: true });
    await wait(300);
    const initial = { sensors, ...sightOf(doc), stored: doc._source.sight.range };
    const visionRadius = doc.object?.vision?.data?.radius ?? null;
    const expectedRadius = doc.object?.getLightRadius(sensors * 5) ?? null;

    // Sensors up by 3: the token's sight follows
    const [effect] = await mech.createEmbeddedDocuments("ActiveEffect", [
      { name: "Sensor boost", changes: [{ key: "system.sensor_range", type: "add", mode: 2, value: "3" }] },
    ]);
    await wait(300);
    const boosted = { sensors: mech.system.sensor_range, ...sightOf(doc) };
    const boostedRadius = doc.object?.vision?.data?.radius ?? null;
    await effect.delete();
    await wait(300);
    const restored = sightOf(doc);

    // Vision set by hand: the token's own values stand
    await doc.update({ "sight.enabled": true, "sight.range": 2, "flags.lancer.manual_sight": true });
    await wait(300);
    const manual = sightOf(doc);
    await doc.update({ "flags.lancer.manual_sight": false });
    await wait(300);
    const automatic = sightOf(doc);

    // Automation off: back to the token's own values; on again: Sensors
    const automation = g.game.settings.get("lancer", "automationOptions");
    await g.game.settings.set("lancer", "automationOptions", { ...automation.toObject(), token_sight: false });
    await wait(300);
    const off = sightOf(doc);
    await g.game.settings.set("lancer", "automationOptions", { ...automation.toObject(), token_sight: true });
    await wait(300);
    const on = sightOf(doc);

    await mech.delete();
    return { initial, visionRadius, expectedRadius, boosted, boostedRadius, restored, manual, automatic, off, on };
  });

  await gm.evaluate(id => (globalThis as any).game.scenes.get(id)?.delete(), sceneId);

  const s = result.initial.sensors;
  expect(s).toBeGreaterThan(0);
  // Sensors are in spaces; the scene measures 5 ft per space
  expect(result.initial).toMatchObject({ enabled: true, range: s * 5, basic: s * 5, light: s * 5, stored: 0 });
  expect(result.visionRadius).toBeCloseTo(result.expectedRadius!, 0);
  expect(result.boosted).toMatchObject({ sensors: s + 3, range: (s + 3) * 5, basic: (s + 3) * 5 });
  expect(result.boostedRadius).toBeGreaterThan(result.visionRadius!);
  expect(result.restored).toMatchObject({ range: s * 5, basic: s * 5 });
  expect(result.manual).toMatchObject({ enabled: true, range: 2, basic: 2, light: Infinity });
  expect(result.automatic).toMatchObject({ range: s * 5, basic: s * 5 });
  expect(result.off).toMatchObject({ enabled: true, range: 2 });
  expect(result.on).toMatchObject({ range: s * 5, basic: s * 5 });
});

test("the token config locks sight fields while Sensors set them", async ({ gm }) => {
  const result = await gm.evaluate(async () => {
    const g = globalThis as any;
    const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
    const scene = await g.Scene.create({ name: "Vision config" });
    const actor = await g.Actor.create({ name: "Vision Pilot", type: "pilot" });
    const [doc] = await scene.createEmbeddedDocuments("Token", [{ actorId: actor.id, x: 0, y: 0 }]);
    const sheet = doc.sheet;
    await sheet.render({ force: true });
    await wait(500);
    const el = sheet.element as HTMLElement;
    const lock = el.querySelector<HTMLInputElement>('input[name="flags.lancer.manual_sight"]');
    const enabled = el.querySelector<HTMLInputElement>("[name='sight.enabled']");
    const range = el.querySelector<HTMLInputElement>("[name='sight.range']");
    const before = { lock: !!lock, enabledDisabled: enabled?.disabled, rangeDisabled: range?.disabled };
    lock!.checked = true;
    lock!.dispatchEvent(new Event("change"));
    const after = { enabledDisabled: enabled?.disabled, rangeDisabled: range?.disabled };
    await sheet.close();
    await actor.delete();
    await scene.delete();
    return { before, after };
  });
  expect(result.before).toEqual({ lock: true, enabledDisabled: true, rangeDisabled: true });
  expect(result.after).toEqual({ enabledDisabled: false, rangeDisabled: false });
});
