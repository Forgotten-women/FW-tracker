// PostgreSQL access layer.
//
// Presents the same shape as the better-sqlite3 API the codebase was written
// against - `prepare(sql)` returning an object with `.get()`, `.all()` and
// `.run()` - so the ~390 statement definitions and ~512 call sites keep their
// existing form and only gain `await`. Rewriting them all into raw pool.query
// calls would have been a much larger diff over payroll code for no benefit.
//
// Two things it does that the SQLite driver did for free:
//
//   * placeholder translation. The existing SQL uses `@named` and `?` markers;
//     Postgres wants $1..$n. Translation happens once per statement and is
//     cached, and it is done with a real tokenizer rather than a regex, so an
//     `@` or `?` inside a string literal or a comment is left alone.
//
//   * transactions. better-sqlite3 transactions are synchronous, so nesting
//     just worked. With a connection pool, every statement in a transaction
//     must run on the SAME connection. The transaction's client is carried in
//     AsyncLocalStorage, so statements inside `tx()` find it automatically and
//     call sites do not have to thread a client parameter through every
//     function.

const { Pool, types } = require('pg');
const { AsyncLocalStorage } = require('async_hooks');

// BIGINT comes back as a STRING by default.
//
// node-postgres does that because a 64-bit integer can exceed what a JS number
// represents exactly. But every timestamp in this schema is epoch milliseconds
// in a BIGINT column, and the whole codebase treats those as numbers: it
// subtracts them to measure sessions, compares them against grace periods, and
// passes them to new Date(). A string breaks all of it - `new Date("17568...")`
// is an Invalid Date, and `now - lastSeen` on strings is not arithmetic.
//
// Epoch milliseconds are about 1.7e12, and Number.MAX_SAFE_INTEGER is 9.0e15,
// so there is no precision to lose for another 285,000 years. Row counts and
// minute totals are far smaller still.
//
// 20 is the OID for int8 (BIGINT); 1700 is numeric, which is left as a string
// because that IS used for money and must not go through a float.
types.setTypeParser(20, value => (value === null ? null : Number(value)));

// The connection the current transaction is running on, if any.
const txContext = new AsyncLocalStorage();

// Read memo: inside withReadMemo(), an identical SELECT with identical
// parameters is sent to the database once and shared. For read-only
// computations that assemble one employee at a time from many small helpers
// (the payroll review sheet): the same employment row, deficit balance and
// working pattern are otherwise fetched two or three times per employee, and
// every fetch is a network round trip. Any write inside the scope clears the
// memo, and nothing is memoised inside a transaction.
const memoContext = new AsyncLocalStorage();
const READ_ONLY = /^\s*(SELECT|WITH)\b/i;
const WRITES = /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP)\b/i;

function withReadMemo(fn) {
  if (memoContext.getStore()) return fn();
  return memoContext.run(new Map(), fn);
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

let pool = null;

function connectionString() {
  let url = (process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '').trim();
  if (!url) {
    throw new Error(
      'DATABASE_URL is not set. The server has no database to talk to. ' +
      'Set it in backend/.env (and in the hosting environment).',
    );
  }
  // Automatically route through Supabase Transaction Pooler (port 6543)
  // so serverless container bursts do not exhaust session mode connections (port 5432).
  if (url.includes('.pooler.supabase.com:5432')) {
    url = url.replace('.pooler.supabase.com:5432', '.pooler.supabase.com:6543');
  }
  return url;
}

function getPool() {
  if (pool) return pool;

  const url = connectionString();
  const local = /(^|@)(localhost|127\.0\.0\.1)[:/]/.test(url);

  // Test isolation. Each test file works in its own Postgres schema inside one
  // database, so suites cannot see each other's rows without needing a database
  // each. Unset in normal operation.
  //
  // Passed as a connection START-UP option rather than by issuing `SET
  // search_path` on the pool's connect event: the event handler cannot be
  // awaited, so a query could reach the server before the SET landed and end up
  // reading the wrong schema.
  //
  // `public` is deliberately NOT on the path. With it there, CREATE TABLE IF
  // NOT EXISTS treats a table in public as already existing, so the suite's own
  // copy is never created and every suite silently shares one set of tables.
  const schema = (process.env.PG_SCHEMA || '').trim();
  if (schema && !/^[a-z_][a-z0-9_]*$/i.test(schema)) {
    throw new Error(`PG_SCHEMA must be a plain identifier, got: ${schema}`);
  }

  pool = new Pool({
    connectionString: url,
    // Serverless instances are numerous and short-lived, so each one keeps a
    // small pool; Supabase's pooler multiplexes them (200 client connections
    // on the free plan). 10 lets a sheet that assembles every employee - the
    // payroll review - run its per-employee reads side by side rather than
    // five at a time.
    max: Number(process.env.PG_POOL_MAX) || 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 30_000,
    // Supabase requires TLS; a local test container does not offer it.
    ssl: local ? false : { rejectUnauthorized: false },
    ...(schema ? { options: `-c search_path=${schema}` } : {}),
  });

  pool.on('error', err => {
    // An idle client erroring is not fatal - the pool replaces it. Logged
    // rather than thrown, which would take the process down.
    console.error('[pg] idle client error:', err.message);
  });

  return pool;
}

/** The connection to use: the transaction's if we are inside one, else the pool. */
function executor() {
  return txContext.getStore() || getPool();
}

// ---------------------------------------------------------------------------
// Read-only connection retry
// ---------------------------------------------------------------------------

// Supabase's pooler can hand out a connection that sits on a read-only backend
// (seen 2026-12-10: some fresh connections rejected every write while others
// worked). Postgres refuses such a write up front with SQLSTATE 25006, so
// nothing was executed and trying again is safe. A failed connection is
// discarded by the pool (query) or by us (tx), so the retry gets a new one.
const READ_ONLY_RETRY_DELAYS_MS = [100, 300, 800];
const isReadOnlyError = err => Boolean(err) && err.code === '25006';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function withReadOnlyRetry(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isReadOnlyError(err) || attempt >= READ_ONLY_RETRY_DELAYS_MS.length) throw err;
      console.warn(`[pg] read-only connection, retrying (${attempt + 1}/${READ_ONLY_RETRY_DELAYS_MS.length})`);
      await pause(READ_ONLY_RETRY_DELAYS_MS[attempt]);
    }
  }
}

