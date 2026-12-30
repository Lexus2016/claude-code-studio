'use strict';

// Full-text search over message bodies (#190).
//
// What this is: an FTS5 mirror of `messages.content`, kept in sync by triggers, so
// "in which chat did we fix the nginx websocket timeout?" can be answered from what
// was SAID, not from the title. The alternative — a LIKE over `messages` — is a full
// scan of the largest table in the database on every keystroke, which is why the
// global search deliberately excluded bodies instead.
//
// Decisions that are load-bearing, and why:
//
//   1. External content (`content='messages'`, `content_rowid='id'`). The text is
//      stored once; the index holds only the terms and the rowid. Deleting or
//      updating a message therefore has to feed FTS5 the OLD text ('delete' command),
//      not just the rowid — see the triggers below.
//   2. Only `type='text'` rows of role user/assistant are indexed. A tool row's output
//      is not conversation (and may hold credentials the privacy rule keeps out of
//      briefs); thinking is not searchable text either. Because the mirror is partial,
//      the initial fill is a filtered INSERT ... SELECT, NEVER FTS5's 'rebuild'
//      command: 'rebuild' would index every row in `messages`, tool rows included.
//   3. Sync lives in triggers, not at the insert sites. Messages are written from
//      several doors (chat, task runner, import, telegram), and a door added later
//      cannot forget the index. A session teardown deletes its messages through the
//      FK cascade, which fires the DELETE trigger here (checked on SQLite 3.49/3.51).
//   4. The first fill is guarded by a flag row, so it costs one scan of `messages`
//      ONCE for an existing database and nothing afterwards.
//   5. FTS5 availability is not assumed. `install()` returns `ready:false` when the
//      virtual table cannot be created (an SQLite built without FTS5), and the rest of
//      the studio keeps working: the endpoint answers "nothing" instead of failing at
//      boot. A search feature is never a reason to refuse to start.
//   6. A user's query never reaches MATCH as raw FTS5. Every term is quoted as a
//      phrase ("…"), so `"`, `*`, `NEAR(`, `-`, `:` and friends are literal text
//      instead of syntax. A trailing `*` on the last term gives as-you-type prefix
//      matching without opening the door to operators.

// Ordering is FTS5 rank (bm25), not the message id. Measured on a synthetic
// 100k-message database where the term matched 21667 rows: rank 20 ms, id ascending
// 10 ms, id DESCENDING 69 ms - the joined lookup of every match has to happen before
// a descending sort can be cut by LIMIT, while the ascending and bm25 paths stream.
// Relevance is also the better answer for where-did-we-talk-about-X.
//
// Snippet markers. Control characters, because message text is model output and must
// never be able to forge a highlight: the UI splits on these and escapes the parts.
const HL_OPEN = '\u0001';
const HL_CLOSE = '\u0002';

// Tokens of context around a hit. 12 reads as a sentence or two either side.
const SNIPPET_TOKENS = 12;

const META_TABLE = `CREATE TABLE IF NOT EXISTS message_search_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
)`;

const FTS_TABLE = `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content,
  content='messages',
  content_rowid='id',
  tokenize="unicode61 remove_diacritics 2"
)`;

// The row filter, written once and reused by every trigger and by the first fill, so
// the three can never disagree about what belongs in the index.
const INDEXABLE = `new.type = 'text' AND new.role IN ('user','assistant')`;
const INDEXABLE_OLD = `old.type = 'text' AND old.role IN ('user','assistant')`;

const TRIGGERS = `
  CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages
  WHEN ${INDEXABLE}
  BEGIN
    INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
  END;

  CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages
  WHEN ${INDEXABLE_OLD}
  BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content)
      VALUES('delete', old.id, old.content);
  END;

  CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE ON messages
  WHEN (${INDEXABLE_OLD}) OR (${INDEXABLE})
  BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content)
      SELECT 'delete', old.id, old.content WHERE ${INDEXABLE_OLD};
    INSERT INTO messages_fts(rowid, content)
      SELECT new.id, new.content WHERE ${INDEXABLE};
  END;
`;

// One scan of `messages` for a database that predates the index, in id ranges so a
// huge table does not have to fit one statement.
const BACKFILL = `INSERT INTO messages_fts(rowid, content)
  SELECT id, content FROM messages
  WHERE (type = 'text' AND role IN ('user','assistant')) AND id > ? AND id <= ?`;

/**
 * Turn a user's search text into an FTS5 MATCH phrase list, or null when the text has
 * nothing searchable in it. Never returns raw user syntax: see decision 6 above.
 */
