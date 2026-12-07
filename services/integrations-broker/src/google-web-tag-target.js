'use strict';

const { createHash } = require('node:crypto');

const isTagTarget = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const MAX_TARGETS = 16;

function webTagTargets(code) {
  const targets = new Set();
  const declarations = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|(?:\bsend_to\b|(['"])send_to\1)\s*:\s*(['"])(AW-[0-9]{1,20}\/[A-Za-z0-9_-]{1,128})\2|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/g;
  for (const match of code.matchAll(declarations)) {
    if (!match[3]) continue;
    targets.add(createHash('sha256').update(match[3]).digest('hex'));
    if (targets.size > MAX_TARGETS) return null;
  }
  return [...targets].sort();
}

function actionTagTarget(snippets) {
  if (!Array.isArray(snippets) || snippets.length > MAX_TARGETS) return null;
  const targets = new Set();
  for (const snippet of snippets) {
    if (typeof snippet?.eventSnippet !== 'string' || snippet.eventSnippet.length > 32768) continue;
    const detected = webTagTargets(snippet.eventSnippet);
    if (detected === null) return null;
    for (const target of detected) targets.add(target);
    if (targets.size > 1) return null;
  }
  return targets.size === 1 ? [...targets][0] : null;
}

const isTagTargets = values => Array.isArray(values) && values.length <= MAX_TARGETS
  && new Set(values).size === values.length && values.every(isTagTarget);

module.exports = { webTagTargets, actionTagTarget, isTagTargets, isTagTarget };
