'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../config.json');
const { createCatalog } = require('../lib/models');

test('declared model facts reach the catalogue without inventing other image support', async () => {
  const catalog = createCatalog({ ...config, executable: '__missing_opencode_test_executable__' });
  const result = await catalog.refresh();
  assert.equal(result.ok, false);
  const expected = {
    'seaglass-alpha-free': [1048576, 131072, false],
    'tidepool-alpha-free': [1048576, 131072, false],
    'subq-savant-1.4-free': [4194304, 4194304, true],
    'tinsel-alpha-free': [1048576, 524288, true],
  };
  for (const [id, [context, output, vision]] of Object.entries(expected)) {
    const model = result.models.find(row => row.id === id);
    assert.ok(model, id);
    assert.deepEqual([model.context, model.output, model.vision, model.tools], [context, output, vision, true], id);
  }
});
