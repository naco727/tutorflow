import assert from 'node:assert/strict';
import {createHmac, generateKeyPairSync} from 'node:crypto';
import {test} from 'node:test';
import {Script} from 'node:vm';
import cloud from '../tutorflow-cloud.js';
import worker from '../worker/tutorflow-worker.mjs';

const origin = 'https://worker.example.invalid';
const tutorFlowOrigin = 'https://naco727.github.io';
const key = 'fixture-monthly-admin-key-only-for-test';
const teacher = 'teacher-primary';
const project = 'demo-tutorflow';
const headName = 'projects/' + project + '/databases/(default)/documents/teachers/' + teacher + '/workspace/head';
const indexName = id => 'projects/' + project + '/databases/(default)/documents/teachers/' + teacher + '/studentBindingIndex/' + id;
const env = {
  MONTHLY_ADMIN_KEY: key,
  TUTORFLOW_TEACHER_UID: teacher,
  FIREBASE_PROJECT_ID: project,
  FIREBASE_WEB_API_KEY: 'fixture-web-api-key'
};
const makeRequest = (path, options) => new Request(origin + path, options);

function makeKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    get: async (k, type) => {
      if (!store.has(k)) return null;
      const val = store.get(k);
      return type === 'json' ? JSON.parse(val) : val;
    },
    put: async (k, v) => { store.set(k, String(v)); },
    delete: async k => { store.delete(k); },
    list: async ({prefix = ''} = {}) => ({
      keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({name})),
      list_complete: true
    })
  };
}

test('monthly page is a private-data-free shell and requests require auth + valid origin', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('unauthorized requests cannot access Firebase'));
  const page = await worker.fetch(makeRequest('/admin/monthly'), env);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('Cache-Control'), 'no-store');
  const html = await page.text();
  assert.ok(!html.includes(key));
  const script = html.match(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/);
  assert.ok(script);
  assert.ok(page.headers.get('Content-Security-Policy').includes("'nonce-" + script[1] + "'"));
  assert.doesNotThrow(() => new Script(script[2]));
  assert.equal((await worker.fetch(makeRequest('/admin/monthly-students'), env)).status, 403);
  assert.equal((await worker.fetch(makeRequest('/admin/monthly-preview', {
    method: 'POST', headers: {Authorization: 'Bearer rich-menu-key'}
  }), {...env, RICHMENU_ADMIN_KEY: 'rich-menu-key'})).status, 403);
  assert.equal((await worker.fetch(makeRequest('/admin/monthly-students', {
    headers: {Authorization: 'Bearer ' + key}
  }), {...env, RICHMENU_ADMIN_KEY: key})).status, 503);
  assert.equal((await worker.fetch(makeRequest('/admin/monthly-students', {
    headers: {Authorization: 'Bearer ' + key, Origin: 'https://elsewhere.example.invalid'}
  }), env)).status, 403);
  // MONTHLY_ADMIN_KEY must never be accepted cross-origin even from TutorFlow origin.
  assert.equal((await worker.fetch(makeRequest('/admin/monthly-students', {
    headers: {Authorization: 'Bearer ' + key, Origin: tutorFlowOrigin}
  }), env)).status, 403);
  // Preflight OPTIONS for TutorFlow origin succeeds; unknown origin fails.
  const preflightOk = await worker.fetch(makeRequest('/admin/monthly-preview', {
    method: 'OPTIONS', headers: {Origin: tutorFlowOrigin}
  }), env);
  assert.equal(preflightOk.status, 204);
  assert.equal(preflightOk.headers.get('Access-Control-Allow-Origin'), tutorFlowOrigin);
  const preflightBad = await worker.fetch(makeRequest('/admin/monthly-preview', {
    method: 'OPTIONS', headers: {Origin: 'https://elsewhere.example.invalid'}
  }), env);
  assert.equal(preflightBad.status, 403);
});

