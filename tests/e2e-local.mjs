/**
 * End-to-end test against a local mock of the z.ai API (no network, no real
 * token). Exercises the full wiring of index.js: quota fetch, grant parsing,
 * decision rules, consume POST body (requestId/recordId/grantType), the
 * post-consume quota re-fetch, dry-run behavior, and the auth-failure exit.
 *
 * Run: node tests/e2e-local.mjs
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX = resolve(HERE, '..', 'index.js');
const GOOD_TOKEN = 'good-local-test-token';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------- mock API

/** Shanghai-wall-clock timestamp string for now + deltaMs. */
function shanghaiStr(deltaMs) {
  const d = new Date(Date.now() + deltaMs + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function startMock({ pct, refuseUse = false, weekPct = null, weekPctAgain = weekPct, noFive = false }) {
  const state = { usePosts: [], consumed: false, quotaReads: 0 };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.headers.authorization !== `Bearer ${GOOD_TOKEN}`) {
      send({ code: 1001, msg: 'Authentication parameter not received in Header, unable to authenticate', success: false });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/monitor/usage/quota/limit') {
      state.quotaReads += 1;
      send({
        code: 200, msg: 'success', success: true,
        data: {
          level: weekPct === null ? 'pro' : 'max',
          limits: [
            { type: 'TIME_LIMIT', unit: 5, number: 5, percentage: 3, nextResetTime: Date.now() + 3600_000 },
            { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: state.consumed ? 0 : pct, nextResetTime: Date.now() + (state.consumed ? 5 * 3600_000 : 45 * 60_000) },
            ...(weekPct === null ? [] : [{ type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: state.consumed ? 0 : state.quotaReads > 1 ? weekPctAgain : weekPct, nextResetTime: Date.now() + 6 * 86400_000 }]),
          ],
        },
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/biz/customer-package-reset/list') {
      send({
        code: 200, msg: 'success', success: true,
        data: {
          customerId: 1, targetType: 'PERSONAL',
          lastFiveHourResetTime: null, lastWeekResetTime: null,
          fiveHourResets: noFive ? [] : [
            { recordId: 9001, grantType: 'DIRECT', expireTime: shanghaiStr(60 * 1000), available: true },   // soonest
            { recordId: 9002, grantType: 'DIRECT', expireTime: shanghaiStr(6 * 3600 * 1000), available: true },
            { recordId: 9003, grantType: 'DIRECT', expireTime: shanghaiStr(6 * 3600 * 1000), available: false },
            { recordId: 9004, grantType: 'DIRECT', expireTime: shanghaiStr(-3600 * 1000), available: true }, // expired
          ],
          weekResets: weekPct === null ? [] : [{ recordId: 16, grantType: 'GLOBAL', expireTime: shanghaiStr(60 * 1000), available: !state.consumed }],
        },
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/biz/customer-package-reset/use') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        state.usePosts.push({ headers: req.headers, body: parsed });
        if (refuseUse) {
          send({ code: 500, msg: 'reset record is locked', success: false });
          return;
        }
        state.consumed = true;
        send({ code: 200, msg: 'success', success: true, data: true });
      });
      return;
    }
    send({ code: 404, msg: 'not found', success: false });
  });
  return new Promise((resolveReady) => {
    server.listen(0, '127.0.0.1', () => resolveReady({ server, state }));
  });
}

/**
 * Spawn `node index.js --once ...` asynchronously (NOT spawnSync: a sync spawn
 * blocks this process's event loop, and the mock server would never accept
 * the child's HTTP connection).
 */
function runOnce(env, args) {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(process.execPath, [INDEX, '--once', ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const killer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => { clearTimeout(killer); rejectDone(e); });
    child.on('close', (code) => { clearTimeout(killer); resolveDone({ code, out, err }); });
  });
}

// ---------------------------------------------------------------- scenarios

