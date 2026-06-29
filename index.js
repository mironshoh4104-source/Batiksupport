// Batik Air UZ — Customer Complaint Bot (Node.js / Telegram / Postgres)
// Runs as an always-on process (Railway, VPS, etc.) using long polling — no webhook.
// Flow: language -> issue type -> phone -> short description
// On finish: saves to Postgres + posts a ticket to the agents' group.
// Monthly: posts a top-issues report to the group on the 1st at 09:00 (Tashkent).

process.env.TZ = process.env.TZ || 'Asia/Tashkent';

const { Telegraf, Markup, session } = require('telegraf');
const { Pool } = require('pg');
const cron = require('node-cron');

const BOT_TOKEN = process.env.BOT_TOKEN;
const GROUP_CHAT_ID = process.env.GROUP_CHAT_ID;

if (!BOT_TOKEN || !GROUP_CHAT_ID) {
  console.error('Missing BOT_TOKEN or GROUP_CHAT_ID environment variables.');
  process.exit(1);
}

// ---- database ----
const connStr = process.env.DATABASE_URL || '';
const pool = new Pool({
  connectionString: connStr,
  // Railway's public proxy host needs SSL; the internal host does not.
  ssl: connStr.includes('rlwy.net') || connStr.includes('proxy') ? { rejectUnauthorized: false } : false
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS complaints (
      id          SERIAL PRIMARY KEY,
      created_at  TIMESTAMPTZ DEFAULT now(),
      lang        TEXT,
      issue_key   TEXT,
      issue_label TEXT,
      phone       TEXT,
      description TEXT,
      username    TEXT,
      tg_id       BIGINT
    )
  `);
}

// ---- content ----
const ISSUE_TYPES = [
  { key: 'ticket',  ru: 'Билет',                          uz: 'Chipta' },
  { key: 'baggage', ru: 'Багаж',                          uz: 'Bagaj' },
  { key: 'transit', ru: 'Транзит, пересадка',             uz: 'Tranzit' },
  { key: 'seat',    ru: 'Место в самолёте',               uz: 'Oʻrindiq' },
  { key: 'delay',   ru: 'Задержка → опоздал на пересадку', uz: 'Reys kechikdi → ulgurmadim' },
  { key: 'other',   ru: 'Другое',                         uz: 'Boshqa' }
];

const T = {
  ru: {
    issue:  'Какой у вас вопрос?',
    phone:  'Оставьте номер телефона или нажмите кнопку ниже.',
    share:  '📱 Поделиться номером',
    desc:   'Коротко опишите, что случилось. («-» — пропустить)',
    thanks: 'Спасибо за обращение! Мы свяжемся с вами с решением. ✈️'
  },
  uz: {
    issue:  'Qanday savolingiz bor?',
    phone:  'Telefon raqamingizni qoldiring yoki pastdagi tugmani bosing.',
    share:  '📱 Raqamni ulashish',
    desc:   'Nima boʻlganini qisqacha yozing. («-» — oʻtkazib yuborish)',
    thanks: 'Murojaatingiz uchun rahmat! Tez orada siz bilan bogʻlanamiz. ✈️'
  }
};

const MONTHS_RU = ['январь','февраль','март','апрель','май','июнь','июль','август','сентябрь','октябрь','ноябрь','декабрь'];

function issueLabel(key, lang) {
  const it = ISSUE_TYPES.find(i => i.key === key);
  return it ? it[lang] : key;
}

// ---- bot ----
const bot = new Telegraf(BOT_TOKEN);
bot.use(session());

const langKb  = () => Markup.inlineKeyboard([
  [Markup.button.callback('🇺🇿 Oʻzbekcha', 'lang_uz')],
  [Markup.button.callback('🇷🇺 Русский',  'lang_ru')]
]);
const issueKb = (lang) => Markup.inlineKeyboard(
  ISSUE_TYPES.map(it => [Markup.button.callback(it[lang], 'issue_' + it.key)])
);
const phoneKb = (lang) => Markup.keyboard([Markup.button.contactRequest(T[lang].share)]).resize().oneTime();

// /start — ask language
bot.start(async (ctx) => {
  ctx.session = { step: 'lang', lang: 'ru', data: {}, username: ctx.from.username || '' };
  await ctx.reply('Tilni tanlang / Выберите язык', langKb());
});

// test the report from inside the agents' group: /reportnow
bot.command('reportnow', async (ctx) => {
  if (String(ctx.chat.id) === String(GROUP_CHAT_ID)) await buildReport(true);
});

// language chosen -> ask issue
bot.action(/^lang_(ru|uz)$/, async (ctx) => {
  ctx.session = ctx.session || { data: {} };
  ctx.session.lang = ctx.match[1];
  ctx.session.data = ctx.session.data || {};
  ctx.session.username = ctx.from.username || '';
  ctx.session.step = 'issue';
  await ctx.answerCbQuery();
  await ctx.reply(T[ctx.session.lang].issue, issueKb(ctx.session.lang));
});

// issue chosen -> ask phone
bot.action(/^issue_(.+)$/, async (ctx) => {
  if (!ctx.session) { await ctx.answerCbQuery(); return; }
  const key = ctx.match[1];
  ctx.session.data.issueKey = key;
  ctx.session.step = 'phone';
  await ctx.answerCbQuery();
  await ctx.reply(T[ctx.session.lang].phone, phoneKb(ctx.session.lang));
});

// phone via the "share number" button
bot.on('contact', async (ctx) => {
  const s = ctx.session;
  if (!s || s.step !== 'phone') return;
  s.data.phone = ctx.message.contact.phone_number;
  s.step = 'desc';
  await ctx.reply(T[s.lang].desc, Markup.removeKeyboard());
});

// text messages route by step
bot.on('text', async (ctx) => {
  const s = ctx.session;
  if (!s || !s.step) {
    return ctx.reply('Murojaat qoldirish uchun /start yuboring.\nЧтобы оставить обращение, напишите /start.');
  }
  if (s.step === 'phone') {
    s.data.phone = ctx.message.text.trim();
    s.step = 'desc';
    return ctx.reply(T[s.lang].desc, Markup.removeKeyboard());
  }
  if (s.step === 'desc') {
    const t = ctx.message.text.trim();
    s.data.desc = (t === '-' ? '' : t);
    return finish(ctx);
  }
  // at a button step — gently nudge
  return ctx.reply(s.lang === 'uz' ? 'Iltimos, yuqoridagi tugmani tanlang.' : 'Пожалуйста, выберите вариант кнопкой выше.');
});

async function finish(ctx) {
  const s = ctx.session, d = s.data;

  // 1) save to Postgres
  try {
    await pool.query(
      `INSERT INTO complaints (lang, issue_key, issue_label, phone, description, username, tg_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [s.lang, d.issueKey, issueLabel(d.issueKey, 'ru'), d.phone || '', d.desc || '', s.username || '', ctx.from.id]
    );
  } catch (e) { console.error('DB insert error:', e.message); }

  // 2) ticket to the agents' group
  const when = new Date().toLocaleString('ru-RU', {
    timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
  });
  const card = '🔔 Новое обращение / Yangi murojaat — Batik Air\n\n'
    + 'Тип: ' + issueLabel(d.issueKey, s.lang) + '\n'
    + 'Телефон: ' + (d.phone || '-') + '\n'
    + (d.desc ? 'Описание: ' + d.desc + '\n' : '')
    + 'Язык: ' + (s.lang === 'uz' ? '🇺🇿' : '🇷🇺') + '\n'
    + 'TG: ' + (s.username ? '@' + s.username : '—') + ' (id ' + ctx.from.id + ')\n'
    + '🕒 ' + when;
  try { await bot.telegram.sendMessage(GROUP_CHAT_ID, card); } catch (e) { console.error('group send:', e.message); }

  // 3) thank the customer
  await ctx.reply(T[s.lang].thanks, Markup.removeKeyboard());
  ctx.session = null;
}