test('monthly preview supports monthStart vs monthEnd and owner-only Firebase ID token from TutorFlow', async t => {
  const {privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
  const parentId = 'U0123456789abcdef0123456789abcdef';
  const binding = {
    teacherUid: teacher, studentId: 's2', lineUserId: parentId,
    status: 'active', boundAt: '2026-12-01T00:00:00.000Z', bindingId: 'b-1'
  };
  const kv = makeKv({
    ['monthly:student:' + teacher + ':s2']: JSON.stringify(binding),
    ['monthly:parent:' + teacher + ':' + parentId]: JSON.stringify({version: 2, bindings: [binding]})
  });
  const configured = {
    ...env,
    MONTHLY_BINDINGS: kv,
    LINE_CHANNEL_ACCESS_TOKEN: 'line-token',
    LINE_CHANNEL_SECRET: 'line-secret',
    MONTHLY_TRANSFER_INSTRUCTIONS: '銀行代碼 822 帳號 123456',
    FIREBASE_SERVICE_ACCOUNT: JSON.stringify({
      client_email: 'service@example.invalid', project_id: project, private_key: privateKey.export({format: 'pem', type: 'pkcs8'})
    })
  };
  const finished = {id: 'c1', studentId: 's1', date: '2026-12-04', start: '10:00', end: '11:30',
    rateSnapshot: 800, status: 'completed', paid: true, memo: 'excluded memo'};
  const scheduled = {...finished, id: 'c2', date: '2026-12-12', status: 'scheduled'};
  const monthEndDone = {id: 'c3', studentId: 's2', date: '2026-12-05', start: '18:00', end: '20:00',
    rateSnapshot: 650, status: 'completed', paid: false};
  const monthEndScheduled = {...monthEndDone, id: 'c4', date: '2026-12-19', status: 'scheduled'};
  const workspace = {
    students: [
      {id: 's1', name: '學生甲', phone: 'excluded phone', rate: 3400, settlementTiming: 'monthStart'},
      {id: 's2', name: '學生乙', rate: 650, settlementTiming: 'monthEnd'}
    ],
    courses: [finished, scheduled, {...finished, id: 'cancelled', status: 'cancelled'}, monthEndDone, monthEndScheduled],
    notes: [{note: 'excluded notes'}]
  };
  const chunks = cloud.encode(JSON.stringify(workspace));
  const pushedMessages = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'identitytoolkit.googleapis.com') {
      const {idToken} = JSON.parse(options.body);
      if (idToken === 'owner.jwt.token') {
        return Response.json({users: [{localId: teacher, emailVerified: true, disabled: false}]});
      }
      return Response.json({users: [{localId: 'other-teacher-uid', emailVerified: true, disabled: false}]});
    }
    if (url.hostname === 'oauth2.googleapis.com') {
      return Response.json({access_token: 'fixture-google-token', expires_in: 3600});
    }
    if (url.hostname === 'api.line.me') {
      if (url.pathname.startsWith('/v2/bot/profile/')) {
        return Response.json({userId: parentId, displayName: '乙家長'});
      }
      if (url.pathname === '/v2/bot/message/validate/push') {
        return new Response('{}', {status: 200});
      }
      if (url.pathname === '/v2/bot/message/push') {
        pushedMessages.push(JSON.parse(options.body));
        return new Response('{}', {status: 200});
      }
      if (url.pathname === '/v2/bot/message/reply') {
        return new Response('{}', {status: 200});
      }
    }
    assert.equal(url.hostname, 'firestore.googleapis.com');
    if (url.pathname.endsWith(':runQuery')) {
      return Response.json([
        {document: {name: indexName('s1'), fields: {name: {stringValue: '學生甲'}}}},
        {document: {name: indexName('s2'), fields: {name: {stringValue: '學生乙'}}}}
      ]);
    }
    const {documents} = JSON.parse(options.body);
    return Response.json(documents.map(name => {
      if (name === headName) return {found: {name, updateTime: '2026-12-01T00:00:00Z', fields: {
        version: {integerValue: '1'}, revision: {integerValue: '10'}, chunkCount: {integerValue: String(chunks.length)},
        mutationId: {stringValue: 'fixture'}
      }}};
      if (name === indexName('s1') || name === indexName('s2')) {
        return {found: {name, fields: {active: {booleanValue: true}}}};
      }
      return {found: {name, fields: {payload: {stringValue: chunks[Number(name.split('/').at(-1))]}}}};
    }));
  });

  // Another teacher on TutorFlow is rejected with 403.
  const otherRes = await worker.fetch(makeRequest('/admin/monthly-preview', {
    method: 'POST',
    headers: {Authorization: 'Bearer other.jwt.token', 'Content-Type': 'application/json', Origin: tutorFlowOrigin},
    body: JSON.stringify({studentId: 's2', month: '2026-12'})
  }), configured);
  assert.equal(otherRes.status, 403);
  assert.equal(otherRes.headers.get('Access-Control-Allow-Origin'), tutorFlowOrigin);

  // Owner on TutorFlow gets monthEnd preview with ONLY completed courses.
  const ownerHeaders = {Authorization: 'Bearer owner.jwt.token', 'Content-Type': 'application/json', Origin: tutorFlowOrigin};
  const previewEndRes = await worker.fetch(makeRequest('/admin/monthly-preview', {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({studentId: 's2', month: '2026-12'})
  }), configured);
  assert.equal(previewEndRes.status, 200);
  assert.equal(previewEndRes.headers.get('Access-Control-Allow-Origin'), tutorFlowOrigin);
  const previewEnd = await previewEndRes.json();
  assert.equal(previewEnd.settlementTiming, 'monthEnd');
  assert.deepEqual(previewEnd.rows.map(r => r.id), ['c3']);
  assert.deepEqual(previewEnd.totals, {hours: 2, amount: 1300});
  assert.equal(previewEnd.recipient.displayName, '乙家長');

  // MonthStart student still includes both completed and scheduled courses.
  const previewStartRes = await worker.fetch(makeRequest('/admin/monthly-preview', {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({studentId: 's1', month: '2026-12'})
  }), configured);
  const previewStart = await previewStartRes.json();
  assert.equal(previewStart.settlementTiming, 'monthStart');
  assert.deepEqual(previewStart.rows.map(r => r.id), ['c1', 'c2']);

  // Sending monthEnd directly pushes fee card with next-month 5th due date.
  const sendRes = await worker.fetch(makeRequest('/admin/monthly-send', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({studentId: 's2', month: '2026-12', ticket: previewEnd.recipient.ticket, note: '', confirmed: true})
  }), configured);
  assert.equal(sendRes.status, 200);
  assert.equal(sendRes.headers.get('Access-Control-Allow-Origin'), tutorFlowOrigin);
  const sent = await sendRes.json();
  assert.equal(sent.accepted, true);
  assert.equal(pushedMessages.length, 1);
  const flexJson = JSON.stringify(pushedMessages[0]);
  assert.match(flexJson, /月末課程與費用確認/);
  assert.match(flexJson, /NT\$1,300/);
  assert.match(flexJson, /2027 年 1 月 5 日/);
  assert.match(flexJson, /"label":"確認"/);
  assert.match(flexJson, /"type":"message"/);
  assert.match(flexJson, /"text":"已確認金額"/);
  assert.doesNotMatch(flexJson, /"label":"確認課程與費用"/);
  assert.doesNotMatch(flexJson, /有異動/);

  // Parent confirms via visible message button ("已確認金額") and receives transfer instructions.
  const pending = [];
  const webhookBody = JSON.stringify({events: [{
    type: 'message',
    source: {type: 'user', userId: parentId},
    replyToken: 'reply-token-1',
    message: {type: 'text', text: '已確認金額'}
  }]});
  const webhookRes = await worker.fetch(makeRequest('/', {
    method: 'POST',
    body: webhookBody,
    headers: {'x-line-signature': createHmac('sha256', 'line-secret').update(webhookBody).digest('base64')}
  }), configured, {waitUntil: job => pending.push(job)});
  assert.equal(webhookRes.status, 200);
  await Promise.all(pending);
  assert.equal(pushedMessages.length, 2);
  const transferText = pushedMessages[1].messages[0].text;
  assert.match(transferText, /NT\$1,300/);
  assert.match(transferText, /2027 年 1 月 5 日 前完成繳費/);
  assert.match(transferText, /銀行代碼 822 帳號 123456/);

  // Clicking confirm again after completion is silently ignored (no extra push/reply).
  const pending2 = [];
  const webhookRes2 = await worker.fetch(makeRequest('/', {
    method: 'POST',
    body: webhookBody,
    headers: {'x-line-signature': createHmac('sha256', 'line-secret').update(webhookBody).digest('base64')}
  }), configured, {waitUntil: job => pending2.push(job)});
  assert.equal(webhookRes2.status, 200);
  await Promise.all(pending2);
  assert.equal(pushedMessages.length, 2);

  // Also test full monthStart 2-stage flow from TutorFlow web:
  // Stage 1 (times card) -> parent sends "已確認課表" -> Stage 2 (fees card) -> parent sends "已確認金額" -> transfer instructions.
  const kvStart = makeKv({
    ['monthly:student:' + teacher + ':s1']: JSON.stringify({...binding, studentId: 's1', bindingId: 'b-start'}),
    ['monthly:parent:' + teacher + ':' + parentId]: JSON.stringify({version: 2, bindings: [{...binding, studentId: 's1', bindingId: 'b-start'}]})
  });
  const configuredStart = {...configured, MONTHLY_BINDINGS: kvStart};
  const previewStart2Res = await worker.fetch(makeRequest('/admin/monthly-preview', {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({studentId: 's1', month: '2026-12'})
  }), configuredStart);
  const previewStart2 = await previewStart2Res.json();
  const sendStartRes = await worker.fetch(makeRequest('/admin/monthly-send', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({studentId: 's1', month: '2026-12', ticket: previewStart2.recipient.ticket, note: '', confirmed: true})
  }), configuredStart);
  assert.equal(sendStartRes.status, 200);
  assert.equal(pushedMessages.length, 3);
  assert.match(JSON.stringify(pushedMessages[2]), /家教上課時間確認/);
  assert.match(JSON.stringify(pushedMessages[2]), /"label":"時間正確"/);

  // Parent confirms times -> receives Stage 2 fee card.
  const pStart1 = [];
  const wbStart1 = JSON.stringify({events: [{
    type: 'message', source: {type: 'user', userId: parentId}, replyToken: 'rt-s1',
    message: {type: 'text', text: '已確認課表'}
  }]});
  await worker.fetch(makeRequest('/', {
    method: 'POST', body: wbStart1,
    headers: {'x-line-signature': createHmac('sha256', 'line-secret').update(wbStart1).digest('base64')}
  }), configuredStart, {waitUntil: job => pStart1.push(job)});
  await Promise.all(pStart1);
  assert.equal(pushedMessages.length, 4);
  assert.match(JSON.stringify(pushedMessages[3]), /家教課程與費用確認/);
  assert.match(JSON.stringify(pushedMessages[3]), /"label":"確認課程與費用"/);

  // Parent confirms fees -> receives transfer instructions.
  const pStart2 = [];
  const wbStart2 = JSON.stringify({events: [{
    type: 'message', source: {type: 'user', userId: parentId}, replyToken: 'rt-s2',
    message: {type: 'text', text: '已確認金額'}
  }]});
  await worker.fetch(makeRequest('/', {
    method: 'POST', body: wbStart2,
    headers: {'x-line-signature': createHmac('sha256', 'line-secret').update(wbStart2).digest('base64')}
  }), configuredStart, {waitUntil: job => pStart2.push(job)});
  await Promise.all(pStart2);
  assert.equal(pushedMessages.length, 5);
  assert.match(pushedMessages[4].messages[0].text, /NT\$2,400/);
});