// ---------------------------------------------------------------------------
// Placeholder translation
// ---------------------------------------------------------------------------

// Walks the SQL once, tracking whether it is inside a quoted string, a quoted
// identifier, a line comment or a block comment, and only treats `@name` and
// `?` as placeholders in ordinary code. A regex would happily rewrite the `?`
// in a comment or the `@` in an email literal.
function translate(sql) {
  let out = '';
  let index = 0;
  const names = new Map(); // @name -> $n, so a repeated name reuses its number

  let i = 0;
  while (i < sql.length) {
    const c = sql[i];

    // '...' string literal, with '' as the escape
    if (c === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") { j += 2; continue; }
        if (sql[j] === "'") { j++; break; }
        j++;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // "..." quoted identifier
    if (c === '"') {
      let j = i + 1;
      while (j < sql.length && sql[j] !== '"') j++;
      j++;
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // -- line comment
    if (c === '-' && sql[i + 1] === '-') {
      let j = sql.indexOf('\n', i);
      if (j === -1) j = sql.length;
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // /* block comment */
    if (c === '/' && sql[i + 1] === '*') {
      let j = sql.indexOf('*/', i + 2);
      j = j === -1 ? sql.length : j + 2;
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // @name placeholder
    if (c === '@' && /[A-Za-z_]/.test(sql[i + 1] || '')) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j])) j++;
      const name = sql.slice(i + 1, j);
      if (!names.has(name)) names.set(name, `$${++index}`);
      out += names.get(name);
      i = j;
      continue;
    }

    // ? placeholder
    if (c === '?') {
      out += `$${++index}`;
      i++;
      continue;
    }

    out += c;
    i++;
  }

  return {
    text: out,
    // Present only for named statements; positional ones bind by argument order.
    names: names.size ? [...names.keys()] : null,
    count: index,
  };
}

// `INSERT OR IGNORE` has no Postgres equivalent as a prefix, but it is exactly
// `ON CONFLICT DO NOTHING`. `INSERT OR REPLACE` is NOT auto-translated: the
// right conflict target cannot be inferred, and guessing it on a payroll table
// could overwrite the wrong row. Those must be written out explicitly.
function normaliseDialect(sql) {
  if (/\bINSERT\s+OR\s+REPLACE\b/i.test(sql)) {
    throw new Error(
      'INSERT OR REPLACE is SQLite-only and cannot be translated safely. ' +
      'Write an explicit "INSERT ... ON CONFLICT (<key>) DO UPDATE SET ..." instead.',
    );
  }
  if (/\bINSERT\s+OR\s+IGNORE\b/i.test(sql)) {
    const rewritten = sql.replace(/\bINSERT\s+OR\s+IGNORE\b/i, 'INSERT');
    return /\bON\s+CONFLICT\b/i.test(rewritten)
      ? rewritten
      : `${rewritten.replace(/;\s*$/, '')} ON CONFLICT DO NOTHING`;
  }
  return sql;
}

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

