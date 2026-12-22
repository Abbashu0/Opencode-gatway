import { test, expect } from 'bun:test';
import { createTestRenderer } from '@opentui/core/testing';
import { createDashboard } from '../lib/opentui-dashboard.mjs';
import config from '../config.json';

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

test('published stealth model limits and image declarations appear in the dashboard', async () => {
  const setup = await createTestRenderer({ width: 160, height: 35 });
  try {
    const ids = ['seaglass-alpha-free', 'tidepool-alpha-free', 'subq-savant-1.4-free', 'tinsel-alpha-free'];
    const models = ids.map(id => ({ ...config.models.find(model => model.id === id), free: true }));
    createDashboard(setup.renderer, { ready: true, models, events: [], active: [], perModel: {} });
    await setup.renderOnce();
    const lines = setup.captureCharFrame().split('\n');
    for (const [id, context, output, vision] of [
      [ids[0], '1.0M', '131.1K', false], [ids[1], '1.0M', '131.1K', false],
      [ids[2], '4.2M', '4.2M', true], [ids[3], '1.0M', '524.3K', true],
    ]) {
      const row = lines.find(line => line.includes(id));
      expect(row).toContain(context);
      expect(row).toContain(output);
      expect(row.includes('YES')).toBe(vision);
      expect(/\bNO\b/.test(row)).toBe(!vision);
      expect(row).toContain('native');
    }
  } finally { setup.renderer.destroy(); await setup.renderer.closed; }
});
