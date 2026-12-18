import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
	handleCommand,
	handleCallback,
	detectAdOnMessage,
	addAdSample,
	adDetectionReady,
	resetSchemaState,
	judgeAdWithAI
} from './_worker.js';

function createD1() {
	const db = new DatabaseSync(':memory:');
	const wrap = (sql, params = []) => ({
		bind(...args) { return wrap(sql, args); },
		async run() {
			const res = db.prepare(sql).run(...params);
			return { success: true, meta: { changes: res.changes, last_row_id: Number(res.lastInsertRowid || 0) } };
		},
		async first() {
			const row = db.prepare(sql).get(...params);
			return row === undefined ? null : row;
		},
		async all() {
			return { results: db.prepare(sql).all(...params) };
		}
	});
	return {
		raw: db,
		prepare(sql) { return wrap(sql); },
		async batch(stmts) {
			const out = [];
			for (const s of stmts) out.push(await s.run());
			return out;
		}
	};
}

function createHarness({ restrictOk = true, banOk = true } = {}) {
	resetSchemaState();
	const DB = createD1();
	const calls = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = async (url, opts = {}) => {
		const u = String(url);
		const method = u.split('/').pop();
		const body = opts.body ? JSON.parse(opts.body) : {};
		calls.push({ method, body });
		if (method === 'getChatMember') {
			return new Response(JSON.stringify({ ok: true, result: { status: 'member' } }));
		}
		if (method === 'restrictChatMember') {
			return new Response(JSON.stringify(restrictOk ? { ok: true, result: true } : { ok: false, description: 'not enough rights' }));
		}
		if (method === 'banChatMember') {
			return new Response(JSON.stringify(banOk ? { ok: true, result: true } : { ok: false, description: 'can_restrict_members missing' }));
		}
		if (method === 'deleteMessage') {
			return new Response(JSON.stringify({ ok: true, result: true }));
		}
		return new Response(JSON.stringify({ ok: true, result: { message_id: 999 } }));
	};

	const env = {
		DB,
		TELEGRAM_BOT_TOKEN: 'TEST_TOKEN',
		OWNER_ID: '10001',
		GROUP_ID: '-100111',
		BOT_ID: '77777',
		AI_ENABLED: '1',
		AI: {
			async run(_model, input) {
				const text = Array.isArray(input?.text) ? input.text[0] : String(input?.text || '');
				// Deterministic embedding: ads map near [1, 0, 0], normal text near [0, 1, 0]
				const isAd = text.includes('高薪兼职') || text.includes('日结私聊');
				return { data: [isAd ? [0.99, 0.05, 0] : [0, 0.99, 0.05]] };
			}
		}
	};

	return {
		env,
		calls,
		restore() { globalThis.fetch = origFetch; }
	};
}

async function seedSemanticSample(env) {
	await adDetectionReady(env);
	await env.DB.prepare('INSERT INTO ad_groups (chat_id, title, added_by, created_at) VALUES (?, ?, ?, ?)').bind('-100222', 'Group 2', '10001', 1).run();
	await env.DB.prepare('INSERT INTO ad_owners (user_id, added_by, created_at) VALUES (?, ?, ?)').bind('10002', '10001', 1).run();
	await addAdSample(env, '高薪兼职，日结私聊联系', '10001', 'seed');
}

// 1. Default mode is test: delete message + mute current group + always notify owner (even when auto_ban_notify=0)
{
	const h = createHarness();
	try {
		await seedSemanticSample(h.env);
		const msg = {
			message_id: 501,
			chat: { id: -100111, type: 'supergroup', title: 'Test Group' },
			from: { id: 20001, is_bot: false, first_name: 'Spammer' },
			text: '高薪兼职，日结私聊我'
		};
		const res = await detectAdOnMessage(h.env, msg);
		assert.equal(res.action, 'mute');
		assert.equal(res.mode, 'test');
		assert.equal(res.muted, true);
		assert.equal(res.deleted, 1);

		const methods = h.calls.map((c) => c.method);
		assert.ok(methods.includes('deleteMessage'), 'test mode must delete message');
		assert.ok(methods.includes('restrictChatMember'), 'test mode must mute in current group');
		assert.ok(!methods.includes('banChatMember'), 'test mode must NOT ban');

		const notify = h.calls.find((c) => c.method === 'sendMessage' && String(c.body.chat_id) === '10001');
		assert.ok(notify, 'test mode must always notify owner');
		assert.match(notify.body.text, /测试模式/);
		assert.match(notify.body.text, /已禁言当前群/);
		assert.match(notify.body.text, /已删消息 1 条/);
		assert.equal(notify.body.reply_markup.inline_keyboard[0][0].callback_data, 'c:spam:20001');
	} finally {
		h.restore();
	}
}

