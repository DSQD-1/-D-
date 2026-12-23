'use strict';

const express = require('express');
const { createClient } = require('@libsql/client');

const required = ['BOT_TOKEN', 'TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN'];
for (const key of required) if (!process.env[key]) throw new Error(`Missing environment variable: ${key}`);
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_ID || '5082864281');
const GROUP_ID = process.env.GROUP_ID ? String(process.env.GROUP_ID) : '';
const CHANNEL_URL = process.env.CHANNEL_URL || 'https://t.me/DSQ_D_channel';
const GROUP_URL = process.env.GROUP_URL || 'https://t.me/dsq_d_chat';
const PORT = Number(process.env.PORT || 3000);
const API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const db = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
const app = express();
app.get('/', (_req, res) => res.status(200).send('DSQ Rewards is running'));
app.get('/health', (_req, res) => res.json({ ok: true, service: 'DSQ Rewards' }));
app.listen(PORT, () => console.log(`HTTP server listening on ${PORT}`));

const gifts = [
  { key: 'bear', name: 'Мишка', fallback: '🧸', emojiId: process.env.EMOJI_MISHKA || '' },
  { key: 'rose', name: 'Роза', fallback: '🌹', emojiId: process.env.EMOJI_ROSE || '' },
  { key: 'heart', name: 'Сердце', fallback: '❤️', emojiId: process.env.EMOJI_HEART || '' }
];
const giftHtml = g => `${esc(g.name)} ${g.emojiId ? `<tg-emoji emoji-id="${esc(g.emojiId)}">${g.fallback}</tg-emoji>` : g.fallback}`;
const states = new Map();
let offset = 0;
let polling = false;

