import { LANCER } from "./config";

import BaseGrid = foundry.grid.BaseGrid;
type Point = Canvas.Point;

declare module "fvtt-types/configuration" {
  interface DocumentClassConfig {
    Token: typeof LancerTokenDocument;
  }

  interface PlaceableObjectClassConfig {
    Token: typeof LancerToken;
  }

  interface FlagConfig {
    Token: {
      lancer: {
        manual_token_size?: boolean | undefined;
        manual_sight?: boolean | undefined;
      };
    };
  }
}

/**
 * Extend the base TokenDocument class to implement system-specific HP bar logic.
 */
export class LancerTokenDocument extends TokenDocument {
  /**
   * Whether the prepared vision came from Sensors. Declared rather than initialized: data is
   * prepared inside the base constructor, before field initializers would run.
   */
  declare _sensorSight: boolean | undefined;

  _initializeSource(
    data: TokenDocument.CreateData,
    options: foundry.abstract.DataModel.InitializeSourceOptions
  ): TokenDocument.Source {
    if (this.parent?.grid.isGridless) data.shape ??= CONST.TOKEN_SHAPES.ELLIPSE_1;
    return super._initializeSource(data, options);
  }

  protected override _preCreate(
    data: TokenDocument.CreateData,
    options: TokenDocument.Database.PreCreateOptions,
    user: User.Implementation
  ): Promise<boolean | void> {
    if (
      game.settings.get(game.system.id, LANCER.setting_automation).token_size &&
      !this.getFlag(game.system.id, "manual_token_size")
    ) {
      const new_size = Math.max(1, this.actor?.system.size ?? 1);
      this.updateSource({ width: new_size, height: new_size });
    }
    return super._preCreate(data, options, user);
  }

  /**
   * How far the token sees, in scene distance units: its actor's Sensors. Null when the system
   * leaves the token's vision alone (the automation is off, the token's vision is set by hand, or
   * the actor has no Sensors).
   */
  sensorSightRange(): number | null {
    const automation = game.settings.get(game.system.id, LANCER.setting_automation) as any;
    if (!automation?.token_sight || this.getFlag(game.system.id, "manual_sight")) return null;
    const sensors = (this.actor?.system as any)?.sensor_range;
    if (typeof sensors !== "number" || !(sensors > 0)) return null;
    return sensors * (this.parent?.grid.distance ?? 1);
  }

  /**
   * Sensors set the token's vision: it sees out to that range from its edge, in light or dark,
   * and no further. Foundry measures vision range from the token's edge, as Lancer does.
   */
  protected override _prepareDetectionModes(): void {
    const range = this.sensorSightRange();
    this._sensorSight = range !== null;
    if (range !== null) {
      this.sight.enabled = true;
      this.sight.range = range;
      (this.detectionModes as any).basicSight = { enabled: true, range };
      (this.detectionModes as any).lightPerception = { enabled: true, range };
    }
    super._prepareDetectionModes();
  }

  /** Re-prepare the token and its vision source when its sensor-based vision is out of date. */
  refreshSensorSight(): void {
    const range = this.sensorSightRange();
    const stale =
      range === null
        ? !!this._sensorSight
        : !this._sensorSight || (this.detectionModes as any)?.basicSight?.range !== range;
    if (!stale) return;
    this.reset();
    if (this.rendered) (this.object as any)?.initializeSources();
  }

  _onRelatedUpdate(update: any, options: any) {
    super._onRelatedUpdate(update, options);
    this.refreshSensorSight();

    if (
      game.settings.get(game.system.id, LANCER.setting_automation).token_size &&
      !this.getFlag(game.system.id, "manual_token_size")
    ) {
      let new_size = this.actor ? Math.max(1, this.actor.system.size) : undefined;
      if (this.isOwner && this.id && new_size !== undefined && (this.width !== new_size || this.height !== new_size)) {
        this.update({ width: new_size, height: new_size });
      }
    }
  }

