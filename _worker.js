// WA Mine&D — خدمة التسجيل قبل التنزيل (Cloudflare Pages: هذا الملف _worker.js بجوار index.html + قاعدة D1)
// الشروط:  لا تسجيل ولا رابط تنزيل بلا terms === true؛ ويُخزَّن terms_version و terms_accepted_at مع الصفّ.
// الروابط:  POST /api/register  يسجّل ويردّ رابط التنزيل   ·   POST /api/hit  يعدّ زيارة   ·   GET /api/download  يعدّ التنزيل ثم يحوّل إلى الملف   ·   GET /admin  لوحة المطوّر (بكلمة سر)   ·   GET /admin.csv  تصدير لإكسل
// الإعداد في لوحة Cloudflare (مشروع Pages ← Settings):  Binding لقاعدة D1 باسم DB   ·   Secret باسم ADMIN_KEY (كلمة سر اللوحة)
// اختياري: Variable باسم DOWNLOAD_URL إن تغيّر رابط الحزمة.
const ORIGINS = ['https://wamined.com', 'https://www.wamined.com'];
const DEFAULT_URL = 'https://files.wamined.com/WAMineD_Setup_1.5.29.exe?v=513dfdbce79f';
let ready = false;

async function init(env) {
  if (ready) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS registrations (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, name TEXT NOT NULL, username TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL, lang TEXT, country TEXT, iph TEXT, note TEXT, terms_accepted INTEGER NOT NULL DEFAULT 0, terms_version TEXT, terms_accepted_at TEXT)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS ix_reg_iph ON registrations (iph, at)').run();
  // ترقيةٌ إضافية على جدولٍ فيه صفوفٌ حقيقية: أعمدةٌ جديدة فقط، بلا إعادة بناء. خطأ "duplicate column" متوقّع ويُهمَل.
  // DEFAULT 1 هنا مقصود: مَن سجّل قبل هذا التغيير يبقى رابطُه عاملاً (بندُ استحقاقٍ سابق)، والقاعدة الجديدة تُنشأ بـ DEFAULT 0.
  for (const sql of [
    'ALTER TABLE registrations ADD COLUMN terms_accepted INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE registrations ADD COLUMN terms_version TEXT',
    'ALTER TABLE registrations ADD COLUMN terms_accepted_at TEXT'
  ]) { try { await env.DB.prepare(sql).run(); } catch (e) {} }
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS stats (day TEXT NOT NULL, k TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, k))').run();      // أعدادٌ يومية فقط: لا عنوانَ ولا هويّة
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS downloads (id INTEGER PRIMARY KEY AUTOINCREMENT, reg_id INTEGER NOT NULL, at TEXT NOT NULL)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS ix_dl_reg ON downloads (reg_id)').run();
  ready = true;
}

const json = (obj, status, extra) => new Response(JSON.stringify(obj), {status: status || 200, headers: Object.assign({'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'}, extra || {})});
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));

const today = () => new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10);       // اليومُ بتوقيت القاهرة الشتويّ
const bump = (env, k) => env.DB.prepare('INSERT INTO stats (day, k, n) VALUES (?, ?, 1) ON CONFLICT (day, k) DO UPDATE SET n = n + 1').bind(today(), k).run();
const dlsig = async (env, id) => (await sha(id + '|dl|' + (env.ADMIN_KEY || ''))).slice(0, 24);

async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}

async function register(req, env, cors) {
  let d;
  try { d = await req.json(); } catch (e) { return json({error: 'bad'}, 400, cors); }
  if (!d || typeof d !== 'object') return json({error: 'bad'}, 400, cors);
  const one = k => String(d[k] == null ? '' : d[k]).trim();
  const url = env.DOWNLOAD_URL || DEFAULT_URL;
  if (one('website')) return json({ok: true, url: '/#download'}, 200, cors);   // فخُّ الآليّات: يرى نجاحاً ولا يحصل على ملف ولا على رابطٍ مباشر
  const name = one('name').slice(0, 80), username = one('username').slice(0, 40), email = one('email').slice(0, 120).toLowerCase();
  const phone = one('phone').replace(/\D/g, '');
  if (name.length < 3) return json({error: 'name'}, 400, cors);
  if (!/^[A-Za-z0-9_.\-]{3,40}$/.test(username)) return json({error: 'username'}, 400, cors);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) return json({error: 'email'}, 400, cors);
  if (phone.length < 10 || phone.length > 15) return json({error: 'phone'}, 400, cors);
  if (d.agree !== true) return json({error: 'agree'}, 400, cors);
  if (d.terms !== true) return json({error: 'terms'}, 400, cors);          // لا تسجيل بلا قبول شروط الاستخدام
  await init(env);
  const ip = req.headers.get('CF-Connecting-IP') || '';
  const iph = (await sha(ip + '|' + (env.ADMIN_KEY || ''))).slice(0, 16);   // بصمةٌ لا العنوانُ نفسُه: لحدّ التكرار فقط
  const hourAgo = new Date(Date.now() - 3600e3).toISOString();
  const cnt = await env.DB.prepare('SELECT COUNT(*) AS n FROM registrations WHERE iph = ? AND at > ?').bind(iph, hourAgo).first();
  if (cnt && cnt.n >= 5) return json({error: 'rate'}, 429, cors);
  const lang = one('lang').slice(0, 5), country = (req.cf && req.cf.country) || '', termsVersion = one('terms_version').slice(0, 32);
  const at = new Date().toISOString(), termsAccepted = d.terms === true ? 1 : 0;   // القيمة تُكتب صراحةً، لا اعتماداً على افتراضيّ العمود
  const ins = await env.DB.prepare('INSERT INTO registrations (at, name, username, email, phone, lang, country, iph, terms_accepted, terms_version, terms_accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(at, name, username, email, phone, lang, country, iph, termsAccepted, termsVersion, at).run();
  await bump(env, 'register');
  const id = ins && ins.meta && ins.meta.last_row_id;
  if (!id) return json({ok: true, url: url}, 200, cors);
  return json({ok: true, url: '/api/download?r=' + id + '.' + (await dlsig(env, id))}, 200, cors);      // الرابطُ يمرّ بالخدمة كي يُعدَّ التنزيل
}

