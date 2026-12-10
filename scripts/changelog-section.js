#!/usr/bin/env node
/**
 * scripts/changelog-section.js — the CHANGELOG.md section of one version
 *
 *   node scripts/changelog-section.js 9.0.0      prints the section's body (nothing when absent)
 *
 * The release workflow builds the GitHub Release page from this. The page used to be a list of
 * commit subjects, which cannot carry an upgrade note or a privacy note — for 9.0.0 the page had
 * to be rewritten by hand after the release. No section → an empty answer, and the workflow falls
 * back to the commit list.
 *
 * Plain Node, no dependencies: it runs on a bare CI runner.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// GitHub refuses a release body over 125 000 characters.
const MAX_CHARS = 60000;

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// From the line after `## <version>` to the next level-2 heading (or the end). A `## ` inside a
// fenced code block is not a heading. The `## <version>` line itself is dropped: the release page
// already has its own title.
function changelogSection(text, version, max = MAX_CHARS) {
  const head = new RegExp(`^##\\s+\\[?${esc(version)}\\]?(\\s|$)`);
  const lines = String(text || '').split('\n');
  const out = [];
  let inside = false, fenced = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (!fenced && /^##\s/.test(line)) {
      if (inside) break;
      if (head.test(line)) { inside = true; continue; }
    }
    if (inside) out.push(line);
  }
  let body = out.join('\n').trim();
  if (body.length > max) body = body.slice(0, max).replace(/\s+\S*$/, '') + '\n\n…(the rest is in CHANGELOG.md)';
  return body;
}

module.exports = { changelogSection, MAX_CHARS };

if (require.main === module) {
  const version = process.argv[2];
  if (!version) { console.error('usage: node scripts/changelog-section.js <version>'); process.exit(2); }
  const file = path.join(__dirname, '..', 'CHANGELOG.md');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* no file: an empty section */ }
  const body = changelogSection(text, version.replace(/^v/, ''));
  if (body) process.stdout.write(body + '\n');
}
