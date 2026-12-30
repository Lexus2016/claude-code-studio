// #196 — a chat turn stopped by an account usage-quota banner is not finished work.
//
// Kanban tasks have handled this since #27: rate-limit-utils.js classifies the stop and the
// task worker re-queues the card at the reset time, so the ordinary scheduler finishes the
// job by itself. Chats had only an in-memory wait: capped at 30 minutes, lost on restart,
// and — worse — never reached at all when the CLI reported the quota as plain text on a
// turn whose subtype was 'success' (the banner IS the whole output of that "successful"
// turn). Both chat loops broke on that subtype before anything looked for a quota stop.
//
// This module owns the DECISION and the WORDING only. The server owns the row, the tick and
// the turn it dispatches, so the decision can be tested without a server and the wording
// cannot drift between the API, SSH and subscription engines.
//
// Run: node test/chat-resume.test.js
'use strict';

// The prompt a scheduled resume sends. Deliberately the same sentence the auto-continue
// path uses: the CLI session is resumed with `--resume`, so the agent still has its own
// transcript, and a bare "continue" would leave it guessing what "done" means.
const RESUME_PROMPT = 'Continue where you left off. Complete the remaining work.';

/** The stored reason: the banner line that caused the stop, clipped for a DB column. */
function stopReason(limit) {
  const raw = String(limit?.message || limit?.reason || 'usage_limit').replace(/\s+/g, ' ').trim();
  return (raw || 'usage_limit').slice(0, 160);
}

/**
 * Decide what a quota stop becomes.
 *
 * Three outcomes, and they are deliberate:
 *   - `schedule` — a resume row at the reset time (or a fallback wait when the banner
 *     carries no reset time). The chat resumes by itself afterwards.
 *   - `exhausted` — this chat already spent its resume budget. A misparsed reset must not
 *     be able to loop a chat forever, exactly like MAX_USAGE_LIMIT_PAUSES on a task.
 *   - `skip` — the stop is a 7-day limit. Kanban skips those for the same reason: the
 *     reset can be days away, and a turn that fires then is a surprise, not a rescue.
 *
 * @param {object} o
 * @param {object} o.limit - detectUsageLimit() result: {resetAt, timeZone, message}
 * @param {number} o.nowSec - reference instant (unix seconds), injectable for tests
 * @param {number} [o.pauses] - resume turns this chat has already spent
 * @param {number} [o.maxPauses]
 * @param {number} [o.fallbackWaitSec] - used when the banner carries no reset time
 * @param {boolean} [o.weekly] - the stop is the 7-day limit
 * @returns {{action:'schedule',resumeAt:number,reason:string}
 *          |{action:'exhausted',reason:string}
 *          |{action:'skip',reason:string,resumeAt:number|null}}
 */
function planResume({ limit, nowSec, pauses = 0, maxPauses = 8, fallbackWaitSec = 1800, weekly = false } = {}) {
  const used = Number(pauses) || 0;
  const now = Number(nowSec) || Math.floor(Date.now() / 1000);
  const reset = Number(limit?.resetAt) || 0;
  const resetAt = reset > now ? reset : null;
  // Read off the banner too: the plain-text stop carries no rateLimitType.
  if (weekly || /weekly|(?:7|seven)[- ]day/i.test(limit?.message || '')) return { action: 'skip', reason: '7-day limit', resumeAt: resetAt };
  if (used >= (Number(maxPauses) || 8)) return { action: 'exhausted', reason: 'resume budget spent' };
  return {
    action: 'schedule',
    resumeAt: resetAt || now + Math.max(1, Number(fallbackWaitSec) || 1800),
    reason: stopReason(limit),
  };
}

/**
 * `HH:MM <zone>` for the reset instant. The zone comes from the banner itself
 * ("resets 2:20pm (Europe/Paris)"), because that is the clock the user was just shown;
 * when the banner named none, the server's own zone is used.
 * @param {number} epochSec
 * @param {string|null} [timeZone]
 * @returns {string}
 */
function clockAt(epochSec, timeZone) {
  const date = new Date(Number(epochSec) * 1000);
  const base = { hour: '2-digit', minute: '2-digit', hour12: false };
  let hhmm = '';
  try {
    hhmm = new Intl.DateTimeFormat('en-GB', timeZone ? { ...base, timeZone } : base).format(date);
  } catch {
    hhmm = new Intl.DateTimeFormat('en-GB', base).format(date);
  }
  return timeZone ? `${hhmm} ${timeZone}` : hhmm;
}

/**
 * The line a chat shows when a resume has been scheduled. It has to answer three things
 * without a manual: what happened, when it continues, and how to cancel — sending a message
 * is the cancel, which is also what processChat does with the row.
 */
function resumeNotice({ resumeAt, timeZone, message } = {}) {
  const clock = clockAt(resumeAt, timeZone);
  const banner = message ? `\n> ${String(message).split('\n')[0].trim().slice(0, 200)}\n` : '';
  return `\n\n---\n⏸ **Usage limit** — this chat resumes automatically at ${clock}.`
    + `${banner}`
    + `\nThe work above is kept. Send a message now to take over instead.\n\n`;
}

/** The line for a stop that gets no resume: budget spent, or a 7-day limit. */
function stopNotice(plan = {}) {
  if (plan.action === 'skip') {
    const when = plan.resumeAt ? ` It resets at ${clockAt(plan.resumeAt)}; retry after that.` : ' Retry after the reset.';
    return `\n\n---\n⚠️ **Usage limit** — ${plan.reason || 'quota'}. No automatic resume is scheduled for this one.${when}\n\n`;
  }
  return `\n\n---\n⚠️ **Usage limit** — ${plan.reason || 'quota'}. No automatic resume is scheduled; send a message to retry.\n\n`;
}

module.exports = { RESUME_PROMPT, planResume, clockAt, resumeNotice, stopNotice, stopReason };