test('signed LINE binding postback still opens the existing KV name flow', async t => {
  const pending = [];
  const kv = makeKv();
  const lineSecret = 'line-test-secret';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.line.me/v2/bot/message/reply');
    const {messages, replyToken} = JSON.parse(options.body);
    assert.equal(replyToken, 'fixture-reply');
    assert.match(messages[0].text, /家長綁定/);
    return new Response(null, {status: 200});
  });
  const body = JSON.stringify({events: [{type: 'postback', source: {type: 'user', userId: 'user-test'},
    replyToken: 'fixture-reply', postback: {data: 'bind_monthly_student'}}]});
  const response = await worker.fetch(makeRequest('/', {
    method: 'POST', body, headers: {'x-line-signature': createHmac('sha256', lineSecret).update(body).digest('base64')}
  }), {
    ...env, LINE_CHANNEL_SECRET: lineSecret, LINE_CHANNEL_ACCESS_TOKEN: 'line-test-token',
    FIREBASE_SERVICE_ACCOUNT: 'valid-presence-for-this-route', MONTHLY_BINDINGS: kv
  }, {waitUntil: job => pending.push(job)});
  assert.equal(response.status, 200);
  await Promise.all(pending);
  assert.equal(JSON.parse(kv.store.get('monthly:state:' + teacher + ':user-test')).action, 'awaiting_student_name');
});