async function tg(method, body = {}) {
  const r = await fetch(`${API}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  const data = await r.json();
  if (!data.ok) throw new Error(`Telegram ${method}: ${data.description || 'unknown error'}`);
  return data.result;
}
const q = (sql, args = []) => db.execute({ sql, args });
const one = async (sql, args = []) => (await q(sql, args)).rows[0] || null;
const all = async (sql, args = []) => (await q(sql, args)).rows;
const now = () => Math.floor(Date.now() / 1000);
const n = v => Number(v || 0);
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const isAdmin = id => String(id) === ADMIN_ID;

async function initDb() {
  const ddl = [
    `CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, username TEXT, first_name TEXT, balance INTEGER NOT NULL DEFAULT 0, earned INTEGER NOT NULL DEFAULT 0, withdrawn INTEGER NOT NULL DEFAULT 0, referrals_count INTEGER NOT NULL DEFAULT 0, tasks_done INTEGER NOT NULL DEFAULT 0, gifts_won INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_active INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, url TEXT NOT NULL, reward INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS task_submissions (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, user_id INTEGER NOT NULL, proof TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, reviewed_at INTEGER, UNIQUE(task_id,user_id))`,
    `CREATE TABLE IF NOT EXISTS referrals (id INTEGER PRIMARY KEY AUTOINCREMENT, inviter_id INTEGER NOT NULL, invited_username TEXT NOT NULL COLLATE NOCASE UNIQUE, status TEXT NOT NULL DEFAULT 'approved', request_id INTEGER, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS referral_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, usernames TEXT NOT NULL, count INTEGER NOT NULL, reward INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, reviewed_at INTEGER)`,
    `CREATE TABLE IF NOT EXISTS withdrawals (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, reviewed_at INTEGER, paid_at INTEGER)`,
    `CREATE TABLE IF NOT EXISTS transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, type TEXT NOT NULL, amount INTEGER NOT NULL, reason TEXT NOT NULL, ref_key TEXT UNIQUE, status TEXT NOT NULL, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS group_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, cycle_no INTEGER NOT NULL, user_id INTEGER NOT NULL, message_id INTEGER NOT NULL, created_at INTEGER NOT NULL, UNIQUE(message_id))`,
    `CREATE TABLE IF NOT EXISTS gift_wins (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, gift_key TEXT NOT NULL, cycle_no INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS raffle_state (id INTEGER PRIMARY KEY CHECK(id=1), cycle_no INTEGER NOT NULL, message_count INTEGER NOT NULL, target INTEGER NOT NULL, last_winner INTEGER, updated_at INTEGER NOT NULL)`
  ];
  for (const sql of ddl) await q(sql);
  const defaults = { task_reward: '5', referral_reward: '10', referral_batch: '5', min_withdrawal: '50', tasks_enabled: '1', referrals_enabled: '1', gifts_enabled: '1', withdrawals_enabled: '1' };
  for (const [k, v] of Object.entries(defaults)) await q('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)', [k, v]);
  await q('INSERT OR IGNORE INTO raffle_state(id,cycle_no,message_count,target,last_winner,updated_at) VALUES(1,1,0,?,NULL,?)', [rand(210, 320), now()]);
}
function rand(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }
async function setting(key) { const r = await one('SELECT value FROM settings WHERE key=?', [key]); return r?.value; }
async function setSetting(key, value) { await q('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, String(value)]); }
async function ensureUser(u) {
  const id = String(u.id);
  const old = await one('SELECT id FROM users WHERE id=?', [id]);
  await q(`INSERT INTO users(id,username,first_name,created_at,last_active) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name,last_active=excluded.last_active`, [id, u.username || null, u.first_name || '', now(), now()]);
  if (!old && id !== ADMIN_ID) await adminNotify(`👤 Новый пользователь: <b>${esc(u.first_name || '')}</b> (@${esc(u.username || 'нет username')})\nID: <code>${id}</code>`);
}
async function adminNotify(text, extra = {}) { try { await send(ADMIN_ID, text, extra); } catch (e) { console.error('Admin notification failed:', e.message); } }
async function send(chatId, text, extra = {}) { return tg('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...extra }); }
async function edit(chatId, messageId, text, extra = {}) { return tg('editMessageText', { chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML', ...extra }); }
const ikb = rows => ({ inline_keyboard: rows });
const mainMenu = admin => ({ keyboard: [ [{ text: '💰 Заработать Stars' }, { text: '👥 Заработать за приглашения' }], [{ text: '🎁 Подарки' }, { text: '💳 Мой баланс' }], [{ text: '📤 Вывести средства' }, { text: '📊 Моя статистика' }], [{ text: 'ℹ️ Помощь' }], ...(admin ? [[{ text: '🛠 Админ-панель' }]] : []) ], resize_keyboard: true });
async function home(id, first = false) {
  const msg = first ? `⭐ <b>Добро пожаловать в DSQ Rewards!</b>\n\nВыполняй задания, приглашай друзей и участвуй в автоматических розыгрышах подарков в чате. Зарабатывай Stars и следи за балансом!` : '🏠 <b>Главное меню DSQ Rewards</b>\nВыбери нужный раздел:';
  await send(id, msg, { reply_markup: mainMenu(isAdmin(id)) });
}
async function balance(id) {
  const u = await one('SELECT * FROM users WHERE id=?', [String(id)]);
  await send(id, `💳 <b>Твой баланс</b>\n\n⭐ Доступно: <b>${n(u?.balance)}</b>\n📈 Всего заработано: ${n(u?.earned)}\n📤 Всего выведено: ${n(u?.withdrawn)}\n👥 Приглашено: ${n(u?.referrals_count)}\n✅ Заданий выполнено: ${n(u?.tasks_done)}\n🎁 Выиграно подарков: ${n(u?.gifts_won)}`);
}
async function stats(id) {
  const u = await one('SELECT * FROM users WHERE id=?', [String(id)]);
  const pending = await one("SELECT COUNT(*) c FROM task_submissions WHERE user_id=? AND status='pending'", [String(id)]);
  await send(id, `📊 <b>Твоя статистика</b>\n\n⭐ Баланс: ${n(u?.balance)}\n💰 Заработано: ${n(u?.earned)}\n👥 Приглашено: ${n(u?.referrals_count)}\n📝 Заявок на задания: ${n(pending?.c)}\n🎁 Подарков: ${n(u?.gifts_won)}\n📅 В системе с: ${u?.created_at ? new Date(n(u.created_at)*1000).toLocaleDateString('ru-RU') : '—'}`);
}
async function addTransaction(userId, type, amount, reason, refKey, status = 'completed') {
  // Unique ref_key makes every credit/debit idempotent.
  const existing = await one('SELECT id FROM transactions WHERE ref_key=?', [refKey]);
  if (existing) return false;
  await q('INSERT INTO transactions(user_id,type,amount,reason,ref_key,status,created_at) VALUES(?,?,?,?,?,?,?)', [String(userId), type, amount, reason, refKey, status, now()]);
  return true;
}
async function credit(userId, amount, reason, refKey) {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Invalid credit amount');
  const ok = await addTransaction(userId, 'credit', amount, reason, refKey);
  if (!ok) return false;
  await q('UPDATE users SET balance=balance+?,earned=earned+? WHERE id=?', [amount, amount, String(userId)]);
  await send(userId, `🎉 Тебе начислено <b>${amount} ⭐</b>\nПричина: ${esc(reason)}`).catch(() => {});
  return true;
}
async function debitReserve(userId, amount, refKey) {
  const u = await one('SELECT balance FROM users WHERE id=?', [String(userId)]);
  if (!u || n(u.balance) < amount) return false;
  const inserted = await addTransaction(userId, 'withdraw_reserve', -amount, 'Резерв для вывода', refKey, 'reserved');
  if (!inserted) return false;
  const r = await q('UPDATE users SET balance=balance-? WHERE id=? AND balance>=?', [amount, String(userId), amount]);
  if (n(r.rowsAffected) !== 1) { await q('DELETE FROM transactions WHERE ref_key=?', [refKey]); return false; }
  return true;
}
async function refundWithdrawal(w) {
  const ref = `withdraw_refund:${w.id}`;
  const ok = await addTransaction(w.user_id, 'refund', w.amount, 'Возврат отклонённого вывода', ref);
  if (ok) await q('UPDATE users SET balance=balance+? WHERE id=?', [w.amount, String(w.user_id)]);
}
async function showTasks(id) {
  if (await setting('tasks_enabled') !== '1') return send(id, '⛔ Раздел заданий временно отключён.');
  const tasks = await all('SELECT * FROM tasks WHERE active=1 ORDER BY id DESC');
  if (!tasks.length) return send(id, 'Пока нет доступных заданий. Загляни позже!');
  for (const t of tasks) {
    const sub = await one('SELECT status FROM task_submissions WHERE task_id=? AND user_id=?', [t.id, String(id)]);
    const label = sub ? (sub.status === 'approved' ? '✅ Выполнено' : sub.status === 'pending' ? '⏳ На проверке' : '❌ Отклонено') : '📨 Отправить подтверждение';
    await send(id, `🎯 <b>${esc(t.title)}</b>\nНаграда: <b>${t.reward} ⭐</b>\nПосле выполнения отправь подтверждение администратору.`, { reply_markup: ikb([[{ text: '▶️ Открыть видео', url: t.url }], [{ text: label, callback_data: `task_submit:${t.id}` }]]) });
  }
}
async function referralInfo(id) {
  if (await setting('referrals_enabled') !== '1') return send(id, '⛔ Раздел приглашений временно отключён.');
  const me = await tg('getMe');
  const u = await one('SELECT referrals_count FROM users WHERE id=?', [String(id)]);
  const batch = n(await setting('referral_batch')) || 5;
  const reward = n(await setting('referral_reward')) || 10;
  await send(id, `👥 <b>Приглашения</b>\n\nТвоя ссылка: https://t.me/${me.username}?start=${id}\n\n1. Пригласи людей в канал и группу.\n2. Убедись, что они вступили в оба чата.\n3. Нажми «Подать заявку» и отправь их @username через пробел или с новой строки.\n4. Администратор проверит заявку.\n\n🎁 За каждые ${batch} подтверждённых приглашённых — ${reward} ⭐\nПодтверждено: ${n(u?.referrals_count)}\nКанал: ${esc(CHANNEL_URL)}\nГруппа: ${esc(GROUP_URL)}`, { reply_markup: ikb([[{ text: '📝 Подать заявку', callback_data: 'ref_submit' }]]) });
}
async function help(id) {
  await send(id, `ℹ️ <b>Помощь DSQ Rewards</b>\n\n💰 Выполняй задания и отправляй подтверждения.\n👥 Приглашай пользователей и подавай usernames на проверку.\n🎁 Пиши в ${esc(GROUP_URL)} — активные участники попадают в автоматические розыгрыши.\n📤 Минимальный вывод: ${await setting('min_withdrawal')} ⭐.\n\nВсе заявки проверяются администратором. Баланс внутри бота — учётная запись, а не автоматический перевод Telegram Stars.`);
}
async function giftsInfo(id) {
  const st = await one('SELECT * FROM raffle_state WHERE id=1');
  await send(id, `🎁 <b>Подарки в группе</b>\n\nПиши сообщения в ${esc(GROUP_URL)} и участвуй в автоматическом розыгрыше.\nСледующий розыгрыш произойдёт после ещё примерно ${Math.max(0, n(st.target)-n(st.message_count))} сообщений (порог случайный: 210–320).\n\nПодарки: 🧸 Мишка, 🌹 Роза, ❤️ Сердце.`);
}
async function startWithdraw(id) {
  if (await setting('withdrawals_enabled') !== '1') return send(id, '⛔ Выводы временно отключены.');
  const min = n(await setting('min_withdrawal')) || 50;
  states.set(String(id), { type: 'withdraw_amount' });
  await send(id, `📤 Введи целую сумму в ⭐ для вывода. Минимум: ${min} ⭐.\nСредства будут зарезервированы до решения администратора.`);
}
async function handleText(m) {
  const id = String(m.from.id), text = (m.text || '').trim();
  if (text.startsWith('/start')) {
    const payload = text.split(/\s+/)[1];
    if (payload && /^\d+$/.test(payload) && payload !== id) {
      await q('INSERT OR IGNORE INTO referrals(inviter_id,invited_username,status,created_at) VALUES(?,?,?,?)', [payload, `id:${id}`, 'unverified', now()]);
    }
    return home(id, true);
  }
  if (text === '/admin') return adminPanel(id);
  if (text === '/id') return send(id, `Telegram ID: <code>${id}</code>\nChat ID: <code>${m.chat.id}</code>`);
  const state = states.get(id);
  if (state) {
    if (state.type === 'withdraw_amount') {
      const amount = Number(text);
      const min = n(await setting('min_withdrawal')) || 50;
      if (!Number.isSafeInteger(amount) || amount < min) return send(id, `Введи целое число не меньше ${min}.`);
      const key = `withdraw:${id}:${now()}:${rand(1000,9999)}`;
      const ok = await debitReserve(id, amount, key);
      if (!ok) { states.delete(id); return send(id, 'Недостаточно средств или не удалось создать резерв. Проверь баланс.'); }
      const r = await q('INSERT INTO withdrawals(user_id,amount,status,created_at) VALUES(?,?,?,?)', [id, amount, 'pending', now()]);
      const wid = n(r.lastInsertRowid);
      await q('UPDATE transactions SET ref_key=? WHERE ref_key=?', [`withdraw_reserve:${wid}`, key]);
      states.delete(id);
      await send(id, `📨 Заявка на вывод №${wid} создана. Сумма: ${amount} ⭐. Средства зарезервированы; выплата ещё не выполнена.`);
      await adminNotify(`📤 <b>Новая заявка на вывод #${wid}</b>\nПользователь: <code>${id}</code>\nСумма: ${amount} ⭐\n\n`, { reply_markup: ikb([[{ text: 'Открыть заявку', callback_data: `wd_view:${wid}` }]]) });
      return;
    }
    if (state.type === 'task_proof') {
      const task = await one('SELECT * FROM tasks WHERE id=? AND active=1', [state.taskId]);
      if (!task) { states.delete(id); return send(id, 'Задание больше недоступно.'); }
      try {
        await q('INSERT INTO task_submissions(task_id,user_id,proof,status,created_at) VALUES(?,?,?,?,?)', [task.id, id, text.slice(0, 1500), 'pending', now()]);
      } catch { states.delete(id); return send(id, 'Заявка на это задание уже существует.'); }
      states.delete(id);
      const sub = await one('SELECT id FROM task_submissions WHERE task_id=? AND user_id=?', [task.id, id]);
      await send(id, '✅ Подтверждение отправлено администратору. Ожидай проверки.');
      await adminNotify(`📝 <b>Заявка на задание #${sub.id}</b>\nЗадание: ${esc(task.title)}\nПользователь: <code>${id}</code>\nПодтверждение: ${esc(text.slice(0,1000))}`, { reply_markup: ikb([[{ text: '✅ Принять', callback_data: `task_ok:${sub.id}` }, { text: '❌ Отклонить', callback_data: `task_no:${sub.id}` }]]) });
      return;
    }
    if (state.type === 'referral_usernames') {
      const names = [...new Set(text.split(/[\s,;]+/).map(x => x.trim().replace(/^@/, '').toLowerCase()).filter(x => /^[a-z0-9_]{5,32}$/.test(x)))];
      const self = (await one('SELECT username FROM users WHERE id=?',[id]))?.username?.toLowerCase();
      if (self && names.includes(self)) return send(id,'Нельзя засчитать собственный username. Удали его из списка.');
      if (!names.length) return send(id, 'Не нашёл корректных @username. Отправь usernames через пробел или с новой строки.');
      if (names.length !== text.split(/[\s,;]+/).filter(Boolean).length) return send(id, 'В списке есть некорректные usernames. Отправь только уникальные @username, каждый от 5 до 32 символов.');
      const batch = n(await setting('referral_batch')) || 5;
      const reward = Math.floor(names.length / batch) * (n(await setting('referral_reward')) || 10);
      if (names.length < batch) return send(id, `Нужно минимум ${batch} уникальных приглашённых в одной заявке.`);
      const known = await all(`SELECT invited_username FROM referrals WHERE invited_username IN (${names.map(() => '?').join(',')})`, names);
      const already = new Set(known.map(x => String(x.invited_username).toLowerCase()));
      const fresh = names.filter(x => !already.has(x));
      if (fresh.length < batch) return send(id, `Из этих usernames уже были заявлены: ${names.filter(x => already.has(x)).map(x=>'@'+x).join(', ')}. Осталось новых: ${fresh.length}.`);
      const amount = Math.floor(fresh.length / batch) * (n(await setting('referral_reward')) || 10);
      const rr = await q('INSERT INTO referral_requests(user_id,usernames,count,reward,status,created_at) VALUES(?,?,?,?,?,?)', [id, fresh.join(','), fresh.length, amount, 'pending', now()]);
      const rid = n(rr.lastInsertRowid);
      for (const username of fresh) await q('INSERT OR IGNORE INTO referrals(inviter_id,invited_username,status,request_id,created_at) VALUES(?,?,?,?,?)', [id, username, 'pending', rid, now()]);
      states.delete(id);
      await send(id, `📝 Заявка #${rid} отправлена. Приглашённых: ${fresh.length}; потенциальная награда: ${amount} ⭐. Начисление — только после проверки.`);
      await adminNotify(`👥 <b>Заявка на приглашения #${rid}</b>\nПользователь: <code>${id}</code>\nКоличество: ${fresh.length}\nНаграда: ${amount} ⭐\nСписок: ${fresh.map(x=>'@'+esc(x)).join(', ')}`, { reply_markup: ikb([[{ text: '✅ Принять', callback_data: `ref_ok:${rid}` }, { text: '❌ Отклонить', callback_data: `ref_no:${rid}` }]]) });
      return;
    }
  }
  if (text === '💰 Заработать Stars') return showTasks(id);
  if (text === '👥 Заработать за приглашения') return referralInfo(id);
  if (text === '🎁 Подарки') return giftsInfo(id);
  if (text === '💳 Мой баланс') return balance(id);
  if (text === '📤 Вывести средства') return startWithdraw(id);
  if (text === '📊 Моя статистика') return stats(id);
  if (text === 'ℹ️ Помощь') return help(id);
  if (text === '🛠 Админ-панель' && isAdmin(id)) return adminPanel(id);
  if (m.chat.type !== 'private') return;
  await send(id, 'Используй кнопки главного меню.', { reply_markup: mainMenu(isAdmin(id)) });
}

async function adminPanel(id) {
  if (!isAdmin(id)) return send(id, '⛔ Нет доступа.');
  await send(id, '🛠 <b>Административная панель DSQ Rewards</b>', { reply_markup: ikb([
    [{ text: '👤 Пользователи', callback_data: 'adm_users' }, { text: '🎯 Задания', callback_data: 'adm_tasks' }],
    [{ text: '👥 Приглашения', callback_data: 'adm_refs' }, { text: '📤 Выводы', callback_data: 'adm_withdrawals' }],
    [{ text: '📊 Статистика', callback_data: 'adm_stats' }, { text: '⚙️ Настройки', callback_data: 'adm_settings' }]
  ]) });
}
async function adminUsers(id) {
  const total = await one('SELECT COUNT(*) c FROM users');
  const rows = await all('SELECT id,username,first_name,balance FROM users ORDER BY created_at DESC LIMIT 15');
  await send(id, `👤 <b>Пользователи: ${n(total.c)}</b>\n` + rows.map(u => `• <code>${u.id}</code> ${esc(u.first_name)} @${esc(u.username || '—')} — ${u.balance} ⭐`).join('\n'), { reply_markup: ikb([[{ text: '🔎 Поиск пользователя', callback_data: 'adm_user_search' }], [{ text: '⬅️ Назад', callback_data: 'adm_home' }]]) });
}
async function adminTasks(id) {
  const rows = await all('SELECT * FROM tasks ORDER BY id DESC LIMIT 20');
  await send(id, `🎯 <b>Задания</b>\n${rows.map(t => `#${t.id} ${esc(t.title)} — ${t.reward} ⭐ (${t.active ? 'вкл.' : 'выкл.'})`).join('\n') || 'Заданий пока нет.'}`, { reply_markup: ikb([[{ text: '➕ Добавить', callback_data: 'adm_task_add' }], ...rows.map(t => [{ text: `✏️ #${t.id}`, callback_data: `adm_task_edit:${t.id}` }, { text: `🗑 #${t.id}`, callback_data: `adm_task_del:${t.id}` }]), [{ text: '📥 Заявки', callback_data: 'adm_task_subs' }], [{ text: '⬅️ Назад', callback_data: 'adm_home' }]]) });
}
async function adminRefs(id) {
  const rows = await all("SELECT * FROM referral_requests WHERE status='pending' ORDER BY id LIMIT 20");
  const approved = await all("SELECT inviter_id,invited_username,created_at FROM referrals WHERE status='approved' ORDER BY id DESC LIMIT 20");
  await send(id, `👥 <b>Ожидающие заявки на приглашения</b>\n${rows.map(r => `#${r.id} — user ${r.user_id}, ${r.count} чел., ${r.reward} ⭐`).join('\n') || 'Нет заявок.'}\n\n<b>Последние подтверждённые приглашения</b>\n${approved.map(r => `@${esc(r.invited_username)} → ${r.inviter_id}`).join('\n') || 'Пока нет.'}`, { reply_markup: ikb([...rows.map(r => [{ text: `Заявка #${r.id}`, callback_data: `ref_view:${r.id}` }]), [{ text: '⬅️ Назад', callback_data: 'adm_home' }]]) });
}
async function adminWithdrawals(id) {
  const rows = await all("SELECT * FROM withdrawals WHERE status IN ('pending','approved') ORDER BY id LIMIT 20");
  await send(id, `📤 <b>Заявки на вывод</b>\n${rows.map(w => `#${w.id} — ${w.user_id}: ${w.amount} ⭐ [${w.status}]`).join('\n') || 'Нет активных заявок.'}`, { reply_markup: ikb([...rows.map(w => [{ text: `Заявка #${w.id}`, callback_data: `wd_view:${w.id}` }]), [{ text: '⬅️ Назад', callback_data: 'adm_home' }]]) });
}
async function adminStats(id) {
  const [u,a,t,r,g,w,earned] = await Promise.all([
    one('SELECT COUNT(*) c FROM users'), one('SELECT COUNT(*) c FROM users WHERE last_active>?', [now()-86400]), one("SELECT COUNT(*) c FROM task_submissions WHERE status='approved'"), one("SELECT COUNT(*) c FROM referrals WHERE status='approved'"), one('SELECT COUNT(*) c FROM gift_wins'), one('SELECT COUNT(*) c FROM withdrawals'), one("SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE type='credit'")
  ]);
  await send(id, `📊 <b>Статистика DSQ Rewards</b>\nПользователей: ${n(u.c)}\nАктивных за 24 часа: ${n(a.c)}\nВыполнено заданий: ${n(t.c)}\nПодтверждено приглашений: ${n(r.c)}\nВыиграно подарков: ${n(g.c)}\nЗаявок на вывод всего: ${n(w.c)}\nНачислено Stars: ${n(earned.s)}`, { reply_markup: ikb([[{ text: '⬅️ Назад', callback_data: 'adm_home' }]]) });
}
async function adminSettings(id) {
  const keys = ['task_reward','referral_reward','referral_batch','min_withdrawal','tasks_enabled','referrals_enabled','gifts_enabled','withdrawals_enabled'];
  const values = [];
  for (const k of keys) values.push(`${k} = ${await setting(k)}`);
  await send(id, `⚙️ <b>Настройки</b>\n<code>${values.join('\n')}</code>\n\nНажми параметр, чтобы изменить.`, { reply_markup: ikb([
    [{ text: 'Награда задания', callback_data: 'set:task_reward' }, { text: 'Награда приглашений', callback_data: 'set:referral_reward' }],
    [{ text: 'Размер пакета рефералов', callback_data: 'set:referral_batch' }, { text: 'Мин. вывод', callback_data: 'set:min_withdrawal' }],
    [{ text: 'Вкл/выкл задания', callback_data: 'toggle:tasks_enabled' }, { text: 'Вкл/выкл рефералы', callback_data: 'toggle:referrals_enabled' }],
    [{ text: 'Вкл/выкл подарки', callback_data: 'toggle:gifts_enabled' }, { text: 'Вкл/выкл выводы', callback_data: 'toggle:withdrawals_enabled' }],
    [{ text: '⬅️ Назад', callback_data: 'adm_home' }]
  ]) });
}
async function callback(c) {
  const id = String(c.from.id), data = c.data || '', chatId = c.message.chat.id, mid = c.message.message_id;
  const answer = async (text = '') => tg('answerCallbackQuery', { callback_query_id: c.id, text }).catch(() => {});
  if (data.startsWith('adm_') || data.startsWith('task_view:') || data.startsWith('task_ok:') || data.startsWith('task_no:') || data.startsWith('ref_ok:') || data.startsWith('ref_no:') || data.startsWith('ref_view:') || data.startsWith('wd_') || data.startsWith('set:') || data.startsWith('toggle:')) {
    if (!isAdmin(id)) return answer('Нет доступа');
  }
  if (data === 'adm_home') { await answer(); return adminPanel(id); }
  if (data === 'adm_users') { await answer(); return adminUsers(id); }
  if (data === 'adm_tasks') { await answer(); return adminTasks(id); }
  if (data === 'adm_refs') { await answer(); return adminRefs(id); }
  if (data === 'adm_withdrawals') { await answer(); return adminWithdrawals(id); }
  if (data === 'adm_stats') { await answer(); return adminStats(id); }
  if (data === 'adm_settings') { await answer(); return adminSettings(id); }
  if (data === 'adm_user_search') { states.set(id, { type: 'admin_user_search' }); await answer(); return send(id, 'Отправь Telegram ID или username пользователя.'); }
  if (data === 'adm_task_add') { states.set(id, { type: 'admin_task_add' }); await answer(); return send(id, 'Отправь задание одной строкой: Название | https://ссылка | награда_в_звёздах'); }
  if (data.startsWith('adm_task_edit:')) { const tid = n(data.split(':')[1]); states.set(id, { type: 'admin_task_edit', taskId: tid }); await answer(); return send(id, `Отправь новые данные задания #${tid}: Название | https://ссылка | награда | 1(вкл.) или 0(выкл.)`); }
  if (data.startsWith('adm_task_del:')) { const tid = n(data.split(':')[1]); await q('UPDATE tasks SET active=0 WHERE id=?', [tid]); await answer('Задание отключено'); return adminTasks(id); }
  if (data === 'adm_task_subs') {
    const rows = await all("SELECT s.id,s.user_id,t.title FROM task_submissions s JOIN tasks t ON t.id=s.task_id WHERE s.status='pending' ORDER BY s.id LIMIT 15");
    await answer(); return send(id, `📥 <b>Заявки на задания</b>\n${rows.map(x => `#${x.id} — ${x.title} — ${x.user_id}`).join('\n') || 'Нет заявок.'}`, { reply_markup: ikb(rows.map(x => [{ text: `Заявка #${x.id}`, callback_data: `task_view:${x.id}` }])) });
  }
  if (data.startsWith('task_view:')) {
    const sid = n(data.split(':')[1]), s = await one('SELECT s.*,t.title FROM task_submissions s JOIN tasks t ON t.id=s.task_id WHERE s.id=?', [sid]);
    await answer(); if (!s) return;
    return send(id, `Заявка #${sid}\nЗадание: ${esc(s.title)}\nПользователь: ${s.user_id}\nПодтверждение: ${esc(s.proof)}`, { reply_markup: ikb([[{ text: '✅ Принять', callback_data: `task_ok:${sid}` }, { text: '❌ Отклонить', callback_data: `task_no:${sid}` }]]) });
  }
  if (data.startsWith('task_ok:') || data.startsWith('task_no:')) {
    const sid = n(data.split(':')[1]), s = await one('SELECT s.*,t.reward FROM task_submissions s JOIN tasks t ON t.id=s.task_id WHERE s.id=?', [sid]);
    if (!s || s.status !== 'pending') return answer('Заявка уже обработана');
    const approved = data.startsWith('task_ok:');
    await q('UPDATE task_submissions SET status=?,reviewed_at=? WHERE id=? AND status=?', [approved?'approved':'rejected', now(), sid, 'pending']);
    if (approved) { const ok = await credit(s.user_id, n(s.reward), `Задание #${s.task_id}`, `task:${sid}`); if (ok) await q('UPDATE users SET tasks_done=tasks_done+1 WHERE id=?', [String(s.user_id)]); }
    else await send(s.user_id, `❌ Задание #${s.task_id} отклонено администратором.`).catch(()=>{});
    await answer(approved?'Принято':'Отклонено'); return send(id, `Заявка #${sid}: ${approved?'принята':'отклонена'}.`);
  }
  if (data === 'ref_submit') { states.set(id, { type: 'referral_usernames' }); await answer(); return send(id, 'Отправь @username приглашённых через пробел или с новой строки. Только реальные пользователи, вступившие и в канал, и в группу.'); }
  if (data.startsWith('ref_view:')) {
    const rid=n(data.split(':')[1]), r=await one('SELECT * FROM referral_requests WHERE id=?',[rid]); await answer(); if(!r)return;
    return send(id, `Заявка #${rid}\nПользователь: ${r.user_id}\nСписок: ${r.usernames.split(',').map(x=>'@'+esc(x)).join(', ')}\nНаграда: ${r.reward} ⭐`, { reply_markup: ikb([[{text:'✅ Принять',callback_data:`ref_ok:${rid}`},{text:'❌ Отклонить',callback_data:`ref_no:${rid}`} ]]) });
  }
  if (data.startsWith('ref_ok:') || data.startsWith('ref_no:')) {
    const rid=n(data.split(':')[1]), r=await one('SELECT * FROM referral_requests WHERE id=?',[rid]);
    if(!r || r.status!=='pending') return answer('Заявка уже обработана');
    const approved=data.startsWith('ref_ok:');
    await q('UPDATE referral_requests SET status=?,reviewed_at=? WHERE id=? AND status=?',[approved?'approved':'rejected',now(),rid,'pending']);
    await q('UPDATE referrals SET status=? WHERE request_id=? AND status=?',[approved?'approved':'rejected',rid,'pending']);
    if(approved){ const ok=await credit(r.user_id,n(r.reward),`Приглашения по заявке #${rid}`,`referral:${rid}`); if(ok) await q('UPDATE users SET referrals_count=referrals_count+? WHERE id=?',[r.count,String(r.user_id)]); }
    else await send(r.user_id,`❌ Заявка на приглашения #${rid} отклонена.`).catch(()=>{});
    await answer(approved?'Принято':'Отклонено'); return send(id,`Заявка #${rid}: ${approved?'принята':'отклонена'}.`);
  }
  if (data.startsWith('wd_view:')) {
    const wid=n(data.split(':')[1]), w=await one('SELECT * FROM withdrawals WHERE id=?',[wid]); await answer(); if(!w)return;
    const buttons = w.status==='pending' ? [[{text:'✅ Одобрить',callback_data:`wd_approve:${wid}`},{text:'❌ Отклонить',callback_data:`wd_reject:${wid}`}]] : w.status==='approved' ? [[{text:'💸 Отметить выплаченной',callback_data:`wd_paid:${wid}`}],[{text:'↩️ Отклонить и вернуть',callback_data:`wd_reject:${wid}`}]] : [];
    return send(id,`📤 Вывод #${wid}\nПользователь: <code>${w.user_id}</code>\nСумма: ${w.amount} ⭐\nСтатус: ${w.status}\n\nОдобрение не означает фактическую выплату.`,{reply_markup:ikb(buttons)});
  }
  if (data.startsWith('wd_approve:') || data.startsWith('wd_reject:') || data.startsWith('wd_paid:')) {
    const wid=n(data.split(':')[1]), w=await one('SELECT * FROM withdrawals WHERE id=?',[wid]); if(!w)return answer('Заявка не найдена');
    if(data.startsWith('wd_approve:')) { if(w.status!=='pending')return answer('Статус уже изменён'); await q("UPDATE withdrawals SET status='approved',reviewed_at=? WHERE id=? AND status='pending'",[now(),wid]); await send(w.user_id,`Заявка на вывод #${wid} одобрена и ожидает фактической выплаты. Это ещё не подтверждение получения Stars.`).catch(()=>{}); await answer('Одобрено'); return send(id,`Вывод #${wid} одобрен. Выполни перевод вне бота, затем отметь выплату выполненной.`); }
    if(data.startsWith('wd_reject:')) { if(!['pending','approved'].includes(w.status))return answer('Нельзя отклонить'); await q("UPDATE withdrawals SET status='rejected',reviewed_at=? WHERE id=? AND status IN ('pending','approved')",[now(),wid]); await refundWithdrawal(w); await send(w.user_id,`❌ Заявка на вывод #${wid} отклонена. ${w.amount} ⭐ возвращены на баланс.`).catch(()=>{}); await answer('Отклонено, средства возвращены'); return send(id,`Вывод #${wid} отклонён, резерв возвращён.`); }
    if(w.status!=='approved')return answer('Сначала одобри заявку'); await q("UPDATE withdrawals SET status='paid',paid_at=? WHERE id=? AND status='approved'",[now(),wid]); await addTransaction(w.user_id,'withdraw',-n(w.amount),'Выплата подтверждена администратором',`withdraw_paid:${wid}`); await q('UPDATE users SET withdrawn=withdrawn+? WHERE id=?',[w.amount,String(w.user_id)]); await send(w.user_id,`✅ Выплата по заявке #${wid} отмечена администратором как выполненная: ${w.amount} ⭐.`).catch(()=>{}); await answer('Отмечено выполненной'); return send(id,`Заявка #${wid} отмечена как выплаченная.`);
  }
  if (data.startsWith('set:')) { const key=data.split(':')[1]; states.set(id,{type:'admin_setting',key}); await answer(); return send(id,`Отправь новое целое значение для ${key}.`); }
  if (data.startsWith('toggle:')) { const key=data.split(':')[1], val=await setting(key)==='1'?'0':'1'; await setSetting(key,val); await answer(val==='1'?'Включено':'Выключено'); return adminSettings(id); }
  if (data.startsWith('task_submit:')) {
    const tid=n(data.split(':')[1]), task=await one('SELECT * FROM tasks WHERE id=? AND active=1',[tid]); if(!task)return answer('Задание недоступно');
    const existing=await one('SELECT status FROM task_submissions WHERE task_id=? AND user_id=?',[tid,id]); if(existing)return answer(existing.status==='approved'?'Уже выполнено':'Заявка уже существует');
    states.set(id,{type:'task_proof',taskId:tid}); await answer(); return send(id,'Отправь текст подтверждения выполнения (например, ссылку на скриншот/описание). Администратор проверит вручную.');
  }
  await answer();
}

// Extend text handling with administrator input states.
const originalHandleText = handleText;
handleText = async function(m) {
  const id=String(m.from.id), text=(m.text||'').trim(), st=states.get(id);
  if (st && isAdmin(id)) {
    if (st.type==='admin_task_add' || st.type==='admin_task_edit') {
      const p=text.split('|').map(x=>x.trim());
      const need=st.type==='admin_task_add'?3:4;
      if(p.length!==need || !p[0] || !/^https:\/\//i.test(p[1]) || !/^\d+$/.test(p[2]) || (need===4 && !['0','1'].includes(p[3]))) return send(id,`Формат неверный. Используй: Название | https://ссылка | награда${need===4?' | 1 или 0':''}`);
      if(st.type==='admin_task_add') await q('INSERT INTO tasks(title,url,reward,active,created_at) VALUES(?,?,?,?,?)',[p[0],p[1],Number(p[2]),1,now()]);
      else await q('UPDATE tasks SET title=?,url=?,reward=?,active=? WHERE id=?',[p[0],p[1],Number(p[2]),Number(p[3]),st.taskId]);
      states.delete(id); await send(id,'✅ Задание сохранено.'); return adminTasks(id);
    }
    if(st.type==='admin_setting') {
      if(!/^\d+$/.test(text) || Number(text)<1 || Number(text)>1000000) return send(id,'Нужно целое число от 1 до 1 000 000.');
      await setSetting(st.key,text); states.delete(id); await send(id,'✅ Настройка обновлена.'); return adminSettings(id);
    }
    if(st.type==='admin_user_search') {
      const term=text.replace(/^@/,'');
      const u=/^\d+$/.test(term)?await one('SELECT * FROM users WHERE id=?',[term]):await one('SELECT * FROM users WHERE lower(username)=lower(?)',[term]);
      states.delete(id);
      if(!u)return send(id,'Пользователь не найден.');
      return send(id,`👤 <b>Пользователь</b>\nID: <code>${u.id}</code>\nUsername: @${esc(u.username||'—')}\nИмя: ${esc(u.first_name)}\nБаланс: ${u.balance} ⭐\nЗаработано: ${u.earned} ⭐\nВыведено: ${u.withdrawn} ⭐\nПриглашено: ${u.referrals_count}\nЗаданий: ${u.tasks_done}\nПодарков: ${u.gifts_won}`);
    }
  }
  return originalHandleText(m);
};

async function processGroupMessage(m) {
  if (!GROUP_ID || String(m.chat.id)!==GROUP_ID || !m.from || m.from.is_bot || m.sender_chat) return;
  if (await setting('gifts_enabled')!=='1') return;
  await ensureUser(m.from);
  const st=await one('SELECT * FROM raffle_state WHERE id=1');
  const cycle=n(st.cycle_no), userId=String(m.from.id);
  // Persist every message and count it once. message_id is unique within this configured group.
  try { await q('INSERT INTO group_messages(cycle_no,user_id,message_id,created_at) VALUES(?,?,?,?)',[cycle,userId,m.message_id,now()]); }
  catch { return; }
  const next=n(st.message_count)+1;
  await q('UPDATE raffle_state SET message_count=?,updated_at=? WHERE id=1 AND cycle_no=?',[next,now(),cycle]);
  if(next<n(st.target)) return;
  const participants=await all('SELECT DISTINCT user_id FROM group_messages WHERE cycle_no=?',[cycle]);
  if(!participants.length) return;
  let candidates=participants.map(x=>String(x.user_id));
  if(candidates.length>1 && st.last_winner!==null) {
    const filtered=candidates.filter(x=>x!==String(st.last_winner));
    if(filtered.length) candidates=filtered;
  }
  const winner=candidates[rand(0,candidates.length-1)];
  const gift=gifts[rand(0,gifts.length-1)];
  const nextCycle=cycle+1, target=rand(210,320);
  // Advance cycle before posting to prevent duplicate wins if Telegram send fails/restarts.
  await q('UPDATE raffle_state SET cycle_no=?,message_count=0,target=?,last_winner=?,updated_at=? WHERE id=1 AND cycle_no=?',[nextCycle,target,winner,now(),cycle]);
  await q('INSERT INTO gift_wins(user_id,gift_key,cycle_no,created_at) VALUES(?,?,?,?)',[winner,gift.key,cycle,now()]);
  await q('UPDATE users SET gifts_won=gifts_won+1 WHERE id=?',[winner]);
  const user=await one('SELECT username,first_name FROM users WHERE id=?',[winner]);
  const who=user?.username?`@${esc(user.username)}`:`<a href="tg://user?id=${winner}">${esc(user?.first_name||'Победитель')}</a>`;
  try { await send(GROUP_ID,`🎉 <b>Поздравляем!</b>\n\n🎁 ${who}, ты выиграл подарок: <b>${giftHtml(gift)}</b>\n\nПодарок от @DSQ_D\n\n🚨 Пишите сообщения в чате и получайте возможность так же залутать подарки!`); }
  catch(e) { console.error('Could not publish raffle result:',e.message); await adminNotify(`⚠️ Розыгрыш цикла ${cycle}: победитель ${winner}, подарок ${gift.name}, но публикация в группе не удалась: ${esc(e.message)}`); }
  await send(winner,`🎉 Поздравляем! Ты выиграл подарок в DSQ Rewards: ${giftHtml(gift).replace(/<[^>]*>/g,'')}`).catch(()=>{});
}

async function handleUpdate(u) {
  try {
    if (u.callback_query) return await callback(u.callback_query);
    if (u.message) {
      if (u.message.chat.type==='private' && u.message.from) await ensureUser(u.message.from);
      if (u.message.chat.type!=='private' && u.message.text === '/id') { await send(u.message.chat.id, `ID этой группы: <code>${u.message.chat.id}</code>`); return; }
      if (u.message.chat.type!=='private') await processGroupMessage(u.message);
      if (u.message.chat.type==='private' && u.message.from) return await handleText(u.message);
    }
  } catch(e) {
    console.error('Update error:',e.stack||e.message);
    const chat=u.message?.chat?.id || u.callback_query?.message?.chat?.id;
    if(chat && String(chat)===ADMIN_ID) await send(chat,`⚠️ Ошибка: ${esc(e.message)}`).catch(()=>{});
    await adminNotify(`⚠️ <b>Ошибка бота</b>\n${esc(e.message).slice(0,1000)}`);
  }
}
async function poll() {
  if(polling)return; polling=true;
  while(true) {
    try {
      const updates=await tg('getUpdates',{offset,timeout:25,allowed_updates:['message','callback_query']});
      for(const u of updates) { offset=u.update_id+1; await handleUpdate(u); }
    } catch(e) {
      console.error('Polling error:',e.message);
      await new Promise(r=>setTimeout(r,3000));
    }
  }
}

process.on('unhandledRejection',e=>{ console.error('Unhandled rejection:',e); adminNotify(`⚠️ Unhandled rejection: ${esc(e?.message||e)}`).catch(()=>{}); });
process.on('uncaughtException',e=>{ console.error('Uncaught exception:',e); adminNotify(`🚨 Uncaught exception: ${esc(e.message)}`).catch(()=>{}); });
(async()=>{
  await initDb();
  await tg('deleteWebhook',{drop_pending_updates:false}).catch(e=>console.warn('deleteWebhook:',e.message));
  const me=await tg('getMe');
  console.log(`Logged in as @${me.username}; admin=${ADMIN_ID}; group=${GROUP_ID||'NOT_CONFIGURED'}`);
  await poll();
})().catch(e=>{ console.error('Startup failed:',e); process.exit(1); });
