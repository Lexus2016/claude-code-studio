'use strict';
// A terminal stream is STATEFUL — cursor moves, colours, mode switches — so a viewer that is sent
// "most of it" is not slightly behind, it is wrong: the screen stays garbled until something
// happens to redraw it, and a TUI that only repaints what changed never does. A slow browser
// (a phone on a bad link, a background tab, a huge `cat`) makes ws.bufferedAmount grow without
// bound, so the server has to stop sending. It used to drop each chunk and carry on, which is the
// worst of both: the gap was never repaired.
//
// This sink drops while the browser is behind and then REPAIRS the gap: when the send buffer has
// drained it asks the bridge handle for a full repaint (resync — tmux's own copy of the screen,
// modes included) and resumes. While a gap is open EVERYTHING is dropped, not just chunks over the
// limit: what follows a hole is not interpretable on its own, and the repaint replaces it anyway.
//
// Pure of server.js and of tmux: `ws` needs bufferedAmount/readyState/send, the handle needs
// resync(). That is what lets test/ws-backpressure.test.js drive every case without either.

const DEFAULT_LIMIT = 4 * 1024 * 1024;   // start dropping above this much unsent data
const DEFAULT_RESUME = 512 * 1024;       // resync once the browser has drained to this
const DEFAULT_POLL_MS = 250;

function createBackpressureSink({ ws, getHandle, limit = DEFAULT_LIMIT, resume = DEFAULT_RESUME, pollMs = DEFAULT_POLL_MS, onGap, onResync } = {}) {
  let gap = false;
  let timer = null;
  let chunks = 0;
  let bytes = 0;
  let episodes = 0;

  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  function tick() {
    // A socket that is closing or closed has nobody to repair for.
    if (ws.readyState !== undefined && ws.readyState > 1) { stop(); gap = false; return; }
    if (ws.bufferedAmount > resume) return;           // still behind
    // The gap is closed BEFORE the repaint is requested: the repaint arrives through onData like
    // any other output, and a sink that still thought it was in a gap would drop it.
    gap = false;
    let ok = false;
    try { const h = getHandle && getHandle(); ok = !!(h && typeof h.resync === 'function' && h.resync()); } catch { ok = false; }
    if (!ok) { gap = true; return; }                  // handle not there yet / pane gone: try again next tick
    stop();
    const info = { chunks, bytes, episodes };
    chunks = 0; bytes = 0;
    if (onResync) { try { onResync(info); } catch {} }
  }

  return {
    onData(buf) {
      if (gap) { chunks++; bytes += buf && buf.length || 0; return; }
      if (ws.bufferedAmount > limit) {
        gap = true; episodes++; chunks = 1; bytes = buf && buf.length || 0;
        if (!timer) { timer = setInterval(tick, pollMs); if (timer.unref) timer.unref(); }
        if (onGap) { try { onGap(); } catch {} }
        return;
      }
      try { ws.send(buf); } catch {}
    },
    dispose() { stop(); gap = false; },
    // For tests and diagnostics.
    get state() { return { gap, chunks, bytes, episodes, polling: !!timer }; },
  };
}

module.exports = { createBackpressureSink, DEFAULT_LIMIT, DEFAULT_RESUME, DEFAULT_POLL_MS };