test('owner can preview and send lesson notes from TutorFlow web while other teachers are rejected', async t => {
  const {privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
  const parentId = 'U0123456789abcdef0123456789abcdef';
  const binding = {
    teacherUid: teacher, studentId: 's2', lineUserId: parentId,
    status: 'active', boundAt: '2026-12-01T00:00:00.000Z', bindingId: 'b-1'
  };
  const kv = makeKv({
    ['monthly:student:' + teacher + ':s2']: JSON.stringify(binding),
    ['monthly:parent:' + teacher + ':' + parentId]: JSON.stringify({version: 2, bindings: [binding]})
  });
  const configured = {
    ...env,
    MONTHLY_BINDINGS: kv,
    LINE_CHANNEL_ACCESS_TOKEN: 'line-token',
    FIREBASE_SERVICE_ACCOUNT: JSON.stringify({
      client_email: 'service@example.invalid', project_id: project, private_key: privateKey.export({format: 'pem', type: 'pkcs8'})
    })
  };
  const workspace = {
    students: [{id: 's2', name: '學生乙', rate: 650, settlementTiming: 'monthEnd'}],
    courses: [{id: 'c3', studentId: 's2', date: '2026-12-05', start: '18:00', end: '20:00', rateSnapshot: 650, status: 'completed'}],
    notes: [{id: 'n1', courseId: 'c3', studentId: 's2', date: '2026-12-05', content: '講解二次函數', homework: '習作 P.12'}]
  };
  const chunks = cloud.encode(JSON.stringify(workspace));
  const pushed = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'identitytoolkit.googleapis.com') {
      const {idToken} = JSON.parse(options.body);
      if (idToken === 'owner.jwt.token') {
        return Response.json({users: [{localId: teacher, emailVerified: true, disabled: false}]});
      }
      return Response.json({users: [{localId: 'other-teacher-uid', emailVerified: true, disabled: false}]});
    }
    if (url.hostname === 'oauth2.googleapis.com') {
      return Response.json({access_token: 'fixture-google-token', expires_in: 3600});
    }
    if (url.hostname === 'api.line.me') {
      if (url.pathname.startsWith('/v2/bot/profile/')) {
        return Response.json({userId: parentId, displayName: '乙家長'});
      }
      if (url.pathname === '/v2/bot/message/push') {
        pushed.push(JSON.parse(options.body));
        return new Response('{}', {status: 200});
      }
    }
    const {documents} = JSON.parse(options.body);
    return Response.json(documents.map(name => {
      if (name === headName) return {found: {name, updateTime: '2026-12-01T00:00:00Z', fields: {
        version: {integerValue: '1'}, revision: {integerValue: '10'}, chunkCount: {integerValue: String(chunks.length)},
        mutationId: {stringValue: 'fixture'}
      }}};
      if (name === indexName('s2')) return {found: {name, fields: {active: {booleanValue: true}}}};
      return {found: {name, fields: {payload: {stringValue: chunks[Number(name.split('/').at(-1))]}}}};
    }));
  });

  // Other teacher is rejected.
  const denied = await worker.fetch(makeRequest('/admin/lesson-preview', {
    method: 'POST',
    headers: {Authorization: 'Bearer other.jwt.token', 'Content-Type': 'application/json', Origin: tutorFlowOrigin},
    body: JSON.stringify({noteId: 'n1', courseId: 'c3'})
  }), configured);
  assert.equal(denied.status, 403);

  // Owner previews and sends lesson Flex card.
  const ownerHeaders = {Authorization: 'Bearer owner.jwt.token', 'Content-Type': 'application/json', Origin: tutorFlowOrigin};
  const previewRes = await worker.fetch(makeRequest('/admin/lesson-preview', {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({noteId: 'n1', courseId: 'c3'})
  }), configured);
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json();
  assert.equal(preview.studentName, '學生乙');
  assert.equal(preview.recipient.displayName, '乙家長');
  assert.ok(preview.recipient.ticket);

  const sendRes = await worker.fetch(makeRequest('/admin/lesson-send', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({noteId: 'n1', courseId: 'c3', ticket: preview.recipient.ticket, confirmed: true})
  }), configured);
  assert.equal(sendRes.status, 200);
  assert.equal((await sendRes.json()).accepted, true);
  assert.equal(pushed.length, 1);
  assert.match(JSON.stringify(pushed[0]), /講解二次函數/);
  assert.match(JSON.stringify(pushed[0]), /習作 P\.12/);

  // Re-previewing the same unchanged note reports alreadySent without issuing a send ticket.
  const secondPreview = await (await worker.fetch(makeRequest('/admin/lesson-preview', {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({noteId: 'n1', courseId: 'c3'})
  }), configured)).json();
  assert.equal(secondPreview.alreadySent, true);
  assert.equal(secondPreview.recipient.ticket, undefined);
});

