import { test, expect } from 'bun:test';
import { createTestRenderer } from '@opentui/core/testing';
import { createDashboard } from '../lib/opentui-dashboard.mjs';

test('live phases show elapsed request time at wide and narrow widths', async () => {
  for (const width of [80, 110, 150]) {
    for (const phase of ['queued', 'connecting', 'streaming']) {
      const setup = await createTestRenderer({ width, height: 30 });
      try {
        createDashboard(setup.renderer, {ready:true,models:[],events:[],queue:{waiting:3},active:[{model:'subq-savant-1.4-free',phase,startedAt:Date.now()-12000}]});
        await setup.renderOnce();
        const frame = setup.captureCharFrame();
        expect(frame).toContain(phase);
        expect(frame).toContain('12s');
        expect(frame).toContain('3 queued');
      } finally { setup.renderer.destroy(); await setup.renderer.closed; }
    }
  }
});