// 2. /manager panel shows both toggles; only primary owner can toggle mode; toggles test <-> ban
{
	const h = createHarness();
	try {
		await seedSemanticSample(h.env);
		await handleCommand(h.env, {
			message_id: 1,
			chat: { id: 10001, type: 'private' },
			from: { id: 10001 },
			text: '/manager'
		});
		const panelMsg = h.calls.find((c) => c.method === 'sendMessage');
		assert.match(panelMsg.body.text, /测试模式/);
		assert.equal(panelMsg.body.reply_markup.inline_keyboard[1][0].callback_data, 'mgr:auto_action_mode:toggle');

		// Deputy owner cannot toggle
		h.calls.length = 0;
		await handleCallback(h.env, {
			id: 'cb-deputy',
			data: 'mgr:auto_action_mode:toggle',
			from: { id: 10002 },
			message: { chat: { id: 10002 }, message_id: 10 }
		});
		const ansDeputy = h.calls.find((c) => c.method === 'answerCallbackQuery');
		assert.match(ansDeputy.body.text, /仅第一主人可操作/);
		const rowAfterDeputy = await h.env.DB.prepare("SELECT value FROM bot_settings WHERE key = 'auto_action_mode'").first();
		assert.equal(rowAfterDeputy, null);

		// Primary owner switches to ban mode
		h.calls.length = 0;
		await handleCallback(h.env, {
			id: 'cb-owner-1',
			data: 'mgr:auto_action_mode:toggle',
			from: { id: 10001 },
			message: { chat: { id: 10001 }, message_id: 10 }
		});
		const rowBan = await h.env.DB.prepare("SELECT value FROM bot_settings WHERE key = 'auto_action_mode'").first();
		assert.equal(rowBan?.value, 'ban');
		const editBan = h.calls.find((c) => c.method === 'editMessageText');
		assert.match(editBan.body.text, /封禁模式/);
		assert.match(editBan.body.reply_markup.inline_keyboard[1][0].text, /切换为测试模式/);

		// Primary owner switches back to test mode
		h.calls.length = 0;
		await handleCallback(h.env, {
			id: 'cb-owner-2',
			data: 'mgr:auto_action_mode:toggle',
			from: { id: 10001 },
			message: { chat: { id: 10001 }, message_id: 10 }
		});
		const rowTest = await h.env.DB.prepare("SELECT value FROM bot_settings WHERE key = 'auto_action_mode'").first();
		assert.equal(rowTest?.value, 'test');
	} finally {
		h.restore();
	}
}

// 3. Ban mode: delete message + ban current group + record ban_scopes; notifies only when auto_ban_notify=1
{
	const h = createHarness();
	try {
		await seedSemanticSample(h.env);
		await h.env.DB.prepare("INSERT INTO bot_settings (key, value, updated_at) VALUES ('auto_action_mode', 'ban', 1)").run();

		// With auto_ban_notify=0 (default): no owner notification
		const res1 = await detectAdOnMessage(h.env, {
			message_id: 601,
			chat: { id: -100111, type: 'supergroup', title: 'Test Group' },
			from: { id: 20002, is_bot: false, first_name: 'Spammer2' },
			text: '高薪兼职，日结私聊联系'
		});
		assert.equal(res1.action, 'ban');
		assert.equal(res1.mode, 'ban');
		assert.equal(res1.banned, true);
		assert.equal(res1.deleted, 1);
		assert.ok(h.calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === 601));
		assert.ok(h.calls.some((c) => c.method === 'banChatMember' && String(c.body.user_id) === '20002' && String(c.body.chat_id) === '-100111'));
		assert.ok(!h.calls.some((c) => c.method === 'banChatMember' && String(c.body.chat_id) === '-100222'), 'ban mode must only ban current group');
		assert.ok(!h.calls.some((c) => c.method === 'restrictChatMember'));
		assert.ok(!h.calls.some((c) => c.method === 'sendMessage'));
		const scopeRow = await h.env.DB.prepare("SELECT * FROM ad_ban_scope WHERE user_id = '20002' AND chat_id = '-100111'").first();
		assert.ok(scopeRow, 'ad_ban_scope should be recorded');

		// With auto_ban_notify=1: owner notified with accurate ban outcome
		h.calls.length = 0;
		await h.env.DB.prepare("INSERT INTO bot_settings (key, value, updated_at) VALUES ('auto_ban_notify', '1', 1)").run();
		await detectAdOnMessage(h.env, {
			message_id: 602,
			chat: { id: -100111, type: 'supergroup', title: 'Test Group' },
			from: { id: 20003, is_bot: false, first_name: 'Spammer3' },
			text: '高薪兼职，日结私聊联系'
		});
		const notify = h.calls.find((c) => c.method === 'sendMessage' && String(c.body.chat_id) === '10001');
		assert.ok(notify);
		assert.match(notify.body.text, /封禁模式/);
		assert.match(notify.body.text, /已封禁当前群/);
		assert.match(notify.body.text, /已删消息 1 条/);
	} finally {
		h.restore();
	}
}