const results = [];
const scenario = async (name, fn) => {
  try {
    await fn();
    results.push([name, null]);
    console.log(`PASS  ${name}`);
  } catch (e) {
    results.push([name, e]);
    console.log(`FAIL  ${name}`);
    console.log(`      ${e.message.split('\n').join('\n      ')}`);
  }
};

await scenario('e2e: high usage (98%) in dry-run -> logs decision, never POSTs /use', async () => {
  const { server, state } = await startMock({ pct: 98 });
  try {
    const { code, out } = await runOnce({ ZAI_TOKEN: GOOD_TOKEN, ZAI_API_BASE: `http://127.0.0.1:${server.address().port}/api` }, ['--dry-run']);
    assert.equal(code, 0, `exit code ${code}\nstdout:\n${out}`);
    assert.match(out, /\[grant\] recordId=9001 .*usable=true/);
    assert.match(out, /\[use\] dry-run: would consume recordId=9001 .*rule=high-usage/);
    assert.match(out, /\[poll\] pct=98% windowResetsAt=\S+ grants\(usable\)=2 total=4 soonestExpires=\S+\+08:00 in=/);
    assert.equal(state.usePosts.length, 0, 'dry-run must not POST /use');
  } finally {
    server.close();
  }
});

await scenario('e2e: high usage (98%) live -> consumes SOONEST grant, correct POST body, post-consume pct logged', async () => {
  const { server, state } = await startMock({ pct: 98 });
  try {
    const { code, out } = await runOnce({ ZAI_TOKEN: GOOD_TOKEN, ZAI_API_BASE: `http://127.0.0.1:${server.address().port}/api` }, []);
    assert.equal(code, 0, `exit code ${code}\nstdout:\n${out}`);
    assert.equal(state.usePosts.length, 1, 'exactly one consume POST expected');
    const body = state.usePosts[0].body;
    assert.equal(body.targetType, 'PERSONAL');
    assert.equal(body.resetType, 'FIVE_HOUR');
    assert.equal(body.recordId, 9001, 'must consume the soonest-expiring usable grant');
    assert.equal(body.grantType, 'DIRECT');
    assert.match(body.requestId, UUID_RE, 'requestId must be a uuid');
    assert.match(out, /\[use\] recordId=9001 .*consumed \(code=200 msg="success"\)/);
    assert.match(out, /\[use\] cooldown 90s/);
    assert.match(out, /\[use\] post-consume quota pct=0% .*— reset verified/);
  } finally {
    server.close();
  }
});

await scenario('e2e: below threshold + grant expiring in 60s -> expiring-grant rule fires in dry-run', async () => {
  const { server, state } = await startMock({ pct: 50 });
  try {
    const { code, out } = await runOnce({ ZAI_TOKEN: GOOD_TOKEN, ZAI_API_BASE: `http://127.0.0.1:${server.address().port}/api` }, ['--dry-run']);
    assert.equal(code, 0, `exit code ${code}\nstdout:\n${out}`);
    assert.match(out, /rule=expiring-grant/);
    assert.equal(state.usePosts.length, 0);
  } finally {
    server.close();
  }
});

await scenario('e2e: below MIN_USAGE_PCT + grant expiring -> guard skips and logs why', async () => {
  const { server } = await startMock({ pct: 0 });
  try {
    const { code, out } = await runOnce({ ZAI_TOKEN: GOOD_TOKEN, ZAI_API_BASE: `http://127.0.0.1:${server.address().port}/api` }, ['--dry-run']);
    assert.equal(code, 0, `exit code ${code}\nstdout:\n${out}`);
    assert.match(out, /kind=min-usage-guard/);
    assert.doesNotMatch(out, /rule=/);
  } finally {
    server.close();
  }
});

