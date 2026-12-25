'use strict';
/*
 * Reasoning-effort safety valve.
 *
 * OpenCode turns the `max` variant of a 32k-output model into a reasoning
 * budget of output - 1 (its own `max` effort), so the model may spend the whole
 * answer budget thinking and emit three truncated turns in a row. OpenCode then
 * aborts the turn with `output-limit`. A model can declare `variantCap` to run
 * a lower effort when the client asks for `max`; every other effort passes
 * through unchanged.
 *
 * Some models declare a closed `variants` list (e.g. hy4-flash-free only
 * offers none/high). OpenCode refuses any other effort with
 * "Variant unavailable", which used to be misclassified as model_gone.
 * clampToVariants maps an unsupported effort to the declared default
 * (variantCap) or the nearest supported effort instead of failing.
 */
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function capVariant(model, requested) {
  if (requested === 'max' && model && typeof model.variantCap === 'string' && model.variantCap) {
    return model.variantCap;
  }
  return requested;
}

function clampToVariants(model, requested) {
  if (!requested || !model || !Array.isArray(model.variants) || !model.variants.length) return capVariant(model, requested);
  if (model.variants.includes(requested)) return requested;
  if (typeof model.variantCap === 'string' && model.variantCap && model.variants.includes(model.variantCap)) return model.variantCap;
  const wanted = EFFORT_ORDER.indexOf(requested);
  if (wanted < 0) return model.variants[0];
  let best = model.variants[0];
  let bestDist = Infinity;
  for (const v of model.variants) {
    const dist = Math.abs(EFFORT_ORDER.indexOf(v) - wanted);
    if (dist < bestDist || (dist === bestDist && EFFORT_ORDER.indexOf(v) > EFFORT_ORDER.indexOf(best))) { best = v; bestDist = dist; }
  }
  return best;
}

module.exports = { capVariant, clampToVariants, EFFORT_ORDER };