// 4. Failure honesty: when restrict fails in test mode, notification says 当前群禁言失败
{
	const h = createHarness({ restrictOk: false });
	try {
		await seedSemanticSample(h.env);
		const res = await detectAdOnMessage(h.env, {
			message_id: 701,
			chat: { id: -100111, type: 'supergroup', title: 'Test Group' },
			from: { id: 20004, is_bot: false, first_name: 'Spammer4' },
			text: '高薪兼职，日结私聊联系'
		});
		assert.equal(res.muted, false);
		const notify = h.calls.find((c) => c.method === 'sendMessage' && String(c.body.chat_id) === '10001');
		assert.match(notify.body.text, /当前群禁言失败/);
	} finally {
		h.restore();
	}
}

// 5. Confirm button c:spam:<userId> escalates to all-group ban + blacklist
{
	const h = createHarness();
	try {
		await seedSemanticSample(h.env);
		await handleCallback(h.env, {
			id: 'cb-confirm-spam',
			data: 'c:spam:20001',
			from: { id: 10001 },
			message: { chat: { id: 10001 }, message_id: 99 }
		});
		const bl = await h.env.DB.prepare("SELECT * FROM blacklist WHERE user_id = '20001'").first();
		assert.ok(bl, 'user added to blacklist');
		const bannedChats = h.calls.filter((c) => c.method === 'banChatMember').map((c) => String(c.body.chat_id)).sort();
		assert.deepEqual(bannedChats, ['-100111', '-100222']);
	} finally {
		h.restore();
	}
}

// 6. Cloudflare free-tier judge model (@cf/meta/llama-3.1-8b-instruct-fp8-fast), OpenAI choices shape, and backup disabled when CF_AI_MONITOR_ENABLED=0
{
	const h = createHarness();
	try {
		const seenModels = [];
		let backupCalled = false;
		const prevFetch = globalThis.fetch;
		globalThis.fetch = async (url, opts) => {
			if (String(url).includes('backup.example.com')) backupCalled = true;
			return prevFetch(url, opts);
		};
		h.env.CF_AI_MONITOR_ENABLED = '0';
		h.env.AI_API_BASE_URL = 'https://backup.example.com/v1';
		h.env.AI_API_TOKEN = 'dummy';
		h.env.AI = {
			async run(model, input) {
				seenModels.push(model);
				const prompt = JSON.stringify(input?.messages || []);
				if (prompt.includes('own_text')) {
					return { choices: [{ finish_reason: 'stop', message: { content: { is_ad: true, candidates: ['高薪兼职日结500'] } } }] };
				}
				return { choices: [{ finish_reason: 'stop', message: { content: 'ad' } }] };
			}
		};

		const verdict = await judgeAdWithAI(h.env, '高薪兼职日结500，私聊领取任务', 'message');
		assert.equal(verdict.isAd, true);
		assert.equal(verdict.error, undefined);

		const prec = await judgeAdWithAI(h.env, '高薪兼职日结500，私聊领取任务', 'precision_learn');
		assert.equal(prec.is_ad, true);
		assert.deepEqual(prec.candidates, ['高薪兼职日结500']);

		assert.deepEqual(seenModels, [
			'@cf/meta/llama-3.1-8b-instruct-fp8-fast',
			'@cf/meta/llama-3.1-8b-instruct-fp8-fast'
		]);
		assert.equal(backupCalled, false, 'external backup API must not be called when CF_AI_MONITOR_ENABLED=0');
	} finally {
		h.restore();
	}
}

