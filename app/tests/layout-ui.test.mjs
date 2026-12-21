import { test, expect } from 'bun:test';
import { createTestRenderer } from '@opentui/core/testing';
import { createDashboard } from '../lib/opentui-dashboard.mjs';
test('today uses spare height for recent activity and resizes safely', async () => {
  const renderer = await createTestRenderer({width:149,height:60});
  try {
    const models = Array.from({length:11}, (_,i) => ({id:`model-${i}`,free:true}));
    const events = Array.from({length:50}, (_,i) => ({text:`event-${String(i).padStart(2,'0')}`,at:Date.now()}));
    createDashboard(renderer.renderer, {ready:true,models,events,active:[]});
    await renderer.renderOnce();
    let frame=renderer.captureCharFrame();
    expect(frame).toContain('ACTIVITY · LAST 17');
    expect(frame).toContain('event-33');
    expect(frame).toContain('event-49');
    renderer.resize(100,30);
    await renderer.renderOnce();
    frame=renderer.captureCharFrame();
    expect(frame).toContain('ACTIVITY');
    expect(frame).toContain('event-49');
    expect(frame).toContain('Q close');
  } finally {renderer.renderer.destroy();await renderer.renderer.closed;}
});
