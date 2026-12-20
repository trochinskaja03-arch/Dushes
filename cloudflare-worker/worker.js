/**
 * Дюшес · сервер оплати для сайту на GitHub Pages (Cloudflare Worker).
 *
 * Що робить:
 *   POST /pay-mono        — записує замовлення в SalesDrive і створює рахунок monopay
 *   POST /pay-liqpay      — записує замовлення в SalesDrive і готує платіж LiqPay
 *   POST /order-cod       — замовлення з післяплатою → SalesDrive
 *   POST /order-status    — чи підтвердив банк оплату (для події «Покупка» в Meta Pixel)
 *   POST /mono-webhook    — monobank повідомляє статус оплати (підпис перевіряється)
 *   POST /liqpay-callback — LiqPay повідомляє статус оплати (підпис перевіряється)
 *   POST /np              — підказки міст, відділень, поштоматів і вулиць Нової Пошти
 *   POST /up              — відділення Укрпошти за містом або за індексом
 *   POST /lead            — «Допоможіть мені обрати», консультація щодо розміру, «Співпраця» → SalesDrive
 *
 * Куди йдуть замовлення: SalesDrive (основне). Telegram — необов'язково, якщо задати змінні бота.
 *
 * Змінні (Cloudflare → Workers → ваш worker → Settings → Variables and Secrets):
 *   SITE_URL            адреса сайту: https://dushes.com.ua                (обов'язково)
 *   SALESDRIVE_DOMAIN   піддомен SalesDrive, напр. dushes (з dushes.salesdrive.me) (обов'язково)
 *   SALESDRIVE_API_KEY  API-ключ SalesDrive                                (секрет, обов'язково)
 *   SALESDRIVE_FORM_KEY ключ форми SalesDrive — лише якщо SalesDrive його вимагає (секрет, необов'язково)
 *   TELEGRAM_BOT_TOKEN  токен бота від @BotFather                         (необов'язково — дублювати в Telegram)
 *   TELEGRAM_CHAT_ID    ваш chat id                                        (необов'язково)
 *   MONO_TOKEN          токен еквайрингу monobank                          (секрет)
 *   LIQPAY_PUBLIC_KEY   публічний ключ LiqPay
 *   LIQPAY_PRIVATE_KEY  приватний ключ LiqPay                              (секрет)
 *   LIQPAY_SANDBOX      1 — тестовий режим LiqPay (видалити перед запуском)
 *   NP_API_KEY          ключ API Нової Пошти                               (секрет)
 *   UP_TOKEN            Bearer-токен Укрпошти (адресний класифікатор)      (секрет; без нього індекс вписують вручну)
 *
 * Прив'язка (Settings → Bindings): D1-база з назвою змінної DB — лічильник номерів замовлень 201, 202, 203…
 * Без неї номери будуть як раніше (DS-…), замовлення не губляться.
 */

/* ---------- Ціна й знижки: тримайте однаковими з CONFIG в index.html ---------- */
// Ціни задаються в SIZES нижче (окремо для кожного розміру).
const DISCOUNTS = [];       // знижки за кількістю, напр. [{ min: 2, rate: 0.05 }] (зараз немає)
const PROMO_UNTIL = '2026-12-31T23:59:59+02:00'; // безкоштовна доставка на честь запуску
const COLORS = { violet: 'Лаванда', white: 'Оксамит', grey: 'Шавлія', rose: 'Пудра' };
// Розміри й ціни: мають збігатися з CONFIG.sizes в index.html. Сервер рахує суму сам і не довіряє цінам із браузера.
const SIZES = {
  p: { name: 'Півтораспальна',  dims: '155×210', price: 2199 },
  e: { name: 'Сімейна євро', dims: '200×220', price: 2499 }
};

/* ---------- helpers ---------- */
const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const b64ToBytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const utf8ToB64 = str => b64(enc.encode(str));
const b64ToUtf8 = s => new TextDecoder().decode(b64ToBytes(s));

function cors(env, request) {
  const origin = request.headers.get('Origin') || '';
  let allowed = '*';
  try { if (env.SITE_URL) allowed = new URL(env.SITE_URL).origin; } catch (e) {}
  return {
    'Access-Control-Allow-Origin': allowed === '*' || origin === allowed ? (origin || allowed) : allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin'
  };
}
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }
});

function calcOrder(items, env) {
  if (!Array.isArray(items) || !items.length || items.length > 12) throw new Error('Кошик порожній');
  const lines = [];
  for (const it of items) {
    const name = COLORS[it && it.id];
    const size = SIZES[it && it.size];
    const qty = Math.floor(Number(it && it.qty));
    if (!name || !size || !(qty >= 1 && qty <= 100)) throw new Error('Невірний товар у кошику');
    lines.push({ id: `dushes-${it.id}-${it.size}`, name: `Ковдра Дюшес «${name}», ${size.name.toLowerCase()} ${size.dims}`, short: `«${name}», ${size.name} ${size.dims}`, qty, price: size.price });
  }
  const qty = lines.reduce((a, l) => a + l.qty, 0);
  const sum = lines.reduce((a, l) => a + l.qty * l.price, 0);
  const tier = DISCOUNTS.find(d => qty >= d.min);
  const discount = tier ? Math.round(sum * tier.rate) : 0;
  return { lines, qty, sum, discount, total: sum - discount, description: lines.map(l => `${l.name} × ${l.qty}`).join('; ') };
}
const validOrderId = id => typeof id === 'string' && /^DS-[A-Z0-9]{4,12}$/.test(id);

