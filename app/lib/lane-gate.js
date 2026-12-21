'use strict';
/*
 * Admission to Route64 lanes.
 *
 * Before this gate, a burst of large agent turns could all land on a fresh
 * lane at once and be refused before any of them was served; the retries then
 * burned lane after lane within seconds.
 *
 *   - Each open lane that has not produced output yet admits one turn, the
 *     canary. A turn that arrives while every open lane is either proven busy
 *     or probing goes to the least loaded proven lane, or waits.
 *   - When a canary's first output arrives the lane is proven and takes any
 *     number of turns (still bounded by maxConcurrent).
 *   - A canary that shows no output within `canaryMs` (a slow or stalled
 *     upstream) stops blocking: another turn may probe that lane.
 *   - A lane refused with a confirmed limit before it ever served counts as a
 *     failed lane. After `breakerLanes` failed lanes in a row, no new lane is
 *     probed for `breakerMs`; proven lanes keep serving, and when none is left
 *     turns get a typed 429 channels_cooling with Retry-After.
 *   - A lane that served and is later exhausted is normal use and does not
 *     count. A manual rotation never counts.
 *   - A new conversation goes to the least loaded proven lane that has fewer
 *     than `perLane` conversations. When every proven lane is full and another
 *     lane is still proving itself, it waits for that lane instead of piling
 *     onto the first lane that answered; otherwise it overflows to the least
 *     loaded lane, so continuations can never be starved.
 */
const failure = (status, type, message, extra) => Object.assign(new Error(message), { status, type }, extra);
const label = id => 'CH-' + String(id + 1).padStart(3, '0');

function createLaneGate({ breakerLanes = 3, breakerMs = 15 * 60000, canaryMs = 90000, perLane = 5, log = () => {}, now = Date.now, pollMs = 1000 } = {}) {
  const lanes = new Map();   // lane id -> { proven, canary, canaryAt }
  const waiting = new Map(); // job token -> wake()
  const chosen = new Map();  // job token -> lane picked but not yet counted by the channel manager
  const refsOf = lane => { let n = lane.refs || 0; for (const id of chosen.values()) if (id === lane.id) n++; return n; };
  let failed = 0;            // consecutive lanes refused before serving
  let coolingUntil = 0;

  const state = id => { let s = lanes.get(id); if (!s) lanes.set(id, s = { proven: false, canary: null, canaryAt: 0 }); return s; };
  const cooling = () => coolingUntil > now();
  function wake() { for (const resume of [...waiting.values()]) resume(); }

  function choose(job, load) {
    const list = load();
    if (!list.length) throw failure(429, 'channels_exhausted', 'No channel is currently available; check reset times');
    if (!cooling()) {
      for (const lane of list) {
        const s = state(lane.id);
        if (s.proven) continue;
        if (s.canary !== null && now() - s.canaryAt <= canaryMs) continue;
        if (s.canary !== null) log(`lane gate: ${label(lane.id)} canary showed no output in time; admitting another turn`);
        s.canary = job.token; s.canaryAt = now();
        return lane.id;
      }
    }
    const open = list.filter(lane => lanes.get(lane.id)?.proven);
    const least = arr => arr.reduce((a, b) => (refsOf(b) < refsOf(a) ? b : a)).id;
    const roomy = open.filter(lane => refsOf(lane) < perLane);
    if (roomy.length) return least(roomy);
    const proving = !cooling() && list.some(lane => { const s = lanes.get(lane.id); return s && !s.proven && s.canary !== null && now() - s.canaryAt <= canaryMs; });
    if (open.length && !proving) return least(open);
    if (open.length) return null;
    if (cooling()) {
      const seconds = Math.ceil((coolingUntil - now()) / 1000);
      throw failure(429, 'channels_cooling', `${breakerLanes} fresh channels in a row were refused before serving a turn; new channels are paused for about ${Math.ceil(seconds / 60)} min so no more are burned.`, { retryAfter: seconds });
    }
    return null;
  }

  async function enter(job, load) {
    try {
      for (;;) {
        if (job.closed) throw failure(499, 'client_disconnected', 'The conversation closed while waiting for a channel.');
        const id = choose(job, load);
        if (id !== null) { chosen.set(job.token, id); return id; }
        await new Promise(resolve => {
          const timer = setTimeout(resolve, pollMs);
          timer.unref?.();
          waiting.set(job.token, () => { clearTimeout(timer); resolve(); });
        });
      }
    } finally {
      waiting.delete(job.token);
    }
  }

  function output(job) {
    const id = job.channelId;
    if (id == null) return;
    const s = state(id);
    if (s.canary === job.token) s.canary = null;
    if (s.proven) return;
    s.proven = true; failed = 0;
    log(`lane gate: ${label(id)} served output; lane open`);
    wake();
  }

  function limited(id, { manual = false } = {}) {
    const s = lanes.get(id);
    lanes.delete(id);
    if (!manual && s && !s.proven) {
      failed++;
      if (failed >= breakerLanes) {
        coolingUntil = now() + breakerMs;
        failed = 0;
        log(`lane gate: ${breakerLanes} lanes refused before serving; new lanes paused for ${Math.round(breakerMs / 60000)} min`);
      }
    }
    wake();
  }

  function bound(job) { if (job) chosen.delete(job.token); }
  function done(job) { chosen.delete(job.token); for (const s of lanes.values()) if (s.canary === job.token) s.canary = null; wake(); }
  function reset() { coolingUntil = 0; failed = 0; wake(); }
  function status(active = null) {
    const coolingMs = Math.max(0, coolingUntil - now());
    const ids = Array.isArray(active) ? active : [...lanes.keys()];
    const proven = ids.filter(id => lanes.get(id)?.proven).length;
    const probing = ids.filter(id => { const s = lanes.get(id); return s && !s.proven && s.canary !== null; }).length;
    return { state: coolingMs ? 'cooling' : proven ? 'open' : 'probing', proven, probing, coolingMs, waiting: waiting.size, failedLanes: failed, breakerLanes };
  }

  return { enter, output, limited, bound, done, reset, status, wake };
}

module.exports = { createLaneGate };
