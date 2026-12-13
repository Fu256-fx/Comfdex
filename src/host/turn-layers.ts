import { AppError } from "../core/errors";

export interface TurnLayer {
  id: number;
  group: boolean;
  clipped: boolean;
}

// Photoshop reports siblings top first. Group the selection in one native
// operation so layer masks, nested groups and stacking order travel together.
export function planTurnGroup(roots: TurnLayer[], before: number[]) {
  const old = new Set(before);
  const added = roots.filter(layer => !old.has(layer.id));
  if (!added.length || (added.length === 1 && added[0].group)) return null;

  // If the entire selection clips to an existing base, clip the group instead.
  // Mixed chains cannot cross a group boundary without changing the composite.
  const clipGroup = added[added.length - 1].clipped;
  const first = roots.indexOf(added[0]);
  const crossesBoundary = roots.some((layer, i) => layer.clipped && roots[i + 1] &&
    old.has(layer.id) !== old.has(roots[i + 1].id));
  if (clipGroup ? added.some((layer, i) => !layer.clipped || roots[first + i] !== layer) : crossesBoundary)
    throw new AppError("PS_LAYER", "本轮图层与原图层交错剪贴，已保留原有层级。");

  const children = added.map(layer => ({ ...layer, clipped: !clipGroup && layer.clipped }));
  const commands = [
    ...added.map(({ id }, i) => ({
      _obj: "select", _target: [{ _ref: "layer", _id: id }], makeVisible: false,
      ...(i > 0 && { selectionModifier: { _enum: "selectionModifierType", _value: "addToSelection" } }),
    })),
    {
      _obj: "make", _target: [{ _ref: "layerSection" }],
      from: { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
    },
  ];
  // Check the old layers too. Inserting a group can silently unclip a neighbour.
  const outer = roots.filter(layer => old.has(layer.id));
  outer.splice(first, 0, { id: -1, group: true, clipped: clipGroup });
  return { roots, children, clipGroup, outer, first, commands };
}