/* Порядковий номер замовлення: 201, 202, 203… — атомарний лічильник у D1 (прив'язка DB) */
const ORDER_START = 201; // з якого номера починати
async function nextOrderNo(env) {
  if (!env.DB) return null;
  try {
    await env.DB.batch([
      env.DB.prepare('CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, n INTEGER NOT NULL)'),
      env.DB.prepare('CREATE TABLE IF NOT EXISTS order_map (no TEXT PRIMARY KEY, sd INTEGER NOT NULL)')
    ]);
    const row = await env.DB.prepare("INSERT INTO counters (name, n) VALUES ('orders', ?1) ON CONFLICT(name) DO UPDATE SET n = MAX(n + 1, ?1) RETURNING n").bind(ORDER_START).first();
    return row && row.n ? String(row.n) : null;
  } catch (e) { console.error('order counter', e); return null; }
}
// Номер для банку: з префіксом, щоб не перетнутися з іншими сайтами на тому ж мерчанті; через крапку — id заявки в SalesDrive
const payRef = (no, sdId) => `dushes-${no}` + (typeof sdId === 'number' ? `.${sdId}` : '');
const parseRef = ref => { const [a, sdId] = String(ref || '').split('.'); return { oid: a.replace(/^dushes-/, ''), sdId }; };

/* Онлайн-оплата: у SalesDrive (і на пошту) замовлення потрапляє ЛИШЕ після успішної оплати.
   Поки клієнт платить, дані замовлення лежать у D1 (таблиця pending); webhook банку при статусі success
   створює заявку в SalesDrive з позначкою «✅ Оплачено». Неоплачені замовлення в CRM не потрапляють. */
async function ensurePending(env) {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS pending (no TEXT PRIMARY KEY, data TEXT NOT NULL, created INTEGER NOT NULL, sd INTEGER)').run();
}
async function holdOnlineOrder(env, no, fields, o, payKey, tgText) {
  if (!env.DB) return false;
  try {
    await ensurePending(env);
    await env.DB.prepare('INSERT OR REPLACE INTO pending (no, data, created, sd) VALUES (?1, ?2, ?3, NULL)')
      .bind(String(no), JSON.stringify({ fields, o, payKey, tgText }), Date.now()).run();
    return true;
  } catch (e) { console.error('pending save', e); return false; }
}
/* Викликається з webhook банку при успішній оплаті. Повертає id заявки SalesDrive (або '' ). Захищено від дублів:
   банк може надіслати success кілька разів — заявку створюємо тільки один раз. */
async function releasePaidOrder(env, no, paidNote) {
  if (!env.DB) return '';
  try {
    await ensurePending(env);
    const claim = await env.DB.prepare('UPDATE pending SET sd = -1 WHERE no = ?1 AND sd IS NULL').bind(String(no)).run();
    if (!claim.meta || !claim.meta.changes) {
      const row = await env.DB.prepare('SELECT sd FROM pending WHERE no = ?1').bind(String(no)).first();
      return row && row.sd > 0 ? String(row.sd) : '';
    }
    const row = await env.DB.prepare('SELECT data FROM pending WHERE no = ?1').bind(String(no)).first();
    const d = JSON.parse(row.data);
    const id = await sdCreateOrder(env, d.fields, d.o, d.payKey);
    if (typeof id === 'number') {
      await env.DB.prepare('UPDATE pending SET sd = ?2 WHERE no = ?1').bind(String(no), id).run();
      try { await env.DB.prepare('INSERT OR REPLACE INTO order_map (no, sd) VALUES (?1, ?2)').bind(String(no), id).run(); } catch (e) {}
      await sdNote(env, id, paidNote);
    } else if (!id) {
      await env.DB.prepare('UPDATE pending SET sd = NULL WHERE no = ?1').bind(String(no)).run(); // дозволимо повтор при наступному webhook
    }
    await telegram(env, `${d.tgText.replace('· очікує оплати', '· ОПЛАЧЕНО')}\n${paidNote}`);
    return typeof id === 'number' ? String(id) : '';
  } catch (e) { console.error('pending release', e); return ''; }
}
/* Позначка «оплачено» для сторінки «Дякуємо»: подію Meta «Покупка» сайт надсилає лише якщо банк підтвердив оплату */
async function markPaid(env, no) {
  if (!env.DB) return;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS paid (no TEXT PRIMARY KEY, at INTEGER NOT NULL)').run();
    await env.DB.prepare('INSERT OR IGNORE INTO paid (no, at) VALUES (?1, ?2)').bind(String(no), Date.now()).run();
  } catch (e) { console.error('mark paid', e); }
}
async function orderStatus(request, env, h) {
  const body = await request.json().catch(() => ({}));
  const no = String(body.orderId || '').replace(/[^0-9]/g, '').slice(0, 12);
  if (!no || !env.DB) return json(200, { ok: true, paid: false }, h);
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS paid (no TEXT PRIMARY KEY, at INTEGER NOT NULL)').run();
    const row = await env.DB.prepare('SELECT no FROM paid WHERE no = ?1').bind(no).first();
    return json(200, { ok: true, paid: !!row }, h);
  } catch (e) { return json(200, { ok: true, paid: false }, h); }
}
async function pendingSd(env, no) {
  if (!env.DB) return '';
  try { await ensurePending(env); const row = await env.DB.prepare('SELECT sd FROM pending WHERE no = ?1').bind(String(no)).first(); return row && row.sd > 0 ? String(row.sd) : (row ? 'pending' : ''); }
  catch (e) { return ''; }
}
async function saveOnlineOrder(env, ctx, no, fields, o, payKey, tgText) {
  const job = async () => {
    const id = await sdCreateOrder(env, fields, o, payKey);
    await telegram(env, tgText);
    if (typeof id === 'number' && env.DB) {
      try { await env.DB.prepare('INSERT OR REPLACE INTO order_map (no, sd) VALUES (?1, ?2)').bind(String(no), id).run(); }
      catch (e) { console.error('order_map', e); }
    }
    return id;
  };
  if (env.DB && ctx && ctx.waitUntil) { ctx.waitUntil(job().catch(e => console.error('bg order', e))); return { sdId: undefined, saved: true }; }
  const id = await job();
  return { sdId: id, saved: !!id };
}
async function sdIdFor(env, oid, sdId) {
  if (/^\d+$/.test(String(sdId || ''))) return sdId;
  if (!env.DB || !oid) return '';
  try { const row = await env.DB.prepare('SELECT sd FROM order_map WHERE no = ?1').bind(String(oid)).first(); return row ? String(row.sd) : ''; }
  catch (e) { console.error('order_map read', e); return ''; }
}
const clip = (v, n = 200) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').slice(0, n);
const siteUrl = env => (env.SITE_URL || '').replace(/\/$/, '');

