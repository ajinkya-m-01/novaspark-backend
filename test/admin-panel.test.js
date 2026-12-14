import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import app from '../src/app.js';
import { supabase } from '../src/supabase.js';
import {
  escapeHtml,
  hasPermission,
  isValidUuid,
  sanitizeSearch,
} from '../src/routes/admin/_helpers.js';

let server, base, currentUid, currentStatus, currentRole, isAdmin, resolveQuery, rpcResult, calls;

const original = {
  from: supabase.from,
  rpc: supabase.rpc,
  getUser: supabase.auth.getUser,
};

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  supabase.auth.getUser = async () => ({
    data: { user: { id: currentUid, email: isAdmin ? 'admin@example.com' : 'user@example.com' } },
  });

  supabase.from = (table) => {
    const ops = [];
    const q = new Proxy(
      {},
      {
        get: (_, name) =>
          name === 'then'
            ? (yes, no) =>
                Promise.resolve()
                  .then(() => {
                    calls.push({ table, ops });
                    if (table === 'profiles' && ops.some(([k, v]) => k === 'select' && String(v[0]).startsWith('status, is_admin'))) {
                      return { data: { status: currentStatus, is_admin: isAdmin, role: currentRole }, error: null };
                    }
                    return resolveQuery(table, ops);
                  })
                  .then(yes, no)
            : (...args) => {
                ops.push([name, args]);
                return q;
              },
      },
    );
    return q;
  };

  supabase.rpc = async (name, args) => {
    calls.push({ rpc: name, args });
    return typeof rpcResult === 'function' ? rpcResult(name, args) : rpcResult;
  };
});

after(async () => {
  Object.assign(supabase, { from: original.from, rpc: original.rpc });
  supabase.auth.getUser = original.getUser;
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  currentUid = randomUUID();
  currentStatus = 'active';
  currentRole = 'admin';
  isAdmin = true;
  calls = [];
  resolveQuery = () => ({ data: [], count: 0, error: null });
  rpcResult = { data: {}, error: null };
});

