'use strict';
// An embedded card (OKtaMind's popover and /things card) gets the original panel's corner buttons only when its host passes them:
// × when the host gives onClose (the popover), 在侧栏打开 when the host gives openPane. Without them it is the bare card, as before.
// There is no DOM in this suite, so this pins the rules in openPanel; the OKtaMind parity tests drive the bridge that passes them,
// and the buttons themselves are checked in the real app.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/session-status.js'), 'utf8');
const open = source.slice(source.indexOf('  function openPanel('), source.indexOf('  function receive('));

test('the close button exists outside embedding, and inside it only when the host passes onClose; it calls the host instead of tearing the card down', () => {
  assert.match(open, /const close = embedded && typeof embedded\.onClose !== 'function' \? null : element\('button', '×', shell, 'close'\)/);
  assert.match(open, /if \(close\) close\.onclick = \(\) => \{ if \(embedded\) embedded\.onClose\(\); else closePanel\(\); \};/);
  assert.match(open, /if \(!close\) shell\.classList\.add\('no-close'\);/);
});

test('在侧栏打开 appears for a harness that can open the pane or an embedding host that passes openPane, and the embedded card stays where it is', () => {
  assert.match(open, /const embeddedOpenPane = embedded && typeof embedded\.openPane === 'function' \? embedded\.openPane : null;/);
  assert.match(open, /const openPane = harness\?\.openPane \|\| embeddedOpenPane \? element\('button', null, shell, 'open-pane'\) : null;/);
  assert.match(open, /if \(embeddedOpenPane\) \{ await embeddedOpenPane\(\{ key: entry\.key \}\); if \(panel === target\) openPane\.disabled = false; \}/);
  assert.match(open, /else \{ await harness\.openPane\(\{ entry, request: target\.request \}\); if \(panel === target\) closePanel\(\); \}/, 'the harness path is unchanged');
});

test('without a close button the sidebar icon takes the corner and the title keeps clear of it', () => {
  assert.match(open, /\.shell\.no-close \.open-pane\{right:12px\}/);
  assert.match(open, /\.shell\.no-close\.has-open-pane \.title-heading\{margin-right:28px\}/);
});