test('scheduled cron sends 24h-ahead reminders only to bound parents and deduplicates repeats', async t => {
  const {privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
  const parentId = 'U0123456789abcdef0123456789abcdef';
  const binding = {
    teacherUid: teacher, studentId: 's1', lineUserId: parentId,
    status: 'active', boundAt: '2026-12-01T00:00:00.000Z', bindingId: 'b-1'
  };
  const kv = makeKv({
    ['monthly:student:' + teacher + ':s1']: JSON.stringify(binding),
    ['monthly:parent:' + teacher + ':' + parentId]: JSON.stringify({version: 2, bindings: [binding]})
  });
  const configured = {
    ...env,
    MONTHLY_BINDINGS: kv,
    LINE_CHANNEL_ACCESS_TOKEN: 'line-token',
    FIREBASE_SERVICE_ACCOUNT: JSON.stringify({
      client_email: 'service@example.invalid', project_id: project, private_key: privateKey.export({format: 'pem', type: 'pkcs8'})
    })
  };
  // Build a course starting ~23h50m from now in Asia/Taipei so it falls inside [23h30m, 24h02m].
  const targetMs = Date.now() + (23 * 60 + 50) * 60 * 1000;
  const targetParts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date(targetMs)).map(p => [p.type, p.value])
  );
  const targetDate = `${targetParts.year}-${targetParts.month}-${targetParts.day}`;
  const targetStart = `${targetParts.hour}:${targetParts.minute}`;
  const targetEndMs = targetMs + 90 * 60 * 1000;
  const endParts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date(targetEndMs)).map(p => [p.type, p.value])
  );
  const targetEnd = `${endParts.hour}:${endParts.minute}`;

  // Another course 28h from now should NOT trigger yet.
  const laterMs = Date.now() + 28 * 60 * 60 * 1000;
  const laterParts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date(laterMs)).map(p => [p.type, p.value])
  );
  const laterDate = `${laterParts.year}-${laterParts.month}-${laterParts.day}`;
  const laterStart = `${laterParts.hour}:${laterParts.minute}`;

  const workspace = {
    students: [
      {id: 's1', name: '已綁定學生', rate: 600},
      {id: 's2', name: '未綁定學生', rate: 600}
    ],
    courses: [
      {id: 'c1', studentId: 's1', date: targetDate, start: targetStart, end: targetEnd, title: '國中數學', location: '線上', status: 'scheduled'},
      {id: 'c2', studentId: 's1', date: targetDate, start: targetStart, end: targetEnd, title: '取消課程', status: 'cancelled'},
      {id: 'c3', studentId: 's2', date: targetDate, start: targetStart, end: targetEnd, title: '未綁定課程', status: 'scheduled'},
      {id: 'c4', studentId: 's1', date: laterDate, start: laterStart, end: laterStart, title: '尚未到24h課程', status: 'scheduled'}
    ],
    notes: []
  };
  const chunks = cloud.encode(JSON.stringify(workspace));
  const pushed = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'oauth2.googleapis.com') {
      return Response.json({access_token: 'fixture-google-token', expires_in: 3600});
    }
    if (url.hostname === 'api.line.me' && url.pathname === '/v2/bot/message/push') {
      pushed.push(JSON.parse(options.body));
      return new Response('{}', {status: 200});
    }
    if (url.pathname.endsWith(':runQuery')) {
      return Response.json([
        {document: {name: indexName('s1'), fields: {name: {stringValue: '已綁定學生'}}}},
        {document: {name: indexName('s2'), fields: {name: {stringValue: '未綁定學生'}}}}
      ]);
    }
    const {documents} = JSON.parse(options.body);
    return Response.json(documents.map(name => {
      if (name === headName) return {found: {name, updateTime: '2026-12-01T00:00:00Z', fields: {
        version: {integerValue: '1'}, revision: {integerValue: '10'}, chunkCount: {integerValue: String(chunks.length)},
        mutationId: {stringValue: 'fixture'}
      }}};
      return {found: {name, fields: {payload: {stringValue: chunks[Number(name.split('/').at(-1))]}}}};
    }));
  });

  const jobs = [];
  await worker.scheduled({}, configured, {waitUntil: job => jobs.push(job)});
  await Promise.all(jobs);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].to, parentId);
  const text = JSON.stringify(pushed[0]);
  assert.match(text, /明日上課提醒/);
  assert.match(text, /已綁定學生/);
  assert.match(text, new RegExp(targetStart));
  assert.doesNotMatch(text, /國中數學/);
  assert.doesNotMatch(text, /線上/);
  assert.doesNotMatch(text, /取消課程/);
  assert.doesNotMatch(text, /未綁定學生/);
  assert.doesNotMatch(text, /尚未到24h課程/);

  // Running scheduled again in the same 24h window does not push a duplicate.
  const jobs2 = [];
  await worker.scheduled({}, configured, {waitUntil: job => jobs2.push(job)});
  await Promise.all(jobs2);
  assert.equal(pushed.length, 1);
});
