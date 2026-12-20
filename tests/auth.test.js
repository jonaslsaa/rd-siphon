import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeChrome, installFakeFetch, installFakeClock, routes, networkError, flush } from './helpers/fake-chrome.js';
import * as net from '../extension/src/background/net.js';
import * as auth from '../extension/src/background/auth.js';

const { KEYS, ERR, ALARM } = globalThis.RDS;
const GRANT = 'http://oauth.net/grant_type/device/1.0';
const MIN = 60_000;

let chromeH;
let fetchH;
let clk;

beforeEach(() => {
  chromeH = installFakeChrome();
  clk = installFakeClock(net.clock);
  net.__resetForTests();
  auth.__resetForTests();
});

afterEach(() => {
  fetchH?.restore();
  fetchH = null;
  clk.restore();
  chromeH.uninstall();
});

const USER = { id: 1, username: 'alice', email: 'a@example.com', type: 'premium', premium: 86400 * 30, expiration: '2027-01-19T12:00:00.000Z' };

/**
 * A scriptable fake of RD's OAuth endpoints.
 * `pendingPolls` 403s before approval; `credentials` / `token` override answers.
 */
function rdServer({ pendingPolls = 0, expiresIn = 900, interval = 5, credentials, token, user } = {}) {
  const s = { credentialCalls: 0, tokenCalls: [], deviceCalls: 0, userCalls: [], approved: false };
  let n = 0;
  fetchH = installFakeFetch(
    routes({
      'GET /oauth/v2/device/code': (req) => {
        s.deviceCalls++;
        assert.equal(req.query.get('client_id'), 'X245A4XAIBGVM');
        assert.equal(req.query.get('new_credentials'), 'yes');
        n++;
        return {
          json: {
            device_code: `DEV${n}`,
            user_code: `USER${n}`,
            interval,
            expires_in: expiresIn,
            verification_url: 'https://real-debrid.com/device',
            direct_verification_url: `https://real-debrid.com/device?code=USER${n}`,
          },
        };
      },
      'GET /oauth/v2/device/credentials': (req) => {
        s.credentialCalls++;
        assert.equal(req.query.get('client_id'), 'X245A4XAIBGVM');
        if (credentials) return credentials(req, s);
        if (s.credentialCalls <= pendingPolls && !s.approved) return { status: 403, json: { error: null, error_code: null } };
        return { json: { client_id: 'CID', client_secret: 'CSECRET' } };
      },
      'POST /oauth/v2/token': (req) => {
        s.tokenCalls.push(Object.fromEntries(req.form));
        if (token) return token(req, s);
        return { json: { access_token: `AT${s.tokenCalls.length}`, expires_in: 3600, token_type: 'Bearer', refresh_token: `RT${s.tokenCalls.length}` } };
      },
      'GET /rest/1.0/user': (req) => {
        s.userCalls.push(req.headers.authorization);
        return user ? user(req, s) : { json: USER };
      },
      'GET /rest/1.0/disable_access_token': () => ({ status: 204 }),
    }),
  );
  return s;
}

function oauthAuth(overrides = {}) {
  return {
    kind: 'oauth',
    access_token: 'OLD_AT',
    refresh_token: 'OLD_RT',
    client_id: 'CID',
    client_secret: 'CSECRET',
    expires_at: clk.now() + 60 * MIN,
    ...overrides,
  };
}

const local = () => chromeH.storage.local.dump();
const session = () => chromeH.storage.session.dump();
const credentialFetches = () => fetchH.calls.filter((c) => c.path === '/oauth/v2/device/credentials').length;

// ---- device flow ---------------------------------------------------------------