async function telegram(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) { console.log('[telegram off]', text); return false; }
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true })
    });
    return r.ok;
  } catch (e) { console.error('telegram', e); return false; }
}

/* ---------- SalesDrive ---------- */
const sdOn = env => !!(env.SALESDRIVE_DOMAIN && (env.SALESDRIVE_API_KEY || env.SALESDRIVE_FORM_KEY));
function sdBase(env) {
  const d = String(env.SALESDRIVE_DOMAIN || '').trim().replace(/^https?:\/\//, '').replace(/\.salesdrive\.me.*$/, '').replace(/\/.*$/, '');
  return `https://${d}.salesdrive.me`;
}
async function sdPost(env, path, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (env.SALESDRIVE_API_KEY) headers['X-Api-Key'] = env.SALESDRIVE_API_KEY;
  const r = await fetch(sdBase(env) + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error || j.success === false) { console.error('salesdrive', path, r.status, JSON.stringify(j).slice(0, 500)); return null; }
  return j;
}
/* Створює заявку в SalesDrive. Повертає її id (число) або true, якщо id не повернувся; null — помилка. */
async function sdCreate(env, fields) {
  if (!sdOn(env)) { console.log('[salesdrive off]', JSON.stringify(fields).slice(0, 500)); return null; }
  try {
    const body = { getResultData: 1, sajt: 'dushes.com.ua', ...fields };
    if (env.SALESDRIVE_FORM_KEY) body.form = env.SALESDRIVE_FORM_KEY;
    const j = await sdPost(env, '/handler/', body);
    if (!j) return null;
    const oid = j.data && (j.data.orderId || j.data.id);
    return oid && /^\d+$/.test(String(oid)) ? Number(oid) : true; // id завжди числом, щоб далі можна було додати примітку
  } catch (e) { console.error('salesdrive create', e); return null; }
}
/* Способи оплати й доставки з бази SalesDrive — підбираємо за назвою, щоб поля в заявці заповнювались самі */
let sdMeta = null, sdMetaAt = 0;
async function sdGet(env, path) {
  const r = await fetch(sdBase(env) + path, { headers: { 'X-Api-Key': env.SALESDRIVE_API_KEY } });
  const j = await r.json().catch(() => ({}));
  return Array.isArray(j.data) ? j.data : [];
}
async function sdMethods(env) {
  if (!env.SALESDRIVE_API_KEY) return { pay: [], ship: [] };
  if (sdMeta && Date.now() - sdMetaAt < 10 * 60 * 1000) return sdMeta;
  try {
    const [pay, ship] = await Promise.all([sdGet(env, '/api/payment-methods/'), sdGet(env, '/api/delivery-methods/')]);
    sdMeta = { pay, ship }; sdMetaAt = Date.now();
  } catch (e) { console.error('salesdrive methods', e); sdMeta = { pay: [], ship: [] }; sdMetaAt = Date.now(); }
  return sdMeta;
}
function sdPick(list, words) {
  const norm = v => String(v || '').toLowerCase().replace(/[’'`\s-]/g, '');
  for (const w of words) {
    const m = list.find(x => norm(x.name).includes(w) || norm(x.parameter).includes(w));
    if (m) return m.parameter || String(m.id);
  }
  return '';
}
const PAY_WORDS = { cod: ['післяплат', 'накладен', 'наложен', 'nalozh', 'cod', 'приотриман'], monopay: ['monopay', 'mono', 'моно'], liqpay: ['liqpay', 'лікпей', 'ликпей'] };
const SHIP_WORDS = { np: ['новапошт', 'новапочт', 'novaposhta', 'novapost', 'nova'], ukrposhta: ['укрпошт', 'укрпочт', 'ukrposhta', 'ukrpost'] };
const isRef = v => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));
async function sdCreateOrder(env, fields, o, payKey) {
  const extra = {};
  try {
    const { pay, ship } = await sdMethods(env);
    const dt = String(o.dtype || '');
    const pm = sdPick(pay, PAY_WORDS[payKey] || []);
    const sm = sdPick(ship, dt.startsWith('np-') ? SHIP_WORDS.np : dt === 'ukrposhta' ? SHIP_WORDS.ukrposhta : []);
    if (pm) extra.payment_method = pm;
    if (sm) extra.shipping_method = sm;
    if (dt.startsWith('np-')) {
      const np = { ServiceType: dt === 'np-courier' ? 'WarehouseDoors' : 'WarehouseWarehouse' };
      if (isRef(o.npCityRef)) np.city = o.npCityRef;
      if (dt !== 'np-courier' && isRef(o.npWhRef)) np.WarehouseNumber = o.npWhRef;
      if (dt === 'np-courier') { np.Street = clip(o.street, 100); np.BuildingNumber = clip(o.house, 20); if (o.flat) np.Flat = clip(o.flat, 20); }
      if (np.city || np.WarehouseNumber) extra.novaposhta = np;
    }
  } catch (e) { console.error('salesdrive extra', e); }
  if (Object.keys(extra).length) {
    const id = await sdCreate(env, { ...fields, ...extra });
    if (id) return id;
    console.warn('salesdrive: retry without methods/NP fields');
  }
  return sdCreate(env, fields);
}
async function sdNote(env, sdId, note) {
  if (!sdOn(env) || !/^\d+$/.test(String(sdId || ''))) return false;
  try { return !!(await sdPost(env, '/api/order/note/', { orderId: Number(sdId), id: Number(sdId), text: note, note, comment: note, message: note })); }
  catch (e) { console.error('salesdrive note', e); return false; }
}
/* ПІБ для SalesDrive і ТТН Нової Пошти: окремо прізвище, ім'я, по батькові
   (усе в одному полі «Ім'я» Нова Пошта відхиляє: «String too long»).
   «Трощинська Юлія Андріївна» → прізвище, ім'я, по батькові; «Олена Коваленко» (як підказує форма) → ім'я, прізвище. */
function splitName(full) {
  const p = String(full || '').trim().replace(/\s+/g, ' ').split(' ').filter(Boolean).map(w => clip(w, 30));
  if (p.length <= 1) return { fName: p[0] || '' };
  const patr = w => /(ович|евич|йович|івна|ївна|овна|евна|ична|інична|ич)$/i.test(w);
  if (p.length >= 3 && patr(p[2])) return { lName: p[0], fName: p[1], mName: p.slice(2).join(' ') };
  if (p.length >= 3 && patr(p[1])) return { fName: p[0], mName: p[1], lName: p.slice(2).join(' ') };
  if (p.length === 2) return { fName: p[0], lName: p[1] };
  return { lName: p[0], fName: p[1], mName: p.slice(2).join(' ') };
}
function sdOrderFields(orderId, calc, o, payment, note) {
  const addr = [clip(o.city, 80), o.branch ? clip(o.branch, 160) : '', o.address ? clip(o.address, 160) : '', o.zip ? 'індекс ' + clip(o.zip, 5) : ''].filter(Boolean).join(', ');
  // У коментар — лише те, що написав клієнт; доставка, оплата й номер замовлення (externalId) йдуть в окремі поля
  const comment = clip(o.comment, 400);
  return {
    ...splitName(o.name), phone: clip(o.phone, 30), email: clip(o.email, 80),
    externalId: orderId, shipping_address: addr, comment,
    products: calc.lines.map(l => ({ id: l.id, sku: l.id, name: l.name, costPerItem: l.price, amount: l.qty }))
  };
}

function orderMessage(orderId, calc, o, payment) {
  const lines = [
    `🛒 Нове замовлення №${orderId}`,
    `Оплата: ${payment} · очікує оплати`,
    '',
    ...calc.lines.map(l => `• ${l.short} × ${l.qty}`),
    `Сума: ${calc.total} ₴${calc.discount ? ` (знижка ${calc.discount} ₴)` : ''}`,
    Date.now() < Date.parse(PROMO_UNTIL) ? 'Доставка: безкоштовна (акція до 31.12)' : 'Доставка: за тарифами перевізника',
    '',
    `👤 ${clip(o.name, 80)}`,
    `📞 ${clip(o.phone, 30)}`,
    o.email ? `✉️ ${clip(o.email, 80)}` : '',
    `🚚 ${clip(o.delivery, 60)}`,
    `${clip(o.city, 80)}${o.branch ? ', ' + clip(o.branch, 160) : ''}${o.address ? ', ' + clip(o.address, 160) : ''}${o.zip ? ', ' + clip(o.zip, 5) : ''}`,
    o.comment ? `💬 ${clip(o.comment, 400)}` : ''
  ];
  return lines.filter((l, i) => l !== '' || lines[i - 1] !== '').join('\n');
}

/* ---------- LiqPay ---------- */
async function liqpaySign(data, priv) {
  return b64(await crypto.subtle.digest('SHA-1', enc.encode(priv + data + priv)));
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/* ---------- monobank: ECDSA P-256, підпис X-Sign у форматі DER ---------- */
let monoKey = null;
async function monoPubKey(env, force) {
  if (monoKey && !force) return monoKey;
  const r = await fetch('https://api.monobank.ua/api/merchant/pubkey', { headers: { 'X-Token': env.MONO_TOKEN } });
  const { key } = await r.json();
  const pem = b64ToUtf8(key);
  const der = b64ToBytes(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
  monoKey = await crypto.subtle.importKey('spki', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  return monoKey;
}
function derToRaw(der) {
  // SEQUENCE { INTEGER r, INTEGER s } → r(32) || s(32)
  let i = 2; if (der[1] & 0x80) i = 2 + (der[1] & 0x7f);
  const read = () => {
    if (der[i] !== 0x02) throw new Error('bad DER'); const len = der[i + 1];
    let v = der.slice(i + 2, i + 2 + len); i += 2 + len;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    const out = new Uint8Array(32); out.set(v, 32 - v.length); return out;
  };
  const r = read(), s = read(); const raw = new Uint8Array(64); raw.set(r, 0); raw.set(s, 32); return raw;
}
async function monoVerify(env, body, sigB64) {
  const sig = derToRaw(b64ToBytes(sigB64));
  const algo = { name: 'ECDSA', hash: 'SHA-256' };
  if (await crypto.subtle.verify(algo, await monoPubKey(env, false), sig, enc.encode(body))) return true;
  return crypto.subtle.verify(algo, await monoPubKey(env, true), sig, enc.encode(body)); // ключ міг змінитися
}

/* ---------- routes ---------- */
async function readOrder(request, env) {
  let body; try { body = await request.json(); } catch (e) { throw Object.assign(new Error('Bad JSON'), { status: 400 }); }
  const calc = calcOrder(body.items, env);
  const o = body.order || {};
  if (!o.name || !o.phone) throw Object.assign(new Error('Немає контактів'), { status: 400 });
  const no = await nextOrderNo(env);
  if (no) body.orderId = no;
  else if (!validOrderId(body.orderId)) throw Object.assign(new Error('Невірний номер замовлення'), { status: 400 });
  return { body, calc, o };
}

async function payMono(request, env, h, ctx) {
  if (!env.MONO_TOKEN) return json(503, { ok: false, error: 'monopay ще не налаштовано' }, h);
  const { body, calc, o } = await readOrder(request, env);
  const held = await holdOnlineOrder(env, body.orderId, sdOrderFields(body.orderId, calc, o, 'Картка онлайн (monopay)', 'очікує оплати'), o, 'monopay', orderMessage(body.orderId, calc, o, 'monopay'));
  const { sdId, saved } = held ? { sdId: undefined, saved: true } : await saveOnlineOrder(env, ctx, body.orderId, sdOrderFields(body.orderId, calc, o, 'Картка онлайн (monopay)', 'очікує оплати'), o, 'monopay', orderMessage(body.orderId, calc, o, 'monopay'));
  const self = new URL(request.url).origin;
  const payload = {
    amount: calc.total * 100, ccy: 980,
    merchantPaymInfo: { reference: payRef(body.orderId, sdId), destination: `Замовлення №${body.orderId}: ${calc.description}`.slice(0, 280) },
    redirectUrl: `${siteUrl(env)}/?order=${encodeURIComponent(body.orderId)}`,
    webHookUrl: `${self}/mono-webhook`,
    validity: 3600
  };
  if (o.email && /^\S+@\S+\.\S+$/.test(o.email)) payload.merchantPaymInfo.customerEmails = [clip(o.email, 80)];
  const r = await fetch('https://api.monobank.ua/api/merchant/invoice/create', {
    method: 'POST', headers: { 'X-Token': env.MONO_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.pageUrl) { console.error('mono create', r.status, JSON.stringify(j)); return json(502, { ok: false, saved, orderId: body.orderId, error: 'monopay не прийняв рахунок' }, h); }
  return json(200, { ok: true, saved, orderId: body.orderId, pageUrl: j.pageUrl, amount: calc.total }, h);
}

/* Післяплата: замовлення одразу створюється в SalesDrive з приміткою «підтвердити» */
async function orderCod(request, env, h) {
  const { body, calc, o } = await readOrder(request, env);
  const sdId = await sdCreateOrder(env, sdOrderFields(body.orderId, calc, o, 'Післяплата', 'оплата при отриманні'), o, 'cod');
  // Примітка для менеджера: замовлення треба підтвердити дзвінком або в месенджері перед відправкою
  if (typeof sdId === 'number') await sdNote(env, sdId, `📞 ПІСЛЯПЛАТА — потрібно підтвердити замовлення: зателефонувати або написати клієнту (${clip(o.phone, 30)}) у Viber / Telegram / WhatsApp / SMS. Сума до сплати при отриманні: ${calc.total} ₴.`);
  const tg = await telegram(env, orderMessage(body.orderId, calc, o, 'Післяплата').replace('· очікує оплати', '· оплата при отриманні'));
  return (sdId || tg) ? json(200, { ok: true, orderId: body.orderId, amount: calc.total }, h) : json(502, { ok: false, error: 'Не вдалося зберегти замовлення' }, h);
}

async function payLiqpay(request, env, h, ctx) {
  if (!env.LIQPAY_PUBLIC_KEY || !env.LIQPAY_PRIVATE_KEY) return json(503, { ok: false, error: 'LiqPay ще не налаштовано' }, h);
  const { body, calc, o } = await readOrder(request, env);
  const held = await holdOnlineOrder(env, body.orderId, sdOrderFields(body.orderId, calc, o, 'Картка онлайн (LiqPay)', 'очікує оплати'), o, 'liqpay', orderMessage(body.orderId, calc, o, 'LiqPay'));
  const { sdId, saved } = held ? { sdId: undefined, saved: true } : await saveOnlineOrder(env, ctx, body.orderId, sdOrderFields(body.orderId, calc, o, 'Картка онлайн (LiqPay)', 'очікує оплати'), o, 'liqpay', orderMessage(body.orderId, calc, o, 'LiqPay'));
  const self = new URL(request.url).origin;
  const params = {
    version: 3, public_key: env.LIQPAY_PUBLIC_KEY, action: 'pay',
    amount: calc.total, currency: 'UAH',
    description: `Замовлення №${body.orderId}: ${calc.description}`.slice(0, 250),
    order_id: payRef(body.orderId, sdId), language: 'uk',
    result_url: `${siteUrl(env)}/?order=${encodeURIComponent(body.orderId)}`,
    server_url: `${self}/liqpay-callback`
  };
  if (env.LIQPAY_SANDBOX === '1') params.sandbox = 1;
  const data = utf8ToB64(JSON.stringify(params));
  return json(200, { ok: true, saved, orderId: body.orderId, data, signature: await liqpaySign(data, env.LIQPAY_PRIVATE_KEY), amount: calc.total }, h);
}

async function liqpayCallback(request, env) {
  if (!env.LIQPAY_PRIVATE_KEY) return json(503, { ok: false });
  const form = new URLSearchParams(await request.text());
  const data = form.get('data') || '', signature = form.get('signature') || '';
  if (!data || !safeEqual(await liqpaySign(data, env.LIQPAY_PRIVATE_KEY), signature)) { console.warn('LiqPay: bad signature'); return json(403, { ok: false }); }
  let p; try { p = JSON.parse(b64ToUtf8(data)); } catch (e) { return json(400, { ok: false }); }
  console.log('LiqPay', p.order_id, p.status, p.amount);
  const ref = parseRef(p.order_id), oid = ref.oid;
  const pend = await pendingSd(env, oid);
  // Статуси, коли гроші з клієнта ВЖЕ списані: success; wait_compensation — зарахування разом добовим платежем;
  // wait_accept — кошти списані, але магазин у LiqPay ще не пройшов перевірку (гроші надійдуть після активації).
  const PAID = ['success', 'wait_compensation', 'wait_accept', 'sandbox'];
  if (PAID.includes(p.status)) {
    const msg = `✅ Оплачено LiqPay: ${p.amount} ${p.currency}` +
      (p.status === 'sandbox' ? ' (тестовий платіж)' : p.status === 'wait_accept' ? ' — ⚠️ кошти списані з клієнта, але магазин LiqPay ще не активовано: гроші надійдуть після перевірки магазину в LiqPay' : '');
    if (p.status !== 'sandbox') await markPaid(env, oid);
    if (pend) await releasePaidOrder(env, oid, msg);
    else { await sdNote(env, await sdIdFor(env, ref.oid, ref.sdId), msg); await telegram(env, `${msg}\nЗамовлення №${oid}`); }
  } else if (['failure', 'error', 'reversed'].includes(p.status)) {
    // неоплачене замовлення в CRM не створюємо; якщо заявка вже є (оплату потім повернули) — дописуємо примітку
    const sdId = pend && pend !== 'pending' ? pend : (pend ? '' : await sdIdFor(env, ref.oid, ref.sdId));
    if (sdId) await sdNote(env, sdId, `⚠️ LiqPay: ${p.status}${p.err_description ? ' — ' + p.err_description : ''}`);
  }
  return json(200, { ok: true });
}

async function monoWebhook(request, env) {
  if (!env.MONO_TOKEN) return json(503, { ok: false });
  const body = await request.text();
  const sig = request.headers.get('X-Sign');
  let ok = false;
  try { ok = !!sig && await monoVerify(env, body, sig); } catch (e) { console.error('mono verify', e); }
  if (!ok) { console.warn('mono: bad signature'); return json(403, { ok: false }); }
  let p; try { p = JSON.parse(body); } catch (e) { return json(400, { ok: false }); }
  console.log('mono', p.reference, p.status, p.amount, p.modifiedDate);
  const ref = parseRef(p.reference), oid = ref.oid;
  const pend = await pendingSd(env, oid);
  if (p.status === 'success') {
    const msg = `✅ Оплачено monopay: ${(p.finalAmount || p.amount) / 100} ₴`;
    await markPaid(env, oid);
    if (pend) await releasePaidOrder(env, oid, msg);
    else { await sdNote(env, await sdIdFor(env, ref.oid, ref.sdId), msg); await telegram(env, `${msg}\nЗамовлення №${oid}`); }
  } else if (p.status === 'failure' || p.status === 'reversed') {
    const sdId = pend && pend !== 'pending' ? pend : (pend ? '' : await sdIdFor(env, ref.oid, ref.sdId));
    if (sdId) await sdNote(env, sdId, `⚠️ monopay: ${p.status}${p.failureReason ? ' — ' + p.failureReason : ''}`);
  }
  return json(200, { ok: true });
}

async function lead(request, env, h) {
  let b; try { b = await request.json(); } catch (e) { return json(400, { ok: false }, h); }
  if (b.topic === 'b2b') { // заявка на комерційну пропозицію (сторінка «Співпраця»)
    const c = String(b.contact || '').trim(), d = c.replace(/[^\d+]/g, '');
    if (!/^(\+?38)?0\d{9}$/.test(d) && !/^@?[A-Za-z0-9_]{4,32}$/.test(c)) return json(400, { ok: false, error: 'Невірний контакт' }, h);
    const msg = `🤝 Співпраця: заявка на комерційну пропозицію\n👤 ${clip(b.name, 60)}\n📞 ${clip(c, 40)}\n🏢 ${clip(b.business, 60)}`
      + (b.qty ? `\n📦 Кількість: ${clip(b.qty, 20)}` : '') + (b.comment ? `\n💬 ${clip(b.comment, 500)}` : '');
    const isPhone = /^(\+?38)?0\d{9}$/.test(d);
    const sd = await sdCreate(env, { fName: clip(b.name, 60) || 'Співпраця', phone: isPhone ? clip(c, 30) : '', con_telegram: isPhone ? '' : clip(c, 40), company: clip(b.business, 60),
      comment: msg.replace(/^🤝 /, '') });
    const tg = await telegram(env, msg);
    return (sd || tg) ? json(200, { ok: true }, h) : json(502, { ok: false, error: 'Не вдалося надіслати заявку' }, h);
  }
  const phone = String(b.phone || '').replace(/[^\d+]/g, '');
  if (!/^(\+?38)?0\d{9}$/.test(phone)) return json(400, { ok: false, error: 'Невірний номер' }, h);
  if (b.topic === 'quick' || b.topic === 'call') { // «Швидке замовлення» або «Передзвоніть мені» (кнопка-трубка): менеджер телефонує й оформлює сам
    const isCall = b.topic === 'call';
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 10)
      .filter(it => it && COLORS[it.color] && SIZES[it.size])
      .map(it => ({ color: it.color, size: it.size, qty: Math.max(1, Math.min(10, parseInt(it.qty, 10) || 1)) }));
    if (!items.length && !isCall) return json(400, { ok: false, error: 'Оберіть ковдру' }, h);
    const total = items.reduce((a, it) => a + SIZES[it.size].price * it.qty, 0);
    const lines = items.map(it => `• ${COLORS[it.color]}, ${SIZES[it.size].name} ${SIZES[it.size].dims} × ${it.qty} — ${SIZES[it.size].price * it.qty} ₴`).join('\n');
    const head = isCall ? '📞 ПЕРЕДЗВОНИТИ — клієнт натиснув «Передзвоніть мені» на сайті' : '⚡ ШВИДКЕ ЗАМОВЛЕННЯ — зателефонувати клієнту, уточнити доставку й оформити (або дізнатися причину відмови)';
    const qtext = `${head}\n👤 ${clip(b.name, 60) || 'без імені'}\n📞 ${clip(b.phone, 30)}${b.lang === 'ru' ? '\n🌐 Російськомовна версія сайту' : ''}`
      + (items.length ? `\n🛏 ${isCall ? 'У кошику: ' : ''}${items.length > 1 ? '\n' : ''}${lines}\n💰 Разом: ${total} ₴` + (isCall ? '' : ' (оплата при отриманні, доставка за акцією)') : '');
    const products = items.map(it => ({ id: `dushes-${it.color}-${it.size}`, sku: `dushes-${it.color}-${it.size}`,
      name: `Ковдра Дюшес «${COLORS[it.color]}», ${SIZES[it.size].name.toLowerCase()} ${SIZES[it.size].dims}`, costPerItem: SIZES[it.size].price, amount: it.qty }));
    const fields = { fName: clip(b.name, 60) || (isCall ? 'Передзвонити' : 'Швидке замовлення'), phone: clip(b.phone, 30), comment: qtext.replace(/^\S+ /, '') };
    let sd = await sdCreate(env, products.length ? { ...fields, products } : fields);
    if (!sd) sd = await sdCreate(env, fields); // якщо SalesDrive не прийняв товари — хоча б контакт
    if (typeof sd === 'number') await sdNote(env, sd, isCall
      ? `📞 ПЕРЕДЗВОНИТИ клієнту (${clip(b.phone, 30)}): відповісти на питання, допомогти обрати й оформити замовлення.`
      : `⚡ ШВИДКЕ ЗАМОВЛЕННЯ — зателефонувати клієнту (${clip(b.phone, 30)}), уточнити доставку й оформити. Якщо відмовляється — дізнатися причину.`);
    const tg = await telegram(env, qtext);
    return (sd || tg) ? json(200, { ok: true }, h) : json(502, { ok: false, error: 'Не вдалося надіслати заявку' }, h);
  }
  let text;
  if (b.topic === 'size') {
    const color = COLORS[b.color], size = SIZES[b.size];
    text = `📏 Консультація щодо розміру\n👤 ${clip(b.name, 60) || 'без імені'}\n📞 ${clip(b.phone, 30)}`
      + (color ? `\n🎨 Дивився: ${color}${size ? `, ${size.name} ${size.dims}` : ''}` : '')
      + (b.comment ? `\n💬 ${clip(b.comment, 500)}` : '');
  } else {
    text = `🛏 Допомогти обрати ковдру\n👤 ${clip(b.name, 60) || 'без імені'}\n📞 ${clip(b.phone, 30)}`;
  }
  const sd = await sdCreate(env, { fName: clip(b.name, 60) || 'Без імені', phone: clip(b.phone, 30), comment: text.replace(/^\S+ /, '') });
  const tg = await telegram(env, text);
  return (sd || tg) ? json(200, { ok: true }, h) : json(502, { ok: false, error: 'Не вдалося надіслати заявку' }, h);
}

const NP_ALLOWED = {
  getCities: ['FindByString', 'Limit', 'Page'],
  searchSettlements: ['CityName', 'Limit', 'Page'],
  searchSettlementStreets: ['StreetName', 'SettlementRef', 'Limit'],
  getWarehouses: ['CityRef', 'SettlementRef', 'FindByString', 'Limit', 'Page', 'TypeOfWarehouseRef'],
  getStreet: ['CityRef', 'FindByString', 'Limit', 'Page']
};

/* ---------- Укрпошта: відділення за містом або за індексом (адресний класифікатор, потрібен UP_TOKEN) ---------- */
const UP_BASE = 'https://www.ukrposhta.ua/address-classifier-ws/';
async function upGet(env, path) {
  const r = await fetch(UP_BASE + path, { headers: { Authorization: 'Bearer ' + env.UP_TOKEN, Accept: 'application/json' } });
  if (!r.ok) throw new Error('ukrposhta ' + r.status);
  const j = await r.json().catch(() => ({}));
  const e = j && j.Entries && j.Entries.Entry; return Array.isArray(e) ? e : e ? [e] : [];
}
const upOffice = o => ({ index: String(o.POSTCODE || o.POSTINDEX || ''), name: o.POSTOFFICE_UA || o.PO_LONG || '',
  address: [o.CITY_UA || o.CITY_UA_VPZ, o.STREET_UA_VPZ || o.STREET_UA, o.HOUSENUMBER].filter(Boolean).join(', ') || o.POSTOFFICE_UA || '' });
async function ukrposhta(request, env, h) {
  if (!env.UP_TOKEN) return json(503, { ok: false, error: 'Укрпошту ще не налаштовано' }, h);
  let b; try { b = await request.json(); } catch (e) { return json(400, { ok: false }, h); }
  try {
    if (b.index) {
      if (!/^\d{5}$/.test(String(b.index))) return json(400, { ok: false, error: 'Невірний індекс' }, h);
      const list = await upGet(env, 'get_postoffices_by_postindex?pi=' + b.index);
      return json(200, { ok: true, data: list.filter(o => String(o.LOCK_CODE || '0') === '0').map(upOffice) }, h);
    }
    const city = String(b.city || '').trim().slice(0, 60), area = String(b.area || '').trim().slice(0, 60);
    if (city.length < 2) return json(400, { ok: false, error: 'Місто?' }, h);
    let regionId = '';
    if (area) { const reg = await upGet(env, 'get_regions_by_region_ua?region_name=' + encodeURIComponent(area)); if (reg[0]) regionId = reg[0].REGION_ID; }
    const cities = await upGet(env, 'get_city_by_region_id_and_district_id_and_city_ua?' + (regionId ? 'region_id=' + regionId + '&' : '') + 'city_ua=' + encodeURIComponent(city));
    const c = cities.find(x => (x.CITY_UA || '').toLowerCase() === city.toLowerCase()) || cities[0];
    if (!c) return json(200, { ok: true, data: [] }, h);
    const offices = await upGet(env, 'get_postoffices_by_postcode_cityid_cityvpzid?city_id=' + c.CITY_ID);
    return json(200, { ok: true, data: offices.filter(o => String(o.LOCK_CODE || '0') === '0').map(upOffice).sort((a, b) => a.index.localeCompare(b.index)).slice(0, 80) }, h);
  } catch (err) { console.error('up', err.message); return json(502, { ok: false, error: 'Укрпошта недоступна' }, h); }
}
async function novaPoshta(request, env, h) {
  let req; try { req = await request.json(); } catch (e) { return json(400, { ok: false }, h); }
  const allowed = NP_ALLOWED[req.method];
  if (!allowed) return json(400, { ok: false, error: 'Unknown method' }, h);
  const props = {};
  for (const k of allowed) { const v = req.props && req.props[k]; if (v !== undefined && v !== '') props[k] = String(v).slice(0, 80); }
  const r = await fetch('https://api.novaposhta.ua/v2.0/json/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: env.NP_API_KEY || '', modelName: 'Address', calledMethod: req.method, methodProperties: props })
  });
  const j = await r.json().catch(() => ({}));
  if (!j.success) return json(502, { ok: false, error: (j.errors || []).join('; ') || 'NP error' }, h);
  const data = (j.data || []).map(d => req.method === 'getCities'
    ? { Ref: d.Ref, Description: d.Description, AreaDescription: d.AreaDescription }
    : { Ref: d.Ref, Description: d.Description });
  return json(200, { ok: true, data }, h);
}

export default {
  async fetch(request, env, ctx) {
    const h = cors(env, request);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    const { pathname } = new URL(request.url);
    if (request.method === 'GET' && pathname === '/') return json(200, { ok: true, service: 'dushes-pay' }, h);
    if (request.method !== 'POST') return json(405, { ok: false }, h);
    try {
      switch (pathname) {
        case '/pay-mono': return await payMono(request, env, h, ctx);
        case '/pay-liqpay': return await payLiqpay(request, env, h, ctx);
        case '/order-cod': return await orderCod(request, env, h);
        case '/order-status': return await orderStatus(request, env, h);
        case '/np': return await novaPoshta(request, env, h);
        case '/up': return await ukrposhta(request, env, h);
        case '/lead': return await lead(request, env, h);
        case '/mono-webhook': return await monoWebhook(request, env);
        case '/liqpay-callback': return await liqpayCallback(request, env);
        default: return json(404, { ok: false }, h);
      }
    } catch (e) {
      console.error(pathname, e);
      return json(e.status || 400, { ok: false, error: e.message || 'Error' }, h);
    }
  }
};
