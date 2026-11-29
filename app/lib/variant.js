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
 */
function capVariant(model, requested) {
  if (requested === 'max' && model && typeof model.variantCap === 'string' && model.variantCap) {
    return model.variantCap;
  }
  return requested;
}

module.exports = { capVariant };