test('device flow happy path: pending → approved → tokens, user, cleanup', async () => {
  const s = rdServer({ pendingPolls: 2 });
  const changes = [];
  auth.onAuthChanged((a) => changes.push(a));

  const login = await auth.startLogin();
  assert.equal(login.status, 'pending');
  assert.equal(login.user_code, 'USER1');
  assert.equal(login.device_code, 'DEV1');
  assert.equal(login.interval, 5);
  assert.equal(login.expires_at, clk.now() + 900_000);

  // Approval tab opened on the direct URL and remembered.
  const created = chromeH.callsTo('tabs.create');
  assert.equal(created.length, 1);
  assert.equal(created[0].args[0].url, 'https://real-debrid.com/device?code=USER1');
  assert.equal(session()[KEYS.login].tabId, login.tabId);
  assert.ok(chromeH.tabs.get(login.tabId));

  // Alarm safety net.
  assert.deepEqual(chromeH.callsTo('alarms.create').at(-1).args, [ALARM.login, { periodInMinutes: 0.5 }]);
  assert.ok(await chrome.alarms.get(ALARM.login));

  // Nothing is polled before the first interval.
  await clk.advance(4999);
  assert.equal(s.credentialCalls, 0);
  await clk.advance(1);
  assert.equal(s.credentialCalls, 1); // 403 pending
  assert.equal(session()[KEYS.login].status, 'pending');
  await clk.advance(5000);
  assert.equal(s.credentialCalls, 2); // 403 pending
  assert.equal(s.tokenCalls.length, 0);
  await clk.advance(5000);
  assert.equal(s.credentialCalls, 3); // approved

  assert.equal(s.tokenCalls.length, 1);
  assert.deepEqual(s.tokenCalls[0], { client_id: 'CID', client_secret: 'CSECRET', code: 'DEV1', grant_type: GRANT });

  const stored = local()[KEYS.auth];
  assert.deepEqual(stored, {
    kind: 'oauth',
    access_token: 'AT1',
    refresh_token: 'RT1',
    client_id: 'CID',
    client_secret: 'CSECRET',
    expires_at: clk.now() + 3600_000,
  });
  assert.equal(local()[KEYS.user].username, 'alice');
  assert.equal(local()[KEYS.user].type, 'premium');
  assert.equal(local()[KEYS.user].email, undefined, 'no personal data beyond the User shape');
  assert.equal(s.userCalls[0], 'Bearer AT1');

  assert.equal(session()[KEYS.login], undefined);
  assert.equal(await chrome.alarms.get(ALARM.login), undefined);
  assert.equal(chromeH.tabs.get(login.tabId), undefined, 'approval tab closed');
  assert.equal(changes.length, 1);
  assert.equal(changes[0].access_token, 'AT1');

  // The loop is over: no more polling.
  await clk.advance(60_000);
  assert.equal(s.credentialCalls, 3);
});

test('keeps the approval tab when closeAuthTab is off or the user navigated away', async () => {
  rdServer();
  await chromeH.storage.local.set({ [KEYS.settings]: { closeAuthTab: false } });
  const a = await auth.startLogin();
  await clk.advance(5000);
  assert.ok(local()[KEYS.auth]);
  assert.ok(chromeH.tabs.get(a.tabId));

  await auth.logout();
  await chromeH.storage.local.set({ [KEYS.settings]: { closeAuthTab: true } });
  const b = await auth.startLogin();
  await chrome.tabs.update(b.tabId, { url: 'https://example.com/' });
  await clk.advance(5000);
  assert.ok(local()[KEYS.auth]);
  assert.ok(chromeH.tabs.get(b.tabId));
});

test('startLogin while pending reuses the login and refocuses its tab', async () => {
  const s = rdServer({ pendingPolls: 100 });
  const first = await auth.startLogin();
  await chrome.tabs.create({ url: 'https://example.com/', active: true }); // user wanders off

  const again = await auth.startLogin();
  assert.equal(s.deviceCalls, 1);
  assert.equal(again.device_code, first.device_code);
  assert.equal(again.tabId, first.tabId);
  const upd = chromeH.callsTo('tabs.update').at(-1);
  assert.deepEqual(upd.args, [first.tabId, { active: true }]);
  assert.equal(chromeH.tabs.get(first.tabId).active, true);
  assert.equal(chromeH.callsTo('windows.update').length, 1);

  // Closed tab → a new one is opened and remembered.
  await chrome.tabs.remove(first.tabId);
  const third = await auth.startLogin();
  assert.equal(s.deviceCalls, 1);
  assert.notEqual(third.tabId, first.tabId);
  assert.equal(session()[KEYS.login].tabId, third.tabId);
  assert.equal(chromeH.callsTo('tabs.create').at(-1).args[0].url, 'https://real-debrid.com/device?code=USER1');

  // Still a single loop: one poll per interval.
  const before = s.credentialCalls;
  await clk.advance(5000);
  assert.equal(s.credentialCalls, before + 1);
});

test('concurrent startLogin calls mint one device code', async () => {
  const s = rdServer({ pendingPolls: 100 });
  const [a, b] = await Promise.all([auth.startLogin(), auth.startLogin()]);
  assert.equal(s.deviceCalls, 1);
  assert.equal(a.device_code, b.device_code);
  assert.equal(chromeH.callsTo('tabs.create').length, 1);
});