await scenario('e2e: bad token -> clean fatal auth message, exit 1', async () => {
  const { server } = await startMock({ pct: 50 });
  try {
    const { code, out, err } = await runOnce({ ZAI_TOKEN: 'wrong-token', ZAI_API_BASE: `http://127.0.0.1:${server.address().port}/api` }, ['--dry-run']);
    assert.equal(code, 1, `exit code ${code}`);
    assert.match(err, /\[fatal\] API rejected the token .*code=1001/);
    assert.doesNotMatch(out, /\[use\]/);
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------- telegram alerts

const TG_TOKEN = '12345678:local-test-bot-token';

/** Mock Telegram; `failFirst` answers the first N sends with HTTP 500. */
function startTelegram({ failFirst = 0 } = {}) {
  const sent = [];
  let calls = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls += 1;
      const bad = calls <= failFirst;
      if (!bad) sent.push({ url: req.url, body: JSON.parse(body) });
      res.writeHead(bad ? 500 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: !bad }));
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, sent, calls: () => calls })));
}

/** Run the monitor (not --once) until `until()` is true or 10 s passed; then stop it. */
async function runMonitor(env, until, args = ['--dry-run']) {
  const child = spawn(process.execPath, [INDEX, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let all = '';
  let exited = null;
  child.stdout.on('data', (c) => { all += c; });
  child.stderr.on('data', (c) => { all += c; });
  child.on('close', (code) => { exited = code; });
  const end = Date.now() + 10000;
  while (!until() && exited === null && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  await new Promise((r) => setTimeout(r, 300)); // room for a wrong extra message
  const alive = exited === null;
  child.kill('SIGKILL');
  return { alive, all };
}

const tgEnv = (tg) => ({
  TELEGRAM_BOT_TOKEN: TG_TOKEN,
  TELEGRAM_CHAT_ID: '42',
  TELEGRAM_API_BASE: `http://127.0.0.1:${tg.server.address().port}`,
  RETRY_BASE_MS: '50',
  RETRY_MAX_MS: '50',
});

await scenario('telegram: refused token -> ONE message at once, monitor keeps running, no secret in it', async () => {
  const api = await startMock({ pct: 50 });
  const tg = await startTelegram();
  try {
    let polls = 0;
    api.server.on('request', () => { polls += 1; });
    const { alive, all } = await runMonitor({ ...tgEnv(tg), ZAI_TOKEN: 'wrong-token', ZAI_API_BASE: `http://127.0.0.1:${api.server.address().port}/api` }, () => polls >= 4);
    assert.ok(alive, `must not exit\n${all}`);
    assert.equal(tg.sent.length, 1, all);
    assert.equal(tg.sent[0].url, `/bot${TG_TOKEN}/sendMessage`);
    assert.equal(tg.sent[0].body.chat_id, '42');
    assert.match(tg.sent[0].body.text, /Z\.ai refused the key/);
    for (const secret of [TG_TOKEN, 'wrong-token']) {
      assert.ok(!tg.sent[0].body.text.includes(secret));
      assert.ok(!all.includes(secret), 'secret in the log');
    }
  } finally { api.server.close(); tg.server.close(); }
});

await scenario('telegram: unreachable API -> message only after ALERT_AFTER_SEC', async () => {
  const tg = await startTelegram();
  try {
    const env = { ...tgEnv(tg), ZAI_TOKEN: GOOD_TOKEN, ZAI_API_BASE: 'http://127.0.0.1:1/api' };
    const t0 = Date.now();
    await runMonitor({ ...env, ALERT_AFTER_SEC: '600' }, () => Date.now() - t0 > 1000);
    assert.equal(tg.sent.length, 0, 'a short outage stays quiet');
    await runMonitor({ ...env, ALERT_AFTER_SEC: '1' }, () => tg.sent.length > 0);
    assert.equal(tg.sent.length, 1);
    assert.match(tg.sent[0].body.text, /cannot reach Z\.ai/);
  } finally { tg.server.close(); }
});

await scenario('telegram: works again -> one recovery message', async () => {
  const api = await startMock({ pct: 50 });
  const port = api.server.address().port;
  await new Promise((r) => api.server.close(r));
  const tg = await startTelegram();
  let back = null;
  try {
    const { all } = await runMonitor({ ...tgEnv(tg), ALERT_AFTER_SEC: '0', ZAI_TOKEN: GOOD_TOKEN, ZAI_API_BASE: `http://127.0.0.1:${port}/api` }, () => {
      if (tg.sent.length === 1 && !back) back = api.server.listen(port, '127.0.0.1');
      return tg.sent.length >= 2;
    });
    assert.equal(tg.sent.length, 2, all);
    assert.match(tg.sent[1].body.text, /works again/);
  } finally { api.server.close(); tg.server.close(); }
});

await scenario('telegram: a failed send is tried again', async () => {
  const api = await startMock({ pct: 50 });
  const tg = await startTelegram({ failFirst: 2 });
  try {
    const { alive, all } = await runMonitor({ ...tgEnv(tg), ZAI_TOKEN: 'wrong-token', ZAI_API_BASE: `http://127.0.0.1:${api.server.address().port}/api` }, () => tg.sent.length > 0);
    assert.ok(alive, all);
    assert.equal(tg.sent.length, 1, all);
    assert.equal(tg.calls(), 3);
    assert.ok(!all.includes(TG_TOKEN), 'bot token in the log');
  } finally { api.server.close(); tg.server.close(); }
});

await scenario('telegram: Z.ai refuses to use a reset -> ONE message per reset, with the reason and the time left', async () => {
  const api = await startMock({ pct: 98, refuseUse: true });
  const tg = await startTelegram();
  try {
    const { alive, all } = await runMonitor({ ...tgEnv(tg), POLL_INTERVAL_SEC: '5', COOLDOWN_SEC: '0', ZAI_TOKEN: GOOD_TOKEN, ZAI_API_BASE: `http://127.0.0.1:${api.server.address().port}/api` }, () => api.state.usePosts.length >= 2, []);
    assert.ok(alive, all);
    assert.ok(api.state.usePosts.length >= 2, `it keeps trying\n${all}`);
    assert.equal(tg.sent.length, 1, all);
    assert.match(tg.sent[0].body.text, /could not use a free quota reset/);
    assert.match(tg.sent[0].body.text, /reset record is locked/);
    assert.match(tg.sent[0].body.text, /expires in (1m0s|\d+s)\./);
    assert.ok(!tg.sent[0].body.text.includes(GOOD_TOKEN));
  } finally { api.server.close(); tg.server.close(); }
});

await scenario('telegram: a reset that is used -> no message', async () => {
  const api = await startMock({ pct: 98 });
  const tg = await startTelegram();
  try {
    const { all } = await runMonitor({ ...tgEnv(tg), ZAI_TOKEN: GOOD_TOKEN, ZAI_API_BASE: `http://127.0.0.1:${api.server.address().port}/api` }, () => api.state.usePosts.length >= 1, []);
    assert.equal(api.state.usePosts.length, 1, all);
    assert.equal(tg.sent.length, 0, all);
  } finally { api.server.close(); tg.server.close(); }
});

await scenario('telegram: --test-alert sends one message and exits', async () => {
  const tg = await startTelegram();
  try {
    const { code, err } = await runOnce({ ...tgEnv(tg), ZAI_TOKEN: GOOD_TOKEN, ZAI_API_BASE: 'http://127.0.0.1:1/api' }, ['--test-alert']);
    assert.equal(code, 0, err);
    assert.equal(tg.sent.length, 1);
  } finally { tg.server.close(); }
});

// ---------------------------------------------------------------- weekly reset

const max = (api, more = {}) => ({ ZAI_TOKEN: GOOD_TOKEN, ZAI_API_BASE: `http://127.0.0.1:${api.server.address().port}/api`, WEEKLY_THRESHOLD_PCT: '99', ACCOUNT_NAME: 'Max', ...more });

await scenario('weekly: 99% of the week -> the weekly reset is used once, as the web page does it, after a second reading', async () => {
  const api = await startMock({ pct: 40, weekPct: 99, noFive: true });
  try {
    const { code, out } = await runOnce(max(api), []);
    assert.equal(code, 0, out);
    assert.equal(api.state.usePosts.length, 1, out);
    const { requestId, ...body } = api.state.usePosts[0].body;
    assert.deepEqual(body, { targetType: 'PERSONAL', resetType: 'WEEK', recordId: 16, grantType: 'GLOBAL' });
    assert.match(requestId, UUID_RE);
    assert.ok(api.state.quotaReads >= 3, 'read, read again before using it, read after it');
    assert.match(out, /week=0%/);
  } finally { api.server.close(); }
});

await scenario('weekly: 98% of the week, the reset expires in a minute, the 5-hour window is full -> not used', async () => {
  const api = await startMock({ pct: 100, weekPct: 98, noFive: true });
  try {
    const { code, out } = await runOnce(max(api), []);
    assert.equal(code, 0, out);
    assert.equal(api.state.usePosts.length, 0, out);
    assert.match(out, /week=98%/);
  } finally { api.server.close(); }
});

await scenario('weekly: the second reading does not confirm 99% -> not used', async () => {
  const api = await startMock({ pct: 40, weekPct: 100, weekPctAgain: 12, noFive: true });
  try {
    const { out, err } = await runOnce(max(api), []);
    assert.equal(api.state.usePosts.length, 0, out);
    assert.match(out + err, /not confirmed/);
  } finally { api.server.close(); }
});

await scenario('weekly: not switched on (the Pro account) -> never used, not even at 100%', async () => {
  const api = await startMock({ pct: 40, weekPct: 100, noFive: true });
  try {
    const { out } = await runOnce(max(api, { WEEKLY_THRESHOLD_PCT: '' }), []);
    assert.equal(api.state.usePosts.length, 0, out);
  } finally { api.server.close(); }
});

await scenario('weekly: dry-run says what it would do and uses nothing', async () => {
  const api = await startMock({ pct: 40, weekPct: 99, noFive: true });
  try {
    const { out } = await runOnce(max(api), ['--dry-run']);
    assert.equal(api.state.usePosts.length, 0, out);
    assert.match(out, /dry-run: would consume recordId=16 .*rule=weekly-high-usage/);
  } finally { api.server.close(); }
});

await scenario('telegram: the weekly reset is used -> one message that names the account', async () => {
  const api = await startMock({ pct: 40, weekPct: 99, noFive: true });
  const tg = await startTelegram();
  try {
    const { all } = await runMonitor({ ...tgEnv(tg), ...max(api) }, () => tg.sent.length >= 1, []);
    assert.equal(tg.sent.length, 1, all);
    assert.match(tg.sent[0].body.text, /^zai-quota-guard \(Max\): used the free weekly reset at 99% of the week\. The week is at 0% now\.$/);
  } finally { api.server.close(); tg.server.close(); }
});

await scenario('telegram: Z.ai refuses the weekly reset -> one message that says weekly', async () => {
  const api = await startMock({ pct: 40, weekPct: 99, noFive: true, refuseUse: true });
  const tg = await startTelegram();
  try {
    const { all } = await runMonitor({ ...tgEnv(tg), ...max(api), POLL_INTERVAL_SEC: '5', COOLDOWN_SEC: '0' }, () => api.state.usePosts.length >= 2, []);
    assert.equal(tg.sent.length, 1, all);
    assert.match(tg.sent[0].body.text, /^zai-quota-guard \(Max\): could not use a free weekly reset/);
  } finally { api.server.close(); tg.server.close(); }
});

// ---------------------------------------------------------------- summary

const failed = results.filter(([, e]) => e).length;
console.log(`\n${results.length - failed}/${results.length} e2e scenarios passed`);
process.exit(failed > 0 ? 1 : 0);
