'use strict';
// Exit 0 when the Bun running this file is at least 1.3.14, the oldest version
// @opentui/core 0.8.4 accepts. Used by install.cmd to decide whether the Bun
// already on PATH can run the dashboard instead of installing a local copy.
const [major, minor, patch] = String(Bun.version).split('.').map(Number);
const ok = major > 1 || (major === 1 && (minor > 3 || (minor === 3 && patch >= 14)));
process.exit(ok ? 0 : 1);