test('an expired pending login is replaced by a new one', async () => {
  const s = rdServer({ pendingPolls: 100, expiresIn: 30 });
  await auth.startLogin();
  clk.set(clk.now() + 31_000); // jump without running timers (worker asleep)
  const b = await auth.startLogin();
  assert.equal(s.deviceCalls, 2);
  assert.equal(b.device_code, 'DEV2');
});

test('expiry stores an error state, clears the alarm and stops polling', async () => {
  const s = rdServer({ pendingPolls: 1000, expiresIn: 12 });
  await auth.startLogin();
  await clk.advance(12_000);
  const state = session()[KEYS.login];
  assert.equal(state.status, 'error');
  assert.match(state.error, /expired/i);
  assert.equal(state.client_secret, undefined);
  assert.equal(await chrome.alarms.get(ALARM.login), undefined);
  const polls = s.credentialCalls;
  assert.equal(polls, 2); // at 5 s and 10 s
  await clk.advance(60_000);
  assert.equal(s.credentialCalls, polls);
  assert.equal(local()[KEYS.auth], undefined);

  // A new attempt starts fresh.
  const again = await auth.startLogin();
  assert.equal(again.status, 'pending');
  assert.equal(s.deviceCalls, 2);
});

test('resumeLogin on an expired login (worker was dead) reports the expiry', async () => {
  rdServer({ pendingPolls: 1000, expiresIn: 60 });
  await auth.startLogin();
  clk.dropTimers();
  auth.__resetForTests();
  clk.set(clk.now() + 61_000);
  await auth.handleAlarm({ name: ALARM.login });
  assert.equal(session()[KEYS.login].status, 'error');
  assert.equal(await chrome.alarms.get(ALARM.login), undefined);
});

test('429, 5xx and network errors while polling are transient', async () => {
  let i = 0;
  const answers = [
    () => ({ status: 429, json: { error: 'too_many_requests', error_code: 34 } }),
    () => ({ status: 502, body: '<html>Bad gateway</html>' }),
    () => {
      throw networkError();
    },
    () => ({ status: 403, json: { error: null, error_code: null } }),
    () => ({ json: { client_id: 'CID', client_secret: 'CSECRET' } }),
  ];
  let idx = 0;
  const s = rdServer({
    credentials: (req) => {
      // A network failure is retried on the app host within the same poll: same answer.
      if (req.host === 'https://api.real-debrid.com') idx = Math.min(i++, answers.length - 1);
      return answers[idx]();
    },
  });
  await auth.startLogin();
  for (let k = 0; k < 4; k++) await clk.advance(5000);
  assert.equal(local()[KEYS.auth], undefined);
  assert.equal(session()[KEYS.login].status, 'pending');
  await clk.advance(5000);
  assert.equal(local()[KEYS.auth].access_token, 'AT1');
  assert.equal(s.credentialCalls, 6); // 5 polls, the network one tried on both hosts
});

test('a failed token exchange after approval is retried with the saved credentials', async () => {
  let fail = true;
  const s = rdServer({
    token: (req, st) => {
      if (fail) {
        fail = false;
        return { status: 503, body: '' };
      }
      return { json: { access_token: 'AT_OK', refresh_token: 'RT_OK', expires_in: 3600 } };
    },
  });
  await auth.startLogin();
  await clk.advance(5000);
  assert.equal(s.credentialCalls, 1);
  assert.equal(s.tokenCalls.length, 1);
  assert.equal(local()[KEYS.auth], undefined);
  assert.equal(session()[KEYS.login].client_secret, 'CSECRET'); // kept for the retry
  await clk.advance(5000);
  assert.equal(s.credentialCalls, 1, 'credentials not fetched again');
  assert.equal(s.tokenCalls.length, 2);
  assert.equal(local()[KEYS.auth].access_token, 'AT_OK');
});

test('a 4xx on the token exchange ends the flow with an error', async () => {
  rdServer({ token: () => ({ status: 400, json: { error: 'invalid_grant', error_code: 2 } }) });
  await auth.startLogin();
  await clk.advance(5000);
  const st = session()[KEYS.login];
  assert.equal(st.status, 'error');
  assert.equal(st.client_secret, undefined);
  assert.match(st.error, /refused/);
  assert.equal(await chrome.alarms.get(ALARM.login), undefined);
});