function matchQuery(raw) {
  const terms = String(raw == null ? '' : raw)
    .split(/\s+/)
    // Quotes are the only FTS5 metacharacter that survives inside a phrase, so they
    // are the only thing that has to go; everything else is literal there.
    .map(t => t.replace(/["\u0000-\u001f]/g, ''))
    .filter(Boolean)
    .slice(0, 8);
  if (!terms.length) return null;
  return terms
    .map((t, i) => (i === terms.length - 1 ? `"${t}"*` : `"${t}"`))
    .join(' ');
}

function flagGet(db, key) {
  try {
    const row = db.prepare('SELECT value FROM message_search_meta WHERE key = ?').get(key);
    return row ? row.value : null;
  } catch { return null; }
}

function flagSet(db, key, value) {
  db.prepare('INSERT INTO message_search_meta (key, value) VALUES (?, ?) ' +
             'ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

/**
 * Create the mirror, its triggers and the first fill. Idempotent; safe to call on
 * every boot. Returns { ready, reason?, backfilled?, ms? }.
 */
function install(db, opts = {}) {
  const batch = Number(opts.batch) > 0 ? Number(opts.batch) : 5000;
  const started = Date.now();
  try {
    db.exec(META_TABLE);
    db.exec(FTS_TABLE);
    db.exec(TRIGGERS);
  } catch (e) {
    // No FTS5 in this SQLite build, or a database that cannot take a virtual table.
    // The feature is optional; the studio is not.
    return { ready: false, reason: e.message };
  }

  let backfilled = 0;
  try {
    if (flagGet(db, 'fill') !== 'done') {
      // Walk the id space once, in batches. A row that arrives after a batch is read
      // is either in the next batch (id > last) or, past the end, caught by the INSERT
      // trigger — so there is no gap and no second pass is needed.
      // The ceiling is fixed the first time: rows above it are indexed by the INSERT
      // trigger, so a resumed fill must not insert them again.
      if (flagGet(db, 'fill_ceil') == null) {
        flagSet(db, 'fill_ceil', db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM messages').get().n);
      }
      const ceil = Number(flagGet(db, 'fill_ceil'));
      let last = Number(flagGet(db, 'fill_upto')) || 0;
      for (;;) {
        const rows = db.prepare(
          `SELECT id FROM messages
           WHERE type = 'text' AND role IN ('user','assistant') AND id > ? AND id <= ?
           ORDER BY id LIMIT ?`
        ).all(last, ceil, batch);
        if (!rows.length) break;
        const upto = rows[rows.length - 1].id;
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare(BACKFILL).run(last, upto);
          // Written in the same commit as the rows it describes, so an interrupted
          // boot resumes after the last committed slice.
          flagSet(db, 'fill_upto', upto);
          db.exec('COMMIT');
        } catch (e) {
          try { db.exec('ROLLBACK'); } catch {}
          throw e;
        }
        backfilled++;
        last = upto;
      }
      flagSet(db, 'fill', 'done');
    }
  } catch (e) {
    return { ready: true, reason: 'fill: ' + e.message, backfilled };
  }
  return { ready: true, backfilled, ms: Date.now() - started };
}

/**
 * Search indexed message bodies. `workdir` restricts to one project the same way the
 * global search does (COALESCE(git_root, workdir)). Rows whose chat is gone, or that
 * belong to something other than a chat (a terminal session), are dropped by the joins.
 */
function search(db, { q, workdir = null, limit = 20 } = {}) {
  const match = matchQuery(q);
  if (!match) return [];
  const lim = Math.min(100, Math.max(1, Number(limit) || 20));
  return db.prepare(`
    SELECT m.id AS message_id, m.session_id AS session_id, m.role AS role,
           m.created_at AS created_at, s.title AS title,
           COALESCE(s.git_root, s.workdir) AS workdir,
           snippet(messages_fts, 0, ?, ?, '…', ${SNIPPET_TOKENS}) AS snippet
    FROM messages_fts
    JOIN messages m ON m.id = messages_fts.rowid
    JOIN sessions s ON s.id = m.session_id
    WHERE messages_fts MATCH ?
      AND (? IS NULL OR COALESCE(s.git_root, s.workdir) = ?)
      AND COALESCE(s.kind, 'chat') = 'chat'
    ORDER BY rank
    LIMIT ?
  `).all(HL_OPEN, HL_CLOSE, match, workdir, workdir, lim);
}

module.exports = { install, search, matchQuery, HL_OPEN, HL_CLOSE, SNIPPET_TOKENS };
