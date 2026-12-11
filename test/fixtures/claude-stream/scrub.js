// Scrubs a captured stream-json file into a test fixture: keeps the STRUCTURE (record types, order, ids, indices,
// delta segmentation, parent markers) and replaces everything a person wrote or a machine knows with neutral text.
'use strict';
const fs = require('fs');
const [,, inFile, outFile] = process.argv;
const L = fs.readFileSync(inFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const keep = L.filter(r => ['stream_event', 'assistant', 'user', 'result'].includes(r.type));
let n = 0;
const uuid = () => '00000000-0000-4000-8000-' + String(++n).padStart(12, '0');
const msgNo = new Map();                    // message id -> ordinal (assigned in order of first sight)
const no = id => { if (!msgNo.has(id)) msgNo.set(id, msgNo.size + 1); return msgNo.get(id); };
const deltaNo = new Map();                  // "msg:idx" -> running delta counter
const textOf = new Map();                   // "msg:idx" -> the neutral text streamed so far (the record must equal it)
const out = [];
for (const r of keep) {
  const o = JSON.parse(JSON.stringify(r));
  if (o.session_id) o.session_id = 'fixture-session';
  if (o.uuid) o.uuid = uuid();
  if (o.type === 'stream_event') {
    const e = o.event;
    const id = (e.message && e.message.id) || o.api_message_id;
    if (e.type === 'message_start' && e.message) {
      // keep ids and the shape; drop the model's usage detail and any pre-filled content
      e.message = { id: e.message.id, type: 'message', role: 'assistant', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } };
    }
    if (e.type === 'content_block_start' && e.content_block) {
      if (e.content_block.type === 'thinking') e.content_block = { type: 'thinking', thinking: '', signature: '' };
      if (e.content_block.type === 'text') e.content_block = { type: 'text', text: '' };
    }
    if (e.type === 'content_block_delta' && e.delta) {
      const k = o.api_message_id + ':' + e.index;
      if (e.delta.type === 'text_delta') {
        const j = (deltaNo.get(k) || 0) + 1; deltaNo.set(k, j);
        const t = (j === 1 ? '' : ' ') + `m${no(o.api_message_id)}.b${e.index}.d${j}`;
        e.delta.text = t; textOf.set(k, (textOf.get(k) || '') + t);
      }
      if (e.delta.type === 'signature_delta') e.delta.signature = 'SIG';
    }
    if (e.type === 'message_delta' && e.usage) e.usage = { output_tokens: 1 };
    if (e.type === 'message_delta' && e.delta && e.delta.stop_reason === undefined) { /* keep */ }
  }
  out.push(o);
}
// complete records: text equals what was streamed for the same block (by message id and position among its text blocks)
const textBlocks = new Map();               // message id -> [indices of its streamed text blocks, in order]
for (const k of textOf.keys()) { const [m, i] = k.split(':'); (textBlocks.get(m) || textBlocks.set(m, []).get(m)).push(Number(i)); }
const used = new Map();
for (const o of out) {
  if (o.type === 'assistant') {
    const m = o.message;
    m.usage = { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 };
    for (const b of m.content) {
      if (b.type === 'thinking') b.signature = 'SIG';
      if (b.type === 'text') {
        const list = textBlocks.get(m.id) || [];
        const u = used.get(m.id) || 0; used.set(m.id, u + 1);
        const key = m.id + ':' + list[u];
        b.text = list.length > u ? textOf.get(key) : `m${no(m.id)}.record-only`;
      }
    }
    delete o.message.context_management; delete o.message.diagnostics;
  }
  if (o.type === 'user') {
    delete o.tool_use_result;               // can carry paths, agent ids and timings
    delete o.timestamp;
  }
  if (o.type === 'result') {
    const keepKeys = ['type', 'subtype', 'is_error', 'num_turns', 'session_id', 'stop_reason'];
    for (const k of Object.keys(o)) if (!keepKeys.includes(k)) delete o[k];
  }
}
const text = out.map(o => JSON.stringify(o)).join('\n') + '\n';
fs.writeFileSync(outFile, text);
const bad = /\/Users\/|admin|@|gmail|Bearer|sk-ant|\.claude|automem|ssot/i.exec(text);
console.log(outFile.split('/').pop(), 'records:', out.length, 'bytes:', text.length, 'suspicious:', bad ? bad[0] + ' @ ' + text.slice(Math.max(0, bad.index - 40), bad.index + 60) : 'none');