test('resume after a worker restart: state comes back from storage.session', async () => {
  const s = rdServer({ pendingPolls: 1 });
  const login = await auth.startLogin();
  await clk.advance(5000); // one pending poll in the first worker
  assert.equal(s.credentialCalls, 1);

  // Kill the worker: timers vanish, in-memory state vanishes.
  clk.dropTimers();
  net.__resetForTests();
  const fresh = await import(`../extension/src/background/auth.js?restart=${Date.now()}`);
  const changes = [];
  fresh.onAuthChanged((a) => changes.push(a));

  // Alarm fires in the new worker (several times — still one loop).
  await Promise.all([fresh.handleAlarm({ name: ALARM.login }), fresh.resumeLogin(), fresh.resumeLogin()]);
  await fresh.handleAlarm({ name: 'something-else' });
  const resumed = session()[KEYS.login];
  assert.equal(resumed.device_code, login.device_code);
  await clk.advance(4999);
  assert.equal(s.credentialCalls, 1);
  await clk.advance(1);
  assert.equal(s.credentialCalls, 2, 'exactly one poll per interval');
  assert.equal(local()[KEYS.auth].access_token, 'AT1');
  assert.equal(changes.length, 1);
  assert.equal(session()[KEYS.login], undefined);
  assert.equal(await chrome.alarms.get(ALARM.login), undefined);
});

test('only one loop runs no matter how often resumeLogin is called', async () => {
  const s = rdServer({ pendingPolls: 1000 });
  await auth.startLogin();
  for (let k = 0; k < 5; k++) {
    await Promise.all([auth.resumeLogin(), chromeH.fireAlarm(ALARM.login).catch(() => {}), auth.handleAlarm({ name: ALARM.login })]);
    await clk.advance(5000);
  }
  assert.equal(s.credentialCalls, 5);
});

test('cancelLogin clears the state and alarm and stops the loop', async () => {
  const s = rdServer({ pendingPolls: 1000 });
  await auth.startLogin();
  await clk.advance(5000);
  await auth.cancelLogin();
  assert.equal(session()[KEYS.login], undefined);
  assert.equal(await chrome.alarms.get(ALARM.login), undefined);
  const polls = s.credentialCalls;
  await clk.advance(30_000);
  assert.equal(s.credentialCalls, polls);
  assert.equal(clk.pending(), 0);

  // resumeLogin with nothing pending is a no-op.
  assert.equal(await auth.resumeLogin(), null);
});

test('cancel then start again while the old loop sleeps: a single loop polls the new code', async () => {
  const s = rdServer({ pendingPolls: 1000 });
  await auth.startLogin();
  await clk.advance(2000);
  await auth.cancelLogin();
  const b = await auth.startLogin();
  assert.equal(b.device_code, 'DEV2');
  await clk.advance(5000);
  const codes = fetchH.calls.filter((c) => c.path === '/oauth/v2/device/credentials').map((c) => c.query.get('code'));
  assert.deepEqual(codes, ['DEV2']);
});

// ---- tokens ----------------------------------------------------------------------

test('getAccessToken: NO_AUTH when signed out, stored token when fresh', async () => {
  rdServer();
  await assert.rejects(auth.getAccessToken(), (e) => e.code === ERR.NO_AUTH);
  await chromeH.storage.local.set({ [KEYS.auth]: oauthAuth() });
  assert.equal(await auth.getAccessToken(), 'OLD_AT');
  assert.equal(fetchH.calls.length, 0);
});

test('getAuth ignores malformed records', async () => {
  await chromeH.storage.local.set({ [KEYS.auth]: { kind: 'oauth' } });
  assert.equal(await auth.getAuth(), null);
});

test('refreshes within 5 minutes of expiry and stores the new refresh token', async () => {
  const s = rdServer();
  await chromeH.storage.local.set({ [KEYS.auth]: oauthAuth({ expires_at: clk.now() + 4 * MIN }) });
  assert.equal(await auth.getAccessToken(), 'AT1');
  assert.deepEqual(s.tokenCalls[0], { client_id: 'CID', client_secret: 'CSECRET', code: 'OLD_RT', grant_type: GRANT });
  const a = local()[KEYS.auth];
  assert.equal(a.access_token, 'AT1');
  assert.equal(a.refresh_token, 'RT1');
  assert.equal(a.expires_at, clk.now() + 3600_000);
  assert.equal(a.client_secret, 'CSECRET');
  // Now fresh: no second refresh.
  assert.equal(await auth.getAccessToken(), 'AT1');
  assert.equal(s.tokenCalls.length, 1);
});