async function authed(req, env) {
  if (!env.ADMIN_KEY) return false;
  const h = req.headers.get('Authorization') || '';
  if (!h.startsWith('Basic ')) return false;
  let pass = '';
  try { const t = atob(h.slice(6)); pass = t.slice(t.indexOf(':') + 1); } catch (e) { return false; }
  return (await sha('k|' + pass)) === (await sha('k|' + env.ADMIN_KEY));     // مقارنةُ بصمتين لا نصّين
}

const deny = () => new Response('Authentication required', {status: 401, headers: {'WWW-Authenticate': 'Basic realm="WA Mine&D admin", charset="UTF-8"', 'Cache-Control': 'no-store'}});

async function admin(req, env, csv) {
  if (!env.ADMIN_KEY) return new Response('ADMIN_KEY is not set in the Pages project settings.', {status: 503});
  if (!(await authed(req, env))) return deny();
  await init(env);
  const rows = (await env.DB.prepare('SELECT r.id, r.at, r.name, r.username, r.email, r.phone, r.lang, r.country, (SELECT COUNT(*) FROM downloads d WHERE d.reg_id = r.id) AS dl FROM registrations r ORDER BY r.id DESC LIMIT 5000').all()).results || [];
  if (csv) {
    const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const safe = v => /^[=+\-@\t\r]/.test(String(v == null ? '' : v)) ? "'" + v : v;      // خانةٌ تبدأ بـ= لا تُنفَّذ معادلةً في Excel
    const body = '\ufeff' + ['id,date,name,username,email,whatsapp,lang,country,downloads'].concat(rows.map(r => [r.id, r.at, safe(r.name), safe(r.username), safe(r.email), '+' + r.phone, r.lang, r.country, r.dl || 0].map(q).join(','))).join('\r\n');
    return new Response(body, {headers: {'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="wamined_registrations.csv"', 'Cache-Control': 'no-store'}});
  }
  const tr = rows.map(r => '<tr><td>' + r.id + '</td><td dir="ltr">' + esc(String(r.at).slice(0, 16).replace('T', ' ')) + '</td><td>' + esc(r.name) + '</td><td dir="ltr">' + esc(r.username) +
    '</td><td dir="ltr"><a href="mailto:' + esc(r.email) + '">' + esc(r.email) + '</a></td><td dir="ltr"><a target="_blank" rel="noopener" href="https://wa.me/' + esc(r.phone) + '">+' + esc(r.phone) + '</a></td><td>' + esc(r.country) + '</td><td>' + esc(r.lang) + '</td><td>' + (r.dl || 0) + '</td></tr>').join('');
  const st = (await env.DB.prepare('SELECT day, k, n FROM stats ORDER BY day DESC LIMIT 400').all()).results || [];
  const days = {}, tot = {visit: 0, register: 0, download: 0};
  st.forEach(x => { (days[x.day] = days[x.day] || {})[x.k] = x.n; if (x.k in tot) tot[x.k] += x.n; });
  const dtr = Object.keys(days).sort().reverse().slice(0, 60).map(d => '<tr><td dir="ltr">' + esc(d) + '</td><td>' + (days[d].visit || 0) + '</td><td>' + (days[d].register || 0) + '</td><td>' + (days[d].download || 0) + '</td></tr>').join('');
  const cards = '<div class="cards"><div><b>' + tot.visit + '</b>زيارة للموقع</div><div><b>' + rows.length + '</b>مسجَّل</div><div><b>' + tot.download + '</b>تنزيل للتطبيق</div></div>' +
    '<details open><summary>الأعداد يوماً بيوم</summary><div class="o" style="max-height:38vh"><table><thead><tr><th>اليوم</th><th>زيارات</th><th>تسجيلات</th><th>تنزيلات</th></tr></thead><tbody>' + (dtr || '<tr><td colspan="4">لا أعداد بعد</td></tr>') + '</tbody></table></div></details>';
  const html = '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>WA Mine&amp;D — المسجَّلون</title>' +
    '<style>body{margin:0;background:#f4f6f5;color:#16211d;font:15px/1.7 "Segoe UI",Tahoma,sans-serif}.w{max-width:1100px;margin:0 auto;padding:18px}h1{font-size:22px;color:#0b7a55;margin:0 0 10px}' +
    '.bar{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:12px}input{font:inherit;padding:8px 10px;border:1px solid #dde3e0;border-radius:8px;flex:1;min-width:200px}' +
    'a.b{background:#0b7a55;color:#fff;text-decoration:none;padding:8px 16px;border-radius:8px}table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #dde3e0}' +
    'th,td{padding:7px 10px;border-bottom:1px solid #eef1f0;text-align:start;vertical-align:top}th{background:#e3f3ec;position:sticky;top:0}.o{overflow:auto;max-height:78vh}.cards{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px}.cards div{flex:1;min-width:140px;background:#fff;border:1px solid #dde3e0;border-radius:12px;padding:10px 14px}.cards b{display:block;font-size:28px;color:#0b7a55}details{margin-bottom:14px}summary{cursor:pointer;font-weight:700;margin-bottom:6px}</style></head><body><div class="w">' +
    '<h1>WA Mine&amp;D — المتابعة</h1>' + cards + '<h1>المسجَّلون (' + rows.length + ')</h1><div class="bar"><input id="q" type="search" placeholder="بحث بالاسم أو البريد أو الرقم"><a class="b" href="/admin.csv">⬇ تنزيل Excel (CSV)</a></div>' +
    '<div class="o"><table><thead><tr><th>#</th><th>التاريخ (UTC)</th><th>الاسم</th><th>اسم المستخدم</th><th>البريد</th><th>واتساب</th><th>الدولة</th><th>اللغة</th><th>تنزيلات</th></tr></thead><tbody id="tb">' + tr + '</tbody></table></div></div>' +
    '<script>document.getElementById("q").oninput=function(){var v=this.value.toLowerCase();document.querySelectorAll("#tb tr").forEach(function(r){r.style.display=r.textContent.toLowerCase().indexOf(v)<0?"none":""})}</script></body></html>';
  return new Response(html, {headers: {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex'}});
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url), origin = req.headers.get('Origin') || '';
    const cors = ORIGINS.includes(origin) ? {'Access-Control-Allow-Origin': origin, 'Vary': 'Origin'} : {};
    try {
      if (u.pathname === '/api/register') {
        if (req.method === 'OPTIONS') return new Response(null, {status: 204, headers: Object.assign({'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400'}, cors)});
        if (req.method !== 'POST') return json({error: 'method'}, 405, cors);
        if (!env.DB) return json({error: 'setup'}, 503, cors);
        return await register(req, env, cors);
      }
      if (u.pathname === '/api/hit') {                    // زيارةٌ واحدة لكلّ جلسة متصفّح: عددٌ فقط
        if (req.method !== 'POST' || !env.DB) return json({ok: false}, 200, cors);
        await init(env); await bump(env, 'visit');
        return json({ok: true}, 200, cors);
      }
      if (u.pathname === '/api/download') {
        const url = env.DOWNLOAD_URL || DEFAULT_URL, m = /^(\d{1,12})\.([0-9a-f]{24})$/.exec(u.searchParams.get('r') || '');
        if (!m || !env.DB || (await dlsig(env, m[1])) !== m[2]) return Response.redirect(new URL('/#download', u).toString(), 302);      // بلا تسجيلٍ صحيح: إلى النموذج
        await init(env);
        const row = await env.DB.prepare('SELECT terms_accepted FROM registrations WHERE id = ?').bind(Number(m[1])).first();
        if (!row || Number(row.terms_accepted) !== 1) return Response.redirect(new URL('/#download', u).toString(), 302);   // صفٌّ بلا قبول الشروط لا يُسلَّم ملفاً
        await env.DB.prepare('INSERT INTO downloads (reg_id, at) VALUES (?, ?)').bind(Number(m[1]), new Date().toISOString()).run();
        await bump(env, 'download');
        return new Response(null, {status: 302, headers: {'Location': url, 'Cache-Control': 'no-store'}});
      }
      if (u.pathname === '/admin' || u.pathname === '/admin.csv') {
        if (!env.DB) return new Response('D1 binding "DB" is missing in the Pages project settings.', {status: 503});
        return await admin(req, env, u.pathname.endsWith('.csv'));
      }
    } catch (e) {
      return json({error: 'server'}, 500, cors);
    }
    return env.ASSETS.fetch(req);                   // كلُّ ما عدا ذلك: صفحاتُ الموقع نفسُها
  }
};
