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
 *   - A lane refused with a confirmed limit is removed from the open set by
 *     the channel manager and the next unlimited lane takes its place. There
 *     is no cooling pause: a fresh lane is always probed as soon as a canary
 *     slot is free.
 *   - A new conversation goes to the least loaded proven lane that has fewer
 *     than `perLane` conversations. When every proven lane is full and another
 *     lane is still proving itself, it waits for that lane instead of piling
 *     onto the first lane that answered; otherwise it overflows to the least
 *     loaded lane, so continuations can never be starved.
 */
const failure = (status, type, message, extra) => Object.assign(new Error(message), { status, type }, extra);
const label = id => 'CH-' + String(id + 1).padStart(3, '0');

function createLaneGate({ canaryMs = 90000, perLane = 5, log = () => {}, now = Date.now, pollMs = 1000 } = {}) {
  const lanes = new Map();   // lane id -> { proven, canary, canaryAt }
  const waiting = new Map(); // job token -> wake()
  const chosen = new Map();  // job token -> lane picked but not yet counted by the channel manager
  const refsOf = lane => { let n = lane.refs || 0; for (const id of chosen.values()) if (id === lane.id) n++; return n; };

  const state = id => { let s = lanes.get(id); if (!s) lanes.set(id, s = { proven: false, canary: null, canaryAt: 0 }); return s; };
  function wake() { for (const resume of [...waiting.values()]) resume(); }

  function choose(job, load, exclude = null) {
    const list = exclude && exclude.size ? load().filter(lane => !exclude.has(lane.id)) : load();
    if (!list.length) throw failure(429, 'channels_exhausted', 'No channel is currently available; check reset times');
    for (const lane of list) {
      const s = state(lane.id);
      if (s.proven) continue;
      if (s.canary !== null && now() - s.canaryAt <= canaryMs) continue;
      if (s.canary !== null) log(`lane gate: ${label(lane.id)} canary showed no output in time; admitting another turn`);
      s.canary = job.token; s.canaryAt = now();
      return lane.id;
    }
    const open = list.filter(lane => lanes.get(lane.id)?.proven);
    const least = arr => arr.reduce((a, b) => (refsOf(b) < refsOf(a) ? b : a)).id;
    const roomy = open.filter(lane => refsOf(lane) < perLane);
    if (roomy.length) return least(roomy);
    const proving = list.some(lane => { const s = lanes.get(lane.id); return s && !s.proven && s.canary !== null && now() - s.canaryAt <= canaryMs; });
    if (open.length && !proving) return least(open);
    return null;
  }

  async function enter(job, load, exclude = null) {
    try {
      for (;;) {
        if (job.closed) throw failure(499, 'client_disconnected', 'The conversation closed while waiting for a channel.');
        const id = choose(job, load, exclude);
        if (id !== null) { chosen.set(job.token, id); return id; }
        await new Promise(resolve => {
          const timer = setTimeout(resolve, pollMs);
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
    s.proven = true;
    log(`lane gate: ${label(id)} served output; lane open`);
    wake();
  }

  function limited(id) {
    lanes.delete(id);
    wake();
  }

  function bound(job) { if (job) chosen.delete(job.token); }
  function done(job) { chosen.delete(job.token); for (const s of lanes.values()) if (s.canary === job.token) s.canary = null; wake(); }
  function status(active = null) {
    const ids = Array.isArray(active) ? active : [...lanes.keys()];
    const proven = ids.filter(id => lanes.get(id)?.proven).length;
    const probing = ids.filter(id => { const s = lanes.get(id); return s && !s.proven && s.canary !== null; }).length;
    return { state: proven ? 'open' : 'probing', proven, probing, waiting: waiting.size };
  }

  return { enter, output, limited, bound, done, status, wake };
}

module.exports = { createLaneGate };