test('forceRefresh refreshes a fresh token; staleToken skips it when already replaced', async () => {
  const s = rdServer();
  await chromeH.storage.local.set({ [KEYS.auth]: oauthAuth() });
  assert.equal(await auth.getAccessToken({ forceRefresh: true }), 'AT1');
  assert.equal(s.tokenCalls.length, 1);
  assert.equal(await auth.getAccessToken({ forceRefresh: true, staleToken: 'OLD_AT' }), 'AT1');
  assert.equal(s.tokenCalls.length, 1);
  assert.equal(await auth.getAccessToken({ forceRefresh: true, staleToken: 'AT1' }), 'AT2');
  assert.equal(s.tokenCalls.length, 2);
});

test('concurrent callers share one refresh', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const s = rdServer({
    token: async () => {
      await gate;
      return { json: { access_token: 'NEW', refresh_token: 'NEW_RT', expires_in: 3600 } };
    },
  });
  await chromeH.storage.local.set({ [KEYS.auth]: oauthAuth({ expires_at: clk.now() - 1 }) });
  const all = Promise.all([auth.getAccessToken(), auth.getAccessToken(), auth.getAccessToken({ forceRefresh: true })]);
  await flush();
  release();
  assert.deepEqual(await all, ['NEW', 'NEW', 'NEW']);
  assert.equal(s.tokenCalls.length, 1);
  // The shared promise is released afterwards: a later forced refresh makes a new call.
  await auth.getAccessToken({ forceRefresh: true, staleToken: 'NEW' });
  assert.equal(s.tokenCalls.length, 2);
});

for (const status of [400, 401, 403]) {
  test(`refresh answered ${status} clears auth, fires onAuthChanged(null), throws BAD_TOKEN`, async () => {
    rdServer({ token: () => ({ status, json: { error: 'invalid_grant', error_code: 8 } }) });
    await chromeH.storage.local.set({ [KEYS.auth]: oauthAuth({ expires_at: 0 }), [KEYS.user]: { username: 'alice' } });
    const changes = [];
    auth.onAuthChanged((a) => changes.push(a));
    await assert.rejects(auth.getAccessToken(), (e) => e instanceof net.RdError && e.code === ERR.BAD_TOKEN);
    assert.equal(local()[KEYS.auth], undefined);
    assert.equal(local()[KEYS.user], undefined);
    assert.deepEqual(changes, [null]);
  });
}

test('refresh 5xx / 429 / network keeps auth', async () => {
  const answers = [
    () => ({ status: 503, body: '<html>down</html>' }),
    () => ({ status: 429, json: { error: 'too_many_requests', error_code: 34 } }),
    () => {
      throw networkError();
    },
  ];
  let i = 0;
  rdServer({ token: () => answers[i++]() });
  await chromeH.storage.local.set({ [KEYS.auth]: oauthAuth({ expires_at: 0 }) });
  const changes = [];
  auth.onAuthChanged((a) => changes.push(a));
  await assert.rejects(auth.getAccessToken(), (e) => e.code === ERR.RD_ERROR);
  await assert.rejects(auth.getAccessToken(), (e) => e.code === ERR.RATE_LIMITED);
  await assert.rejects(auth.getAccessToken(), (e) => e.code === ERR.NETWORK);
  assert.equal(local()[KEYS.auth].access_token, 'OLD_AT');
  assert.deepEqual(changes, []);
});

test('a logout during a refresh is not undone by the refresh', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  rdServer({
    token: async () => {
      await gate;
      return { json: { access_token: 'NEW', refresh_token: 'NEW_RT', expires_in: 3600 } };
    },
  });
  await chromeH.storage.local.set({ [KEYS.auth]: oauthAuth({ expires_at: 0 }) });
  const p = auth.getAccessToken();
  await flush();
  await chromeH.storage.local.remove(KEYS.auth);
  release();
  await assert.rejects(p, (e) => e.code === ERR.NO_AUTH);
  assert.equal(local()[KEYS.auth], undefined);
});

test('private token: forceRefresh clears it and throws BAD_TOKEN', async () => {
  rdServer();
  await chromeH.storage.local.set({ [KEYS.auth]: { kind: 'token', access_token: 'PRIV' } });
  assert.equal(await auth.getAccessToken(), 'PRIV');
  const changes = [];
  auth.onAuthChanged((a) => changes.push(a));
  await assert.rejects(auth.getAccessToken({ forceRefresh: true }), (e) => e.code === ERR.BAD_TOKEN);
  assert.equal(local()[KEYS.auth], undefined);
  assert.deepEqual(changes, [null]);
  assert.equal(fetchH.calls.length, 0);
});