// ---- monthly report ----
async function buildReport(useCurrent) {
  const now = new Date();
  const start = useCurrent ? new Date(now.getFullYear(), now.getMonth(), 1)
                           : new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const end   = useCurrent ? new Date(now.getFullYear(), now.getMonth() + 1, 1)
                           : new Date(now.getFullYear(), now.getMonth(), 1);
  const label = MONTHS_RU[start.getMonth()] + ' ' + start.getFullYear() + ' г.' + (useCurrent ? ' (текущий)' : '');

  let rows = [];
  try {
    const r = await pool.query(
      'SELECT issue_key, lang FROM complaints WHERE created_at >= $1 AND created_at < $2',
      [start, end]
    );
    rows = r.rows;
  } catch (e) { console.error('report query:', e.message); return; }

  let msg;
  if (rows.length === 0) {
    msg = `📊 Отчёт за ${label}\n\nОбращений не было.`;
  } else {
    const counts = {}; let ru = 0, uz = 0;
    rows.forEach(r => {
      counts[r.issue_key] = (counts[r.issue_key] || 0) + 1;
      if (r.lang === 'uz') uz++; else ru++;
    });
    const sorted = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
    msg = `📊 Отчёт за ${label}\n\nВсего обращений: ${rows.length}\n\nПо типам:\n`
      + sorted.map(k => `• ${issueLabel(k, 'ru')} — ${counts[k]}`).join('\n')
      + `\n\nЯзык: 🇷🇺 ${ru}  /  🇺🇿 ${uz}`;
  }
  try { await bot.telegram.sendMessage(GROUP_CHAT_ID, msg); } catch (e) { console.error('report send:', e.message); }
  console.log('Report posted:', label, '(' + rows.length + ')');
}

// 1st of each month, 09:00 Tashkent
cron.schedule('0 9 1 * *', () => buildReport(false), { timezone: 'Asia/Tashkent' });

// ---- start ----
(async () => {
  await initDb();
  // make sure no leftover webhook blocks long polling (avoids 409 Conflict)
  await bot.telegram.deleteWebhook({ drop_pending_updates: true }).catch(() => {});
  await bot.launch();
  console.log('✅ Batik complaint bot started (long polling).');
})();

process.once('SIGINT',  () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