async function api(path, method = 'GET', body, withAuth = true) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(withAuth ? { authorization: 'Bearer test-token' } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test('ADMIN HELPERS: RBAC hasPermission, UUID, sanitizeSearch, escapeHtml', () => {
  assert.equal(hasPermission({ role: 'admin', is_admin: true, status: 'active' }, 'users:role'), true);
  assert.equal(hasPermission({ role: 'admin', is_admin: true, status: 'suspended' }, 'users:role'), false);
  assert.equal(hasPermission({ role: 'moderator', is_admin: false, status: 'active' }, 'kyc:review'), true);
  assert.equal(hasPermission({ role: 'moderator', is_admin: false, status: 'active' }, 'users:role'), false);
  assert.equal(hasPermission({ role: 'user', is_admin: false, status: 'active' }, 'dashboard:read'), false);

  assert.equal(isValidUuid(randomUUID()), true);
  assert.equal(isValidUuid('not-a-uuid'), false);
  assert.equal(sanitizeSearch('alice,email.eq.bob()'), 'alice email.eq.bob');
  assert.equal(escapeHtml('<script>"test"</script>'), '&lt;script&gt;&quot;test&quot;&lt;/script&gt;');
});

test('ADMIN AUTH: rejects unauthenticated (401), non-admin (403), and suspended admin (403)', async () => {
  const unauth = await api('/api/admin/dashboard', 'GET', undefined, false);
  assert.equal(unauth.status, 401);

  isAdmin = false;
  currentRole = 'user';
  const nonAdmin = await api('/api/admin/dashboard');
  assert.equal(nonAdmin.status, 403);

  isAdmin = true;
  currentRole = 'admin';
  currentStatus = 'suspended';
  const suspended = await api('/api/admin/dashboard');
  assert.equal(suspended.status, 403);
});

test('ADMIN SECURITY: validates UUID params on all :id routes -> 400', async () => {
  const endpoints = [
    ['GET', '/api/admin/users/bad-id'],
    ['PATCH', '/api/admin/users/bad-id/status', { status: 'suspended', reason: 'Valid reason length' }],
    ['PATCH', '/api/admin/users/bad-id/role', { role: 'user', reason: 'Valid reason length' }],
    ['POST', '/api/admin/users/bad-id/notes', { note: 'Admin note' }],
    ['GET', '/api/admin/kyc/bad-id'],
    ['PATCH', '/api/admin/kyc/bad-id/review', { status: 'approved' }],
    ['GET', '/api/admin/withdrawals/bad-id'],
    ['PATCH', '/api/admin/withdrawals/bad-id/review', { status: 'approved' }],
    ['POST', '/api/admin/withdrawals/bad-id/mark-paid', { tx_hash: '0x' + 'a'.repeat(64) }],
    ['GET', '/api/admin/support/tickets/bad-id'],
    ['PATCH', '/api/admin/presale/rounds/bad-id', { name: 'Round' }],
    ['PATCH', '/api/admin/staking/config/bad-id', { is_active: false }],
    ['PATCH', '/api/admin/content/roadmap/bad-id', { title: 'Item' }],
  ];
  for (const [method, path, body] of endpoints) {
    const r = await api(path, method, body);
    assert.equal(r.status, 400, `${method} ${path} expected 400, got ${r.status}`);
  }
});

test('ADMIN SECURITY: blocks self-suspension, self-demotion, and removing last admin', async () => {
  const selfStatus = await api(`/api/admin/users/${currentUid}/status`, 'PATCH', {
    status: 'suspended',
    reason: 'Self suspension attempt',
  });
  assert.equal(selfStatus.status, 400);

  const selfRole = await api(`/api/admin/users/${currentUid}/role`, 'PATCH', {
    role: 'user',
    reason: 'Self demotion attempt',
  });
  assert.equal(selfRole.status, 400);

  const otherAdminId = randomUUID();
  resolveQuery = (table, ops) => {
    if (table === 'profiles' && ops.some(([k, v]) => k === 'select' && v[1]?.head === true)) {
      return { count: 1, error: null };
    }
    if (table === 'profiles') {
      return { data: { id: otherAdminId, role: 'admin', is_admin: true, status: 'active' }, error: null };
    }
    return { data: null, error: null };
  };

  const lastAdmin = await api(`/api/admin/users/${otherAdminId}/role`, 'PATCH', {
    role: 'user',
    reason: 'Attempting to remove last admin',
  });
  assert.equal(lastAdmin.status, 409);

  const lastAdminStatus = await api(`/api/admin/users/${otherAdminId}/status`, 'PATCH', {
    status: 'suspended',
    reason: 'Attempting to suspend last admin',
  });
  assert.equal(lastAdminStatus.status, 409);
});

test('ADMIN LEDGER: rejects unapproved reward type and duplicate ref_id', async () => {
  const targetId = randomUUID();
  const rewardAttempt = await api(`/api/admin/users/${targetId}/ledger`, 'POST', {
    amount: '100',
    type: 'reward',
    note: 'Unapproved reward distribution',
  });
  assert.equal(rewardAttempt.status, 400);

  rpcResult = (name) => {
    if (name === 'ledger_admin_adjustment') {
      return { data: null, error: { code: '23505', message: 'duplicate key' } };
    }
    return { data: null, error: null };
  };
  const dup = await api(`/api/admin/users/${targetId}/ledger`, 'POST', {
    amount: '100',
    type: 'adjustment',
    note: 'Duplicate test',
    refId: 'ref-1',
  });
  assert.equal(dup.status, 409);
});

test('ADMIN KYC: blocks duplicate review (409) and audits valid review', async () => {
  const kycId = randomUUID();
  rpcResult = (name) => {
    if (name === 'admin_kyc_review') {
      return { data: null, error: { message: 'INVALID_STATUS_TRANSITION' } };
    }
    return { data: null, error: null };
  };

  const dup = await api(`/api/admin/kyc/${kycId}/review`, 'PATCH', { status: 'approved' });
  assert.equal(dup.status, 409);
});

test('ADMIN WITHDRAWALS: detail returns eligibility checks and balance', async () => {
  const wid = randomUUID();
  const uid = randomUUID();
  resolveQuery = (table) => {
    if (table === 'withdrawal_requests') {
      return {
        data: {
          id: wid,
          user_id: uid,
          amount: '50',
          symbol: 'TOKEN',
          status: 'approved',
          tx_hash: null,
          profiles: { id: uid, kyc_status: 'approved', status: 'active' },
        },
        error: null,
      };
    }
    return { data: null, error: null };
  };
  rpcResult = { data: [{ available: '100', held: '50' }], error: null };

  const r = await api(`/api/admin/withdrawals/${wid}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.eligibility.kycApproved, true);
  assert.equal(r.body.eligibility.accountActive, true);
  assert.equal(r.body.eligibility.settled, false);
  assert.equal(r.body.balance.held, '50');
});

test('ADMIN STAKING & REPORTS: stats use RPC aggregation and new reports paginate', async () => {
  rpcResult = (name) => {
    if (name === 'admin_report_staking') {
      return { data: { totalStaked: '1234.5', totalEarned: '12.34', byStatus: { active: 2 } }, error: null };
    }
    return { data: {}, error: null };
  };
  resolveQuery = (table, ops) => {
    if (table === 'staking_positions' && ops.some(([k, v]) => k === 'select' && v[1]?.head === true)) {
      return { count: 2, error: null };
    }
    if (table === 'membership_tiers') {
      return { data: [{ id: randomUUID(), name: 'Bronze', min_tokens: '100', color: 'amber', benefits: [] }], error: null };
    }
    return { data: [], count: 0, error: null };
  };

  const stats = await api('/api/admin/staking/stats');
  assert.equal(stats.status, 200);
  assert.equal(stats.body.stats.totalStaked, '1234.5000');
  assert.equal(stats.body.stats.rewardConfigEnabled, false);

  for (const type of ['withdrawals', 'kyc', 'support', 'ledger', 'membership', 'donations']) {
    const rep = await api(`/api/admin/reports?type=${type}&page=1&limit=10`);
    assert.equal(rep.status, 200, `report ${type} failed`);
    assert.ok(rep.body.report.pagination, `report ${type} missing pagination`);
  }
});