// ---- private token, user, logout -----------------------------------------------

test('setPrivateToken validates with GET /user and stores kind token', async () => {
  const s = rdServer();
  const changes = [];
  auth.onAuthChanged((a) => changes.push(a));
  const user = await auth.setPrivateToken('  PRIVTOKEN \n');
  assert.equal(user.username, 'alice');
  assert.equal(s.userCalls[0], 'Bearer PRIVTOKEN');
  assert.deepEqual(local()[KEYS.auth], { kind: 'token', access_token: 'PRIVTOKEN' });
  assert.equal(local()[KEYS.user].username, 'alice');
  assert.deepEqual(changes, [{ kind: 'token', access_token: 'PRIVTOKEN' }]);
});

test('setPrivateToken rejects a bad token without storing anything', async () => {
  rdServer({ user: () => ({ status: 401, json: { error: 'bad_token', error_code: 8 } }) });
  await assert.rejects(auth.setPrivateToken('nope'), (e) => e.code === ERR.BAD_TOKEN && /rejected/.test(e.message));
  await assert.rejects(auth.setPrivateToken('   '), (e) => e.code === ERR.BAD_TOKEN);
  assert.equal(local()[KEYS.auth], undefined);
});

test('setPrivateToken cancels a pending device login', async () => {
  rdServer({ pendingPolls: 1000 });
  await auth.startLogin();
  await auth.setPrivateToken('PRIV');
  assert.equal(session()[KEYS.login], undefined);
  assert.equal(await chrome.alarms.get(ALARM.login), undefined);
});

test('refreshUser stores the User shape; a 401 triggers one refresh + replay', async () => {
  let first = true;
  const s = rdServer({
    user: (req) => {
      if (first) {
        first = false;
        return { status: 401, json: { error: 'bad_token', error_code: 8 } };
      }
      return { json: USER };
    },
  });
  await chromeH.storage.local.set({ [KEYS.auth]: oauthAuth() });
  const user = await auth.refreshUser();
  assert.deepEqual(user, { username: 'alice', type: 'premium', premium: 86400 * 30, expiration: USER.expiration, fetched_at: clk.now() });
  assert.deepEqual(local()[KEYS.user], user);
  assert.deepEqual(s.userCalls, ['Bearer OLD_AT', 'Bearer AT1']);
  assert.equal(s.tokenCalls.length, 1);
});

test('logout (oauth) clears storage, notifies, and disables the token on RD', async () => {
  rdServer();
  await chromeH.storage.local.set({ [KEYS.auth]: oauthAuth(), [KEYS.user]: { username: 'alice' }, [KEYS.settings]: { autoDownload: true } });
  const changes = [];
  auth.onAuthChanged((a) => changes.push(a));
  await auth.logout();
  assert.equal(local()[KEYS.auth], undefined);
  assert.equal(local()[KEYS.user], undefined);
  assert.deepEqual(local()[KEYS.settings], { autoDownload: true });
  assert.deepEqual(changes, [null]);
  const disable = fetchH.calls.find((c) => c.path === '/rest/1.0/disable_access_token');
  assert.equal(disable.headers.authorization, 'Bearer OLD_AT');
});

test('logout (private token) does not disable the token on RD; failures are ignored', async () => {
  rdServer();
  await chromeH.storage.local.set({ [KEYS.auth]: { kind: 'token', access_token: 'PRIV' } });
  await auth.logout();
  assert.equal(fetchH.calls.length, 0);
  assert.equal(local()[KEYS.auth], undefined);

  fetchH.setHandler(() => {
    throw networkError();
  });
  await chromeH.storage.local.set({ [KEYS.auth]: oauthAuth() });
  await auth.logout(); // does not throw
  assert.equal(local()[KEYS.auth], undefined);
});

test('onAuthChanged returns an unsubscribe function and survives throwing listeners', async () => {
  rdServer();
  const seen = [];
  const off = auth.onAuthChanged(() => seen.push('a'));
  auth.onAuthChanged(() => {
    throw new Error('listener bug');
  });
  auth.onAuthChanged(() => seen.push('c'));
  const warn = console.warn;
  console.warn = () => {};
  try {
    await auth.logout();
    off();
    await auth.logout();
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(seen, ['a', 'c', 'c']);
});
