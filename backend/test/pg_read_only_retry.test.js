// The pg adapter's retry when Supabase's pooler hands out a read-only
// connection (SQLSTATE 25006). Uses a stubbed pool, so no database is needed.

const test = require('node:test');
const assert = require('node:assert');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgresql://postgres:x@127.0.0.1:1/none';

const pg = require('../src/db/pg/client');

// ---------------------------------------------------------------------------
// Read-only connection retry (stubbed pool, no database needed)
// ---------------------------------------------------------------------------

function readOnlyError() {
  return Object.assign(new Error('cannot execute INSERT in a read-only transaction'), { code: '25006' });
}

test('a statement refused by a read-only connection is retried on a fresh one', async () => {
  const pool = pg.getPool();
  const original = pool.query;
  let calls = 0;
  pool.query = async () => {
    calls += 1;
    if (calls <= 2) throw readOnlyError();
    return { rows: [{ ok: 1 }], rowCount: 1 };
  };
  try {
    const row = await pg.prepare('SELECT 1 AS ok').get();
    assert.deepEqual(row, { ok: 1 });
    assert.equal(calls, 3);
  } finally {
    pool.query = original;
  }
});

test('a persistent read-only error is surfaced after the retries run out', async () => {
  const pool = pg.getPool();
  const original = pool.query;
  let calls = 0;
  pool.query = async () => { calls += 1; throw readOnlyError(); };
  try {
    await assert.rejects(() => pg.prepare('UPDATE t SET a = 1').run(), err => err.code === '25006');
    assert.equal(calls, 4); // first try + 3 retries
  } finally {
    pool.query = original;
  }
});

test('other errors are not retried', async () => {
  const pool = pg.getPool();
  const original = pool.query;
  let calls = 0;
  pool.query = async () => { calls += 1; throw Object.assign(new Error('boom'), { code: '23505' }); };
  try {
    await assert.rejects(() => pg.prepare('SELECT 1').get(), /boom/);
    assert.equal(calls, 1);
  } finally {
    pool.query = original;
  }
});

test('a transaction on a read-only connection is rolled back, discarded and re-run', async () => {
  const pool = pg.getPool();
  const original = pool.connect;
  const released = [];
  let connects = 0;
  pool.connect = async () => {
    connects += 1;
    const readOnly = connects === 1;
    return {
      query: async text => {
        if (readOnly && /^INSERT/i.test(text)) throw readOnlyError();
        return { rows: [], rowCount: 0 };
      },
      release: discard => released.push(Boolean(discard)),
    };
  };
  try {
    let runs = 0;
    const result = await pg.tx(async () => {
      runs += 1;
      await pg.prepare('INSERT INTO t VALUES (1)').run();
      return 'done';
    });
    assert.equal(result, 'done');
    assert.equal(runs, 2);
    assert.deepEqual(released, [true, false]);
  } finally {
    pool.connect = original;
  }
});