// 7. Inline URL button promo (exact t.me/gfagsaa/19 pattern) is caught immediately by buttonPromoKill
{
	const h = createHarness();
	try {
		await seedSemanticSample(h.env);
		const res = await detectAdOnMessage(h.env, {
			message_id: 801,
			chat: { id: -100111, type: 'supergroup', title: 'Test Group' },
			from: { id: 20010, is_bot: false, first_name: '65804' },
			forward_origin: { type: 'user', date: 1797496850 },
			text: '🔥原神破解一击杀市面双内\n99月卡双内一卡通，已同步更新meya fox pro任意畅玩\n已完美破解meya fox pro，仅需99即可畅玩一月\n用户交流：https://t.me/yuanshen211',
			reply_markup: {
				inline_keyboard: [[{ text: '原神破解交流群点我', url: 'https://t.me/yuanshen211' }]]
			}
		});
		assert.equal(res.action, 'mute');
		assert.equal(res.mode, 'test');
		assert.equal(res.reason, 'structure');
		assert.equal(res.deleted, 1);
		const notify = h.calls.find((c) => c.method === 'sendMessage' && String(c.body.chat_id) === '10001');
		assert.match(notify.body.text, /按钮外链推广命中/);
	} finally {
		h.restore();
	}
}

// 8. Crack/cheat monthly card promo WITHOUT inline button is caught by updated structure rules
{
	const h = createHarness();
	try {
		await seedSemanticSample(h.env);
		const res = await detectAdOnMessage(h.env, {
			message_id: 802,
			chat: { id: -100111, type: 'supergroup', title: 'Test Group' },
			from: { id: 20011, is_bot: false, first_name: 'Seller' },
			text: '已完美破解 meya fox pro，仅需99月卡即可畅玩一月，用户交流：https://t.me/yuanshen211'
		});
		assert.equal(res.action, 'mute');
		assert.equal(res.reason, 'structure');
		assert.equal(res.deleted, 1);
	} finally {
		h.restore();
	}
}

// 9. Suspicious forwarded t.me promo that misses structure & semantic triggers free LLM secondary review
{
	const h = createHarness();
	try {
		await seedSemanticSample(h.env);
		const llmCalls = [];
		h.env.CF_AI_MONITOR_ENABLED = '0';
		h.env.AI = {
			async run(model, input) {
				if (model.includes('bge')) return { data: [[0, 0.99, 0.05]] };
				llmCalls.push({ model, input });
				return { choices: [{ finish_reason: 'stop', message: { content: 'ad' } }] };
			}
		};
		const res = await detectAdOnMessage(h.env, {
			message_id: 803,
			chat: { id: -100111, type: 'supergroup', title: 'Test Group' },
			from: { id: 20012, is_bot: false, first_name: 'Forwarder' },
			forward_origin: { type: 'channel', date: 1797496850 },
			text: '独家内部渠道福利上线，名额有限速来 https://t.me/some_promo_group'
		});
		assert.equal(llmCalls.length, 1);
		assert.equal(llmCalls[0].model, '@cf/meta/llama-3.1-8b-instruct-fp8-fast');
		assert.equal(res.action, 'mute');
		assert.equal(res.reason, 'ai_llm');
		assert.equal(res.deleted, 1);
		const notify = h.calls.find((c) => c.method === 'sendMessage' && String(c.body.chat_id) === '10001');
		assert.match(notify.body.text, /AI 二次判定命中/);
	} finally {
		h.restore();
	}
}

// 10. Normal chat & quoting an ad to report it do NOT trigger structureKill or unnecessary LLM calls
{
	const h = createHarness();
	try {
		await seedSemanticSample(h.env);
		let llmCalled = false;
		h.env.CF_AI_MONITOR_ENABLED = '0';
		h.env.AI = {
			async run(model) {
				if (model.includes('bge')) return { data: [[0, 0.99, 0.05]] };
				llmCalled = true;
				return { choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] };
			}
		};
		// Normal tech discussion
		const r1 = await detectAdOnMessage(h.env, {
			message_id: 804,
			chat: { id: -100111, type: 'supergroup', title: 'Test Group' },
			from: { id: 20013, is_bot: false, first_name: 'UserA' },
			text: '今天 Cloudflare Workers 的 D1 查询速度挺快的'
		});
		assert.equal(r1.action, 'pass');
		assert.equal(llmCalled, false, 'normal chat must not spend LLM calls');

		// User replies/quotes an ad saying "管理员封了这人" -> own text is harmless
		const r2 = await detectAdOnMessage(h.env, {
			message_id: 805,
			chat: { id: -100111, type: 'supergroup', title: 'Test Group' },
			from: { id: 20014, is_bot: false, first_name: 'Reporter' },
			text: '管理员快来封了这个发广告的',
			reply_to_message: { text: '已完美破解，仅需99月卡即可畅玩一月 https://t.me/yuanshen211' }
		});
		assert.equal(r2.action, 'pass');
		assert.equal(llmCalled, false, 'quoting an ad with normal own text must not trigger promo check');
	} finally {
		h.restore();
	}
}

console.log('ALL 10 AUTO-ACTION & PROMO INTERCEPTION TESTS PASSED');
