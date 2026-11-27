'use strict';
// Exit 0 when the first version-looking token in the arguments is 2.4.2 or
// newer, 1 when it is older, 2 when nothing parses. install.cmd uses this to
// decide whether the OpenCode CLI on this PC is new enough for the adapter
// (2.4.2 is the version its free-model transport was verified with).
const text = process.argv.slice(2).join(' ');
const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
if (!match) process.exit(2);
const [major, minor, patch] = match.slice(1, 4).map(Number);
const supported = major > 2 || (major === 2 && (minor > 4 || (minor === 4 && patch >= 2)));
process.exit(supported ? 0 : 1);