  /**
   * Calculate the range between this and other, accounting for occupied spaces
   * and size
   * @param other   Target to check against
   * @returns The range in grid units.
   */
  computeRange(other: LancerTokenDocument, data: unknown = {}, otherData: unknown = {}): number {
    const grid = this.parent?.grid ?? canvas.grid;
    if (!grid || !canvas.ready) throw new Error("Canvas not ready");
    if (!this.object || !other.object) throw new Error("Tokens not drawn to canvas");

    if (grid.isGridless) {
      const c2c = grid.measurePath([this.object.center, other.object.center], {}).distance;
      return c2c - (this.width! + other.width!) / 2 + 1;
    } else {
      const distances = (this.getOccupiedGridSpaceOffsets(data) as BaseGrid.Offset[]).flatMap(s =>
        (other.getOccupiedGridSpaceOffsets(otherData) as BaseGrid.Offset[]).map(
          t => grid.measurePath([s, t], {}).spaces
        )
      );
      return Math.min(...distances);
    }
  }
}

/**
 * Extend the base Token class to implement additional system-specific logic.
 */
export class LancerToken extends foundry.canvas.placeables.Token {
  /**
   * Returns a Set of Points corresponding to the grid space center points that
   * the token occupies.
   * @deprecated Since v13
   */
  getOccupiedSpaces(): Point[] {
    foundry.utils.logCompatibilityWarning(
      "getOccupiedSpaces is deprecated in favor of the core getOccupiedGridSpaceOffsets",
      { since: 13, until: 14 }
    );
    return this.document
      .getOccupiedGridSpaceOffsets()
      ?.map(o => canvas.grid?.getCenterPoint(o))
      .filter(p => p != null);
  }
}

/** Bring the vision of the tokens on every scene in line with the sensor-vision automation. */
export function refreshTokenSight(): void {
  for (const scene of game.scenes ?? []) {
    for (const token of scene.tokens) (token as LancerTokenDocument).refreshSensorSight();
  }
}

export function extendTokenConfig(app: foundry.applications.sheets.TokenConfig, html: HTMLElement) {
  const { token_size, token_sight } = game.settings.get(game.system.id, LANCER.setting_automation) as any;
  const token = <LancerTokenDocument>app.token;
  if (token_size) {
    addManualLock(html, token, "manual_token_size", "lancer.tokenConfig.manual_token_size.hint", [
      "input[name=width]",
      "[name=height]",
    ]);
  }
  if (token_sight) {
    addManualLock(html, token, "manual_sight", "lancer.tokenConfig.manual_sight.hint", [
      "[name='sight.enabled']",
      "[name='sight.range']",
    ]);
  }
}

/**
 * Put a lock checkbox before the label of the first of the given fields. While it is unticked the
 * system sets those fields, so they are disabled.
 */
function addManualLock(
  html: HTMLElement,
  token: LancerTokenDocument,
  flag: "manual_token_size" | "manual_sight",
  hint: string,
  selectors: string[]
) {
  const inputs = selectors.map(sel => html.querySelector<HTMLInputElement>(sel));
  if (inputs.some(i => !i)) return;
  const first = inputs[0]!;
  const group = first.closest(".form-group");
  if (!group || group.querySelector(`input[name="flags.${game.system.id}.${flag}"]`)) return;
  const manual = token.getFlag(game.system.id, flag) ?? false;

  const lock = foundry.applications.fields.createCheckboxInput({
    name: `flags.${game.system.id}.${flag}`,
    dataset: { tooltip: hint },
    classes: `lock icon ${game.system.id}`,
    value: manual,
  });
  group.querySelector("label")?.before(lock);

  const setDisabled = (disabled: boolean) => inputs.forEach(i => (i!.disabled = disabled));
  lock.addEventListener("change", ev => setDisabled(!(ev.currentTarget as HTMLInputElement).checked));
  setDisabled(!manual);
}
