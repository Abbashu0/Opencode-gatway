import { test, expect } from 'bun:test';
import { createTestRenderer } from '@opentui/core/testing';
import { createDashboard } from '../lib/opentui-dashboard.mjs';

test('model maximum output is visible at all normal widths and unknown values stay unknown', async () => {
  for (const width of [80, 100, 149]) {
    const setup = await createTestRenderer({ width, height: 30 });
    try {
      createDashboard(setup.renderer, {
        ready: true, models: [
          { id: 'known', name: 'Known', free: true, output: 32000 },
          { id: 'unknown', name: 'Unknown', free: true, output: null },
        ], events: [], active: [], perModel: {},
      });
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain('MAX OUT');
      const known = frame.split('\n').find(line => line.includes('Known'));
      const unknown = frame.split('\n').find(line => line.includes('Unknown'));
      expect(known).toContain('32.0K');
      expect(unknown).toContain('–');
    } finally {
      setup.renderer.destroy();
      await setup.renderer.closed;
    }
  }
});