class Statement {
  constructor(sql) {
    this.source = sql;
    this.compiled = translate(normaliseDialect(sql));
  }

  /** Turn call-site arguments into the positional array Postgres wants. */
  bind(args) {
    const { names, count } = this.compiled;

    if (names) {
      const params = args[0] || {};
      return names.map(n => {
        const v = params[n];
        return v === undefined ? null : v;
      });
    }

    // better-sqlite3 accepts both run(a, b) and run([a, b]).
    const flat = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
    return flat.slice(0, count).map(v => (v === undefined ? null : v));
  }

  async execute(args) {
    const memo = memoContext.getStore();
    if (memo && !txContext.getStore()) {
      const { text } = this.compiled;
      if (READ_ONLY.test(text) && !WRITES.test(text)) {
        const params = this.bind(args);
        const key = `${text}\u0000${JSON.stringify(params)}`;
        let pending = memo.get(key);
        if (!pending) {
          pending = this.query(params);
          memo.set(key, pending);
          pending.catch(() => memo.delete(key));
        }
        const res = await pending;
        // Each caller gets its own row objects, so one can't alter another's.
        return { ...res, rows: res.rows.map(r => ({ ...r })) };
      }
      memo.clear();
    }
    return this.query(this.bind(args));
  }

  async query(params) {
    try {
      // Inside a transaction the whole transaction is retried by tx(); a lone
      // statement is retried here, on a fresh connection.
      if (txContext.getStore()) return await executor().query(this.compiled.text, params);
      return await withReadOnlyRetry(() => getPool().query(this.compiled.text, params));
    } catch (err) {
      // Without the statement, a Postgres error is nearly unactionable - it
      // names a column but not which of 390 statements used it.
      err.message = `${err.message}\n  in: ${this.source.trim().split('\n')[0]}`;
      throw err;
    }
  }

  async get(...args) {
    const res = await this.execute(args);
    return res.rows[0];
  }

  async all(...args) {
    const res = await this.execute(args);
    return res.rows;
  }

  async run(...args) {
    const res = await this.execute(args);
    return {
      changes: res.rowCount,
      // Populated only when the statement asks for it with RETURNING.
      lastInsertRowid: res.rows[0] ? (res.rows[0].id ?? null) : null,
    };
  }

  /** Alias so `for (const row of await stmt.iterate())` style reads still work. */
  async iterate(...args) {
    return this.all(...args);
  }
}

// Statements are defined once at module load in most files, but some are built
// inside handlers; caching keeps that from re-parsing the same SQL repeatedly.
const cache = new Map();

function prepare(sql) {
  let stmt = cache.get(sql);
  if (!stmt) {
    stmt = new Statement(sql);
    cache.set(sql, stmt);
  }
  return stmt;
}

/** Run raw SQL with no parameters (schema application, maintenance). */
async function exec(sql) {
  if (txContext.getStore()) return void await txContext.getStore().query(sql);
  await withReadOnlyRetry(() => getPool().query(sql));
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

/**
 * Run `fn` inside a single transaction. Commits if it returns, rolls back if it
 * throws. Statements executed inside pick up the transaction's connection
 * automatically via AsyncLocalStorage.
 *
 * Nesting is handled with savepoints rather than by opening a second
 * transaction, so an inner failure can be caught without discarding the outer
 * one.
 */
async function tx(fn) {
  const existing = txContext.getStore();

  if (existing) {
    const name = `sp_${Math.random().toString(36).slice(2, 10)}`;
    await existing.query(`SAVEPOINT ${name}`);
    try {
      const result = await fn(existing);
      await existing.query(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (err) {
      await existing.query(`ROLLBACK TO SAVEPOINT ${name}`);
      throw err;
    }
  }

  // Retried as a whole when a write is refused by a read-only connection: that
  // connection rejects the first write, so nothing was committed and rolling
  // back and re-running fn on a fresh connection is safe (fn must not do
  // irreversible work outside the database before its first write).
  return withReadOnlyRetry(async () => {
    const client = await getPool().connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const result = await txContext.run(client, () => fn(client));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* connection already gone */ }
      if (isReadOnlyError(err)) discard = true;
      throw err;
    } finally {
      // release(true) closes the connection instead of returning it to the pool.
      client.release(discard);
    }
  });
}

async function close() {
  if (pool) {
    await pool.end();
    pool = null;
  }
  cache.clear();
}

module.exports = { prepare, exec, tx, close, getPool, translate, normaliseDialect, withReadMemo };
