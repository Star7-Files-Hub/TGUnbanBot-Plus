// Owner notification profile display + false-positive undo actions regressions.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const source = fs.readFileSync(new URL('./_worker.js', import.meta.url), 'utf8');
const worker = await import('data:text/javascript;base64,' + Buffer.from(source + '\nexport { handleSpam, notifyAutoBan, notifySpamForApproval, setBotSetting, getBotSetting };').toString('base64'));

const OWNER = '999', DEPUTY = '998', ADMIN = '888', TARGET = '555', GROUP = '-1001', GROUP2 = '-1002';
const BIO = '长期收购实名号 加V详聊';
const USERNAME = 'ad_seller';

function harness() {
  worker.resetSchemaState();
  worker.invalidateOwners();
  worker.invalidateGroups();
  worker.invalidateUserWhitelist();
  worker.invalidateAdminCache();
  const sqlite = new DatabaseSync(':memory:');
  const calls = [];
  const db = {
    prepare(sql) {
      let args = [];
      return {
        bind(...p) { args = p; return this; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async run() { const r = sqlite.prepare(sql).run(...args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
      };
    },
    async batch(statements) { return Promise.all(statements.map(s => s.run())); },
  };
  const env = {
    OWNER_ID: OWNER, GROUP_ID: GROUP, DB: db,
    AI: { async run(model) { return String(model).includes('bge-m3') ? { data: [[1, 0, 0]] } : { response: 'ad' }; } },
    __aiJudgeMock: async () => ({ isAd: true }),
    __tgMock: Object.fromEntries(['sendMessage', 'editMessageText', 'answerCallbackQuery', 'banChatMember', 'unbanChatMember', 'restrictChatMember', 'deleteMessage', 'getChatMember'].map(method => [method, async body => {
      calls.push({ method, body });
      if (method === 'getChatMember') {
        if (String(body.user_id) === ADMIN) return { ok: true, result: { status: 'administrator', user: { id: Number(ADMIN), first_name: '管理员' } } };
        if (String(body.user_id) === TARGET) return { ok: true, result: { status: 'member', user: { id: Number(TARGET), first_name: '广告号', last_name: '', username: USERNAME, bio: BIO } } };
        return { ok: true, result: { status: 'member', user: { id: Number(body.user_id) } } };
      }
      return { ok: true, result: method === 'sendMessage' ? { message_id: 1 } : true };
    }])),
  };
  return { env, sqlite, calls };
}

const rows = (h, table) => h.sqlite.prepare(`SELECT * FROM ${table}`).all();
const ownerSends = (h) => h.calls.filter(c => c.method === 'sendMessage' && String(c.body.chat_id) === OWNER);

function adminSpamMsg() {
  return {
    message_id: 10, text: '/spam',
    chat: { id: Number(GROUP), type: 'supergroup', title: '测试群' },
    from: { id: Number(ADMIN), is_bot: false, first_name: '管理员' },
    reply_to_message: { message_id: 11, from: { id: Number(TARGET), first_name: '广告号', username: USERNAME }, text: '高价收购实名号四件套，长期招代理' },
  };
}

test('admin /spam report shows target username and bio and offers confirm + undo buttons', async () => {
  const h = harness();
  await worker.adDetectionReady(h.env);
  const config = { primaryOwner: OWNER, primaryGroup: GROUP, ownerIds: new Set([OWNER]), groupIds: new Set([GROUP]) };
  await worker.handleSpam(h.env, adminSpamMsg(), '', config, false, { waitUntil() {} });
  const dm = ownerSends(h)[0];
  assert.ok(dm, 'owner notified');
  assert.match(String(dm.body.text), new RegExp('@' + USERNAME));
  assert.match(String(dm.body.text), new RegExp(BIO));
  const kb = dm.body.reply_markup.inline_keyboard[0];
  assert.equal(kb[0].callback_data, 'c:spam:' + TARGET);
  assert.equal(kb[1].callback_data, `c:undo:${GROUP}:${TARGET}`);
  assert.match(kb[1].text, /误判解封/);
});

test('spam undo callback is primary-owner only and rolls back current-group ban, scope, report', async () => {
  const h = harness();
  await worker.adDetectionReady(h.env);
  await worker.handleCommand(h.env, { message_id: 1, text: '/add_owner ' + DEPUTY, chat: { id: Number(OWNER), type: 'private' }, from: { id: Number(OWNER), is_bot: false } });
  worker.invalidateOwners();
  const config = { primaryOwner: OWNER, primaryGroup: GROUP, ownerIds: new Set([OWNER, DEPUTY]), groupIds: new Set([GROUP]) };
  await worker.handleSpam(h.env, adminSpamMsg(), '', config, false, {});
  assert.equal(rows(h, 'ad_ban_scope').length, 1);
  h.calls.length = 0;

  await worker.handleCallback(h.env, {
    id: 'cb-dep', data: `c:undo:${GROUP}:${TARGET}`,
    from: { id: Number(DEPUTY), is_bot: false },
    message: { chat: { id: Number(OWNER), type: 'private' }, message_id: 50 },
  });
  assert.equal(h.calls.filter(c => c.method === 'unbanChatMember').length, 0);
  assert.ok(h.calls.some(c => c.method === 'answerCallbackQuery' && /仅第一主人/.test(String(c.body.text))));

  h.calls.length = 0;
  await worker.handleCallback(h.env, {
    id: 'cb-undo', data: `c:undo:${GROUP}:${TARGET}`,
    from: { id: Number(OWNER), is_bot: false },
    message: { chat: { id: Number(OWNER), type: 'private' }, message_id: 50 },
  });
  assert.ok(h.calls.some(c => c.method === 'unbanChatMember' && String(c.body.chat_id) === GROUP && String(c.body.user_id) === TARGET));
  // 封禁态只需解封，不必再单独恢复禁言权限。
  assert.equal(h.calls.filter(c => c.method === 'restrictChatMember' && c.body.permissions?.can_send_messages === true).length, 0);
  assert.equal(rows(h, 'ad_ban_scope').length, 0);
  assert.equal(rows(h, 'ad_spam_reports')[0].status, 'dismissed');
  assert.equal(rows(h, 'blacklist').length, 0);
  assert.ok(h.calls.some(c => c.method === 'editMessageText' && /已按误判解封/.test(String(c.body.text))));
});

test('/ad notification shows username and bio and offers both ban and false-positive buttons', async () => {
  const h = harness();
  await worker.adDetectionReady(h.env);
  await worker.handleCommand(h.env, {
    message_id: 20, text: '/ad',
    chat: { id: Number(GROUP), type: 'supergroup', title: '测试群' },
    from: { id: 777, is_bot: false, first_name: '路人' },
    reply_to_message: { message_id: 21, from: { id: Number(TARGET), first_name: '广告号', username: USERNAME }, text: '外围面交 日结' },
  });
  const dm = ownerSends(h)[0];
  assert.ok(dm);
  assert.match(String(dm.body.text), new RegExp('@' + USERNAME));
  assert.match(String(dm.body.text), new RegExp(BIO));
  const kb = dm.body.reply_markup.inline_keyboard[0];
  assert.equal(kb[0].callback_data, 'c:spam:' + TARGET);
  assert.equal(kb[1].callback_data, `c:undo:${GROUP}:${TARGET}:1`);
});

test('auto-action notification carries undo button and undo unmutes the target', async () => {
  const h = harness();
  await worker.adDetectionReady(h.env);
  const res = await worker.detectAdOnMessage(h.env, {
    message_id: 30,
    chat: { id: Number(GROUP), type: 'supergroup', title: '测试群' },
    from: { id: Number(TARGET), is_bot: false, first_name: '广告号', username: USERNAME },
    text: '点我领福利',
    reply_markup: { inline_keyboard: [[{ text: '点我', url: 'https://t.me/promo_group' }]] },
  });
  assert.equal(res.action, 'mute');
  const dm = ownerSends(h)[0];
  assert.ok(dm);
  assert.match(String(dm.body.text), new RegExp('@' + USERNAME));
  assert.match(String(dm.body.text), new RegExp(BIO));
  const kb = dm.body.reply_markup.inline_keyboard[0];
  assert.equal(kb[0].callback_data, 'c:spam:' + TARGET);
  assert.equal(kb[1].callback_data, `c:undo:${GROUP}:${TARGET}`);
  assert.equal(rows(h, 'ad_ban_scope').length, 0);

  h.calls.length = 0;
  await worker.handleCallback(h.env, {
    id: 'cb-auto-undo', data: `c:undo:${GROUP}:${TARGET}`,
    from: { id: Number(OWNER), is_bot: false },
    message: { chat: { id: Number(OWNER), type: 'private' }, message_id: 60 },
  });
  assert.ok(h.calls.some(c => c.method === 'restrictChatMember' && c.body.permissions?.can_send_messages === true));
  assert.ok(h.calls.some(c => c.method === 'editMessageText' && /已按误判解封/.test(String(c.body.text))));
});

test('auto-action ban mode undo unbans current group and clears ban scope', async () => {
  const h = harness();
  await worker.adDetectionReady(h.env);
  await worker.setBotSetting(h.env, 'auto_action_mode', 'ban');
  await worker.setBotSetting(h.env, 'auto_ban_notify', '1');
  const res = await worker.detectAdOnMessage(h.env, {
    message_id: 31,
    chat: { id: Number(GROUP), type: 'supergroup', title: '测试群' },
    from: { id: Number(TARGET), is_bot: false, first_name: '广告号', username: USERNAME },
    text: '点我领福利',
    reply_markup: { inline_keyboard: [[{ text: '点我', url: 'https://t.me/promo_group' }]] },
  });
  assert.equal(res.action, 'ban');
  assert.equal(res.banned, true);
  assert.equal(rows(h, 'ad_ban_scope').length, 1);
  const dm = ownerSends(h)[0];
  assert.ok(dm);
  assert.equal(dm.body.reply_markup.inline_keyboard[0][1].callback_data, `c:undo:${GROUP}:${TARGET}`);
  h.calls.length = 0;
  await worker.handleCallback(h.env, {
    id: 'cb-ban-undo', data: `c:undo:${GROUP}:${TARGET}`,
    from: { id: Number(OWNER), is_bot: false },
    message: { chat: { id: Number(OWNER), type: 'private' }, message_id: 61 },
  });
  assert.ok(h.calls.some(c => c.method === 'unbanChatMember' && String(c.body.chat_id) === GROUP && String(c.body.user_id) === TARGET));
  assert.equal(rows(h, 'ad_ban_scope').length, 0);
  assert.ok(h.calls.some(c => c.method === 'editMessageText' && /已按误判解封/.test(String(c.body.text))));
});

test('non-ad /ad verdict also gives owner an actionable false-positive ignore button', async () => {
  const h = harness();
  await worker.adDetectionReady(h.env);
  h.env.__aiJudgeMock = async () => ({ isAd: false });
  await worker.handleCommand(h.env, {
    message_id: 40, text: '/ad',
    chat: { id: Number(GROUP), type: 'supergroup', title: '测试群' },
    from: { id: 777, is_bot: false, first_name: '路人' },
    reply_to_message: { message_id: 41, from: { id: Number(TARGET), first_name: '正常人', username: 'normal_user' }, text: '你好啊' },
  });
  const dm = ownerSends(h)[0];
  const kb = dm.body.reply_markup.inline_keyboard[0];
  assert.equal(kb[1].callback_data, `c:undo:${GROUP}:${TARGET}:0`);
  h.calls.length = 0;
  await worker.handleCallback(h.env, {
    id: 'cb-ignore', data: `c:undo:${GROUP}:${TARGET}:0`,
    from: { id: Number(OWNER), is_bot: false },
    message: { chat: { id: Number(OWNER), type: 'private' }, message_id: 70 },
  });
  assert.equal(h.calls.filter(c => ['unbanChatMember', 'restrictChatMember'].includes(c.method)).length, 0);
  assert.ok(h.calls.some(c => c.method === 'editMessageText' && /已忽略本次非广告判定/.test(String(c.body.text))));
});

test('fingerprint pending alert shows profile and ignore unmutes the group recorded in the open hit', async () => {
  const h = harness();
  await worker.adDetectionReady(h.env);
  await h.sqlite.prepare("INSERT INTO ad_fingerprints (type, value, norm_value, status, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run('name', '专业收号', '专业收号', 'pending', 'auto', 1, 1);
  await worker.handleNewChatMembers(h.env, {
    chat: { id: Number(GROUP), type: 'supergroup', title: '测试群' },
    new_chat_members: [{ id: Number(TARGET), is_bot: false, first_name: '专业收号', username: USERNAME }],
  });
  const dm = ownerSends(h)[0];
  assert.ok(dm, 'owner notified');
  assert.match(String(dm.body.text), new RegExp('@' + USERNAME));
  assert.match(String(dm.body.text), new RegExp(BIO));
  const fp = h.sqlite.prepare('SELECT id FROM ad_fingerprints').get();
  h.calls.length = 0;
  await worker.handleCallback(h.env, {
    id: 'cb-fp-ignore', data: `c:fp:${fp.id}:ignore:${TARGET}`,
    from: { id: Number(OWNER), is_bot: false },
    message: { chat: { id: Number(OWNER), type: 'private' }, message_id: 80 },
  });
  assert.ok(h.calls.some(c => c.method === 'restrictChatMember' && String(c.body.chat_id) === GROUP && String(c.body.user_id) === TARGET && c.body.permissions?.can_send_messages === true));
  assert.equal(h.sqlite.prepare("SELECT status FROM ad_join_hits").get().status, 'dismissed');
  assert.ok(h.calls.some(c => c.method === 'editMessageText' && /已解除本群禁言/.test(String(c.body.text))));
});
