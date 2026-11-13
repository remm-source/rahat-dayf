// =====================================================================
//  خادم «راحة ضيف»: الوسيط بين الموقع وقاعدة Oracle على FreeSQL
//  يستقبل طلبات الموقع على /api ويكتبها في جداول rd_ وإجراءاتها
//  بيانات الاتصال تُقرأ من متغيرات البيئة في Netlify (لا تُكتب هنا أبدًا):
//    FREESQL_USER, FREESQL_PASSWORD, FREESQL_CONNECT_STRING, APP_SECRET
// =====================================================================
import oracledb from 'oracledb';
import crypto from 'node:crypto';

oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
oracledb.fetchAsString = [oracledb.CLOB];

export const config = { path: '/api' };

const SECRET = process.env.APP_SECRET || process.env.FREESQL_PASSWORD || 'rahat-dayf';
const ROLE_IN = { USER: 'user', DRIVER: 'user', CAMPAIGN: 'campaign', OWNER: 'owner', ADMIN: 'admin' };
const ROLE_OUT = { user: 'USER', campaign: 'CAMPAIGN', owner: 'OWNER' };
const ROLE_AR = { user: 'مستخدم', campaign: 'صاحب حملة', owner: 'صاحب محطة', admin: 'مدير' };
const ORDER_STATUS = ['PAID', 'PREPARING', 'DELIVERED'];
const OUT_NUM = () => ({ dir: oracledb.BIND_OUT, type: oracledb.NUMBER });
const OUT_STR = () => ({ dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 60 });

class AppError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const low = rows => (rows || []).map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase(), v])));
const q = async (c, sql, b = {}) => low((await c.execute(sql, b)).rows);
const run = (c, sql, b = {}) => c.execute(sql, b);
const num = v => (v == null ? null : Number(v));
const rand = p => p + '-' + Math.floor(10000 + Math.random() * 90000);
const int = (v, label) => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw new AppError('أدخل ' + label + ' رقمًا صحيحًا من 1 فأكثر'); return n; };

function sign(id) { return id + '.' + crypto.createHmac('sha256', SECRET).update(String(id)).digest('hex').slice(0, 32); }
function verify(token) {
  if (!token || typeof token !== 'string') return null;
  const [id, mac] = token.split('.');
  if (!id || !mac) return null;
  const good = sign(id).split('.')[1];
  return mac.length === good.length && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(good)) ? Number(id) : null;
}
function need(me, ...roles) {
  if (!me) throw new AppError('سجّل دخولك أولاً', 401);
  if (roles.length && !roles.includes(me.role)) throw new AppError('هذه العملية غير مسموحة لحسابك', 403);
}
async function setting(c, key) {
  const r = await q(c, 'SELECT setting_value v FROM rd_settings WHERE setting_key = :k', { k: key });
  return r[0] ? Number(r[0].v) : 0;
}
function oraMsg(e) {
  const s = String(e && e.message || '');
  const m = /ORA-20\d{3}: ([^\n]+)/.exec(s);
  if (m) return m[1].trim();
  if (s.includes('ORA-00001')) return 'هذه البيانات مسجّلة من قبل (مثل البريد الإلكتروني)';
  return null;
}

// ---------------------------------------------------------------------
//  العمليات
// ---------------------------------------------------------------------
const A = {
  // قراءة كل البيانات اللي تحتاجها الصفحات
  async data(c, b, me) {
    const accounts = await q(c, `SELECT u.user_id id, u.full_name name, u.user_type utype, g.campaign_id cid
                                   FROM rd_users u LEFT JOIN rd_guest_profiles g ON g.user_id = u.user_id`);
    const stations = await q(c, `SELECT rest_stop_id id, name, city, highway_name area, latitude lat, longitude lng,
                                        distance_km dkm, occupancy_percentage crowd, is_visible vis, plan_code pcode,
                                        billing_cycle bill, owner_id own_id, commercial_reg cr
                                   FROM rd_rest_stops ORDER BY rest_stop_id`);
    const sv = await q(c, `SELECT ss.rest_stop_id sid, sv.service_name nm
                             FROM rd_rest_stop_services ss JOIN rd_services sv ON sv.service_id = ss.service_id
                            ORDER BY sv.service_id`);
    const types = await q(c, `SELECT bt.booking_type_id id, sv.service_name skey, bt.type_name nm, bt.price
                                FROM rd_booking_types bt JOIN rd_services sv ON sv.service_id = bt.service_id
                               ORDER BY bt.booking_type_id`);
    const bookings = await q(c, `SELECT booking_id bid, booking_code code, rest_stop_id sid, driver_id drv, booking_type_id tid,
                                        total_amount price, people_count people, arrival_time eta,
                                        platform_fee fee, status st, created_at cat
                                   FROM rd_bookings ORDER BY created_at DESC, booking_id DESC`);
    const meals = await q(c, 'SELECT meal_id id, meal_name nm, price FROM rd_meals WHERE is_active = 1 ORDER BY meal_id');
    const malg = await q(c, `SELECT ma.meal_id mid, a.allergen_name nm FROM rd_meal_allergens ma
                               JOIN rd_allergens a ON a.allergen_id = ma.allergen_id ORDER BY a.allergen_id`);
    const orders = await q(c, `SELECT o.order_id dbid, o.order_code code, o.campaign_id by_id, o.rest_stop_id sid, o.meal_id mid,
                                      o.meal_name mname, o.quantity qty, o.total tot, o.status st, o.created_at cat,
                                      (SELECT SUM(t.platform_profit) FROM rd_transactions t WHERE t.order_id = o.order_id) fee
                                 FROM rd_meal_orders o ORDER BY o.created_at DESC, o.order_id DESC`);
    const resp = await q(c, 'SELECT order_id oid, user_id usr, wants_meal w FROM rd_meal_order_responses');
    // review_source: 'SITE' (كُتب في الموقع) أو 'GOOGLE' (من خرائط قوقل). لو العمود مو موجود نعتبرها من الموقع
    let reviews;
    try {
      reviews = await q(c, `SELECT rest_stop_id sid, reviewer_name nm, rating stars, comment_text txt, created_at cat, review_source src
                              FROM rd_reviews ORDER BY created_at DESC`);
    } catch (e) {
      if (!String(e.message).includes('ORA-00904')) throw e;
      reviews = await q(c, `SELECT rest_stop_id sid, reviewer_name nm, rating stars, comment_text txt, created_at cat
                              FROM rd_reviews ORDER BY created_at DESC`);
    }
    const rewards = await q(c, 'SELECT reward_id id, title t, cost_points cost FROM rd_rewards ORDER BY reward_id');
    const payouts = await q(c, 'SELECT payout_id id, payout_code code, rest_stop_id sid, amount amt, status st, created_at cat FROM rd_payouts ORDER BY payout_id');
    const settings = await q(c, 'SELECT setting_key k, setting_value v FROM rd_settings');

    let meRow = null;
    if (me) {
      const r = await q(c, `SELECT u.user_id id, u.full_name name, u.email, u.phone, u.user_type utype,
                                   u.loyalty_points points, u.wallet_balance wallet,
                                   cp.manager_name mgr, cp.license_no lic, g.campaign_id cid, g.latitude lat, g.longitude lng
                              FROM rd_users u
                              LEFT JOIN rd_campaign_profiles cp ON cp.user_id = u.user_id
                              LEFT JOIN rd_guest_profiles g ON g.user_id = u.user_id
                             WHERE u.user_id = :id`, { id: me.id });
      if (r[0]) {
        const x = r[0];
        meRow = { id: x.id, role: ROLE_IN[x.utype], name: x.name, email: x.email || '', phone: x.phone || '',
          points: num(x.points) || 0, wallet: num(x.wallet) || 0, mgr: x.mgr || '', lic: x.lic || '',
          cid: x.cid || null, lat: num(x.lat), lng: num(x.lng) };
      }
    }
    const set = Object.fromEntries(settings.map(s => [s.k, Number(s.v)]));
    return {
      me: meRow,
      accounts: accounts.map(a => ({ id: a.id, role: ROLE_IN[a.utype] || 'user', name: a.name, cid: a.cid || null })),
      stations: stations.map(s => ({ id: s.id, name: s.name, city: s.city || '', area: s.area || '', lat: num(s.lat), lng: num(s.lng),
        dkm: num(s.dkm), load: Math.round(num(s.crowd) || 0), on: Number(s.vis) === 1, plan: s.pcode || 'basic',
        bill: s.bill === 'YEARLY' ? 'yearly' : 'monthly', owner: s.own_id || null, cr: me && s.own_id === me.id ? (s.cr || '') : '',
        sv: sv.filter(x => x.sid === s.id).map(x => x.nm) })),
      types: types.map(t => ({ id: t.id, key: t.skey, name: t.nm, price: num(t.price) })),
      bookings: bookings.map(x => ({ code: x.code || ('B-' + x.bid), sid: x.sid, uid: x.drv || null, tid: x.tid || null,
        price: num(x.price) || 0, people: num(x.people) || 1, eta: x.eta || '—',
        fee: num(x.fee), at: x.cat, cancelled: x.st === 'cancelled' })),
      meals: meals.map(m => ({ id: m.id, n: m.nm, p: num(m.price), al: malg.filter(a => a.mid === m.id).map(a => a.nm) })),
      orders: orders.map(o => ({ dbid: o.dbid, code: o.code, by: o.by_id, sid: o.sid, mid: o.mid, mname: o.mname,
        q: num(o.qty), tot: num(o.tot), s: Math.max(0, ORDER_STATUS.indexOf(o.st)), at: o.cat, fee: num(o.fee),
        yes: resp.filter(r => r.oid === o.dbid && Number(r.w) === 1).map(r => r.usr),
        no: resp.filter(r => r.oid === o.dbid && Number(r.w) === 0).map(r => r.usr) })),
      reviews: reviews.map(r => ({ sid: r.sid, name: r.nm, stars: num(r.stars), text: r.txt || '', at: r.cat, src: String(r.src || '').toUpperCase() === 'GOOGLE' ? 'google' : 'site' })),
      rewards: rewards.map(r => ({ id: r.id, t: r.t, c: num(r.cost) })),
      payouts: payouts.map(p => ({ id: p.id, code: p.code, sid: p.sid, amt: num(p.amt), paid: p.st === 'PAID', at: p.cat })),
      settings: { comm: set.BOOKING_COMMISSION_PCT ?? 8, mcomm: set.MEAL_COMMISSION_PCT ?? 10 },
    };
  },

  // تسجيل الدخول: fn_login
  async login(c, b) {
    const email = String(b.email || '').trim().toLowerCase();
    const r = await run(c, 'BEGIN :id := fn_login(:e, :p); END;', { id: OUT_NUM(), e: email, p: String(b.pass || '') });
    const id = r.outBinds.id;
    if (!id) throw new AppError('البريد الإلكتروني أو كلمة المرور غير صحيحة', 401);
    const u = (await q(c, 'SELECT user_type utype FROM rd_users WHERE user_id = :id', { id }))[0];
    const role = ROLE_IN[u.utype] || 'user';   // نوع الحساب يُعرف تلقائيًا من القاعدة
    return { token: sign(id), id, role };
  },

  // إنشاء حساب: sp_register_user + بيانات إضافية حسب نوع الحساب
  async signup(c, b) {
    const type = ROLE_OUT[b.role];
    if (!type) throw new AppError('نوع الحساب غير صحيح');
    const name = String(b.name || '').trim(), email = String(b.email || '').trim().toLowerCase();
    if (!name || !email) throw new AppError('أكمل الاسم والبريد الإلكتروني');
    if (String(b.pass || '').length < 4) throw new AppError('كلمة المرور لازم تكون 4 أحرف على الأقل');
    if (b.role === 'owner') {
      const s = (await q(c, 'SELECT owner_id own_id FROM rd_rest_stops WHERE rest_stop_id = :s', { s: Number(b.sid) }))[0];
      if (!s) throw new AppError('اختر محطتك');
      if (s.own_id) throw new AppError('هذه المحطة لها حساب مسجّل من قبل');
    }
    const r = await run(c, 'BEGIN sp_register_user(:t, :n, :e, :ph, :p, :id); END;',
      { t: type, n: name, e: email, ph: String(b.phone || '').trim() || null, p: String(b.pass), id: OUT_NUM() });
    const id = r.outBinds.id;
    if (b.role === 'campaign')
      await run(c, 'UPDATE rd_campaign_profiles SET manager_name = :m, license_no = :l WHERE user_id = :id',
        { m: String(b.mgr || '').trim() || null, l: String(b.lic || '').trim() || null, id });
    if (b.role === 'user') {
      await run(c, 'UPDATE rd_guest_profiles SET campaign_id = :cid, latitude = 21.4225, longitude = 39.8262 WHERE user_id = :id',
        { cid: Number(b.cid) || null, id });
    }
    if (b.role === 'owner') {
      await run(c, 'UPDATE rd_rest_stops SET owner_id = :id, commercial_reg = :cr WHERE rest_stop_id = :s AND owner_id IS NULL',
        { id, cr: String(b.cr || '').trim() || null, s: Number(b.sid) });
      await run(c, 'UPDATE rd_users SET stations_count = 1 WHERE user_id = :id', { id });
    }
    return { token: sign(id), id };
  },

  // حجز: sp_confirm_booking (+50 نقطة ومعاملة مالية)
  async book(c, b, me) {
    need(me, 'user');
    const people = int(b.people, 'عدد الأفراد');
    const r = await run(c, 'BEGIN sp_confirm_booking(:u, :s, :t, :a, :p, :code); END;',
      { u: me.id, s: Number(b.sid), t: Number(b.tid), a: String(b.eta || 'الآن').slice(0, 30), p: people, code: OUT_STR() });
    const code = r.outBinds.code;
    if (b.arrival) {
      try { await run(c, 'UPDATE rd_bookings SET expected_arrival = :t WHERE booking_code = :c', { t: new Date(b.arrival), c: code }); }
      catch (e) { /* العمود expected_arrival اختياري */ }
    }
    return { code };
  },

  async editBooking(c, b, me) {
    const bk = await bookingFor(c, b.code, me);
    const people = int(b.people, 'عدد الأفراد');
    if (b.tid && Number(b.tid) !== Number(bk.tid)) {
      const t = (await q(c, `SELECT bt.price FROM rd_booking_types bt
                               JOIN rd_rest_stop_services ss ON ss.service_id = bt.service_id
                              WHERE bt.booking_type_id = :t AND ss.rest_stop_id = :s`, { t: Number(b.tid), s: bk.sid }))[0];
      if (!t) throw new AppError('هذه الخدمة غير متوفرة في المحطة');
      const price = Number(t.price), pct = await setting(c, 'BOOKING_COMMISSION_PCT'), fee = Math.round(price * pct) / 100;
      await run(c, `UPDATE rd_bookings SET booking_type_id = :t, total_amount = :p, platform_fee = :f, net_owner_amount = :n
                     WHERE booking_id = :id`, { t: Number(b.tid), p: price, f: fee, n: price - fee, id: bk.bid });
      await run(c, `UPDATE rd_transactions SET total_amount = :p, platform_percentage = :pct, platform_profit = :f, owner_payout = :n
                     WHERE booking_id = :id`, { p: price, pct, f: fee, n: price - fee, id: bk.bid });
    }
    await run(c, 'BEGIN sp_update_booking(:c, :p); END;', { c: bk.code, p: people });
  },

  async delBooking(c, b, me) {
    const bk = await bookingFor(c, b.code, me);
    // الحجز ما يُمسح نهائيًا: يصير «ملغي» ويختفي من القوائم، ويُحسب في خسائر الإلغاء في صفحة المالية
    await run(c, 'DELETE FROM rd_transactions WHERE booking_id = :id', { id: bk.bid });
    await run(c, "UPDATE rd_bookings SET status = 'cancelled' WHERE booking_id = :id", { id: bk.bid });
  },

  // طلب وجبة: صاحب الحملة من المحفظة (sp_place_meal_order)، والمستخدم لنفسه والدفع عند الاستلام
  async order(c, b, me) {
    need(me, 'user', 'campaign');
    const qty = int(b.q, 'العدد'), sid = Number(b.sid), mid = Number(b.mid);
    if (me.role === 'campaign') {
      const r = await run(c, 'BEGIN sp_place_meal_order(:c, :s, :m, :q, :code); END;', { c: me.id, s: sid, m: mid, q: qty, code: OUT_STR() });
      return { code: r.outBinds.code };
    }
    const has = (await q(c, `SELECT COUNT(*) n FROM rd_rest_stop_services ss JOIN rd_services sv ON sv.service_id = ss.service_id
                              WHERE ss.rest_stop_id = :s AND sv.service_name IN ('مطعم', 'مطاعم')`, { s: sid }))[0];
    if (!Number(has.n)) throw new AppError('هذه المحطة لا يوجد فيها مطعم');
    const meal = (await q(c, 'SELECT price, meal_name nm FROM rd_meals WHERE meal_id = :m AND is_active = 1', { m: mid }))[0];
    if (!meal) throw new AppError('الوجبة غير متوفرة');
    const total = Number(meal.price) * qty, code = rand('O');
    const ins = await run(c, `INSERT INTO rd_meal_orders (order_code, campaign_id, rest_stop_id, meal_id, meal_name, quantity, total, status)
                              VALUES (:code, :u, :s, :m, :nm, :q, :tot, 'PAID') RETURNING order_id INTO :oid`,
      { code, u: me.id, s: sid, m: mid, nm: meal.nm, q: qty, tot: total, oid: OUT_NUM() });
    const st = (await q(c, 'SELECT owner_id own_id FROM rd_rest_stops WHERE rest_stop_id = :s', { s: sid }))[0];
    const pct = await setting(c, 'MEAL_COMMISSION_PCT'), fee = Math.round(total * pct) / 100;
    await run(c, `INSERT INTO rd_transactions (order_id, campaign_owner_id, rest_stop_owner_id, total_amount,
                                              platform_percentage, platform_profit, owner_payout, transaction_type)
                  VALUES (:o, :u, :own, :tot, :pct, :fee, :net, 'MEAL')`,
      { o: ins.outBinds.oid[0], u: me.id, own: st ? st.own_id : null, tot: total, pct, fee, net: total - fee });
    return { code };
  },

  async editOrder(c, b, me) {
    const o = await orderFor(c, b.code, me);
    const qty = int(b.q, 'العدد');
    if (b.mid && Number(b.mid) !== Number(o.mid)) {
      const m = (await q(c, 'SELECT meal_name nm FROM rd_meals WHERE meal_id = :m AND is_active = 1', { m: Number(b.mid) }))[0];
      if (!m) throw new AppError('الوجبة غير متوفرة');
      await run(c, 'UPDATE rd_meal_orders SET meal_id = :m, meal_name = :nm WHERE order_id = :id', { m: Number(b.mid), nm: m.nm, id: o.dbid });
    }
    await run(c, 'BEGIN sp_update_meal_order(:c, :q); END;', { c: o.code, q: qty });
  },

  async delOrder(c, b, me) {
    const o = await orderFor(c, b.code, me);
    await run(c, 'DELETE FROM rd_transactions WHERE order_id = :id', { id: o.dbid });
    await run(c, 'BEGIN sp_delete_meal_order(:c); END;', { c: o.code });
  },

  // الضيف يختار يبي وجبة الحملة أو لا: sp_respond_meal_order
  async want(c, b, me) {
    need(me, 'user');
    await run(c, 'BEGIN sp_respond_meal_order(:o, :u, :w); END;', { o: Number(b.oid), u: me.id, w: b.yes ? 1 : 0 });
  },

  // تقييم: sp_add_review (+10 نقاط)
  async review(c, b, me) {
    need(me);
    const u = (await q(c, 'SELECT full_name nm FROM rd_users WHERE user_id = :id', { id: me.id }))[0];
    const stars = Number(b.stars);
    if (!(stars >= 1 && stars <= 5)) throw new AppError('اختر التقييم من 1 إلى 5');
    await run(c, 'BEGIN sp_add_review(:u, :s, :n, :r, :t); END;',
      { u: me.id, s: Number(b.sid), n: u ? u.nm : null, r: stars, t: String(b.text || '').trim() });
  },

  // استبدال النقاط: sp_redeem_reward
  async redeem(c, b, me) {
    need(me, 'user');
    const r = await run(c, 'BEGIN sp_redeem_reward(:u, :r, :code); END;', { u: me.id, r: Number(b.rid), code: OUT_STR() });
    return { code: r.outBinds.code };
  },

  // الإدارة
  async advance(c, b, me) { need(me, 'admin'); await run(c, 'BEGIN sp_advance_order(:o); END;', { o: Number(b.oid) }); },
  async payout(c, b, me) { need(me, 'admin'); await run(c, 'BEGIN sp_approve_payout(:p); END;', { p: Number(b.pid) }); },
  async toggle(c, b, me) {
    need(me, 'admin');
    await run(c, 'UPDATE rd_rest_stops SET is_visible = 1 - is_visible WHERE rest_stop_id = :s', { s: Number(b.sid) });
  },
  async crowd(c, b, me) {
    need(me, 'admin', 'owner');
    if (me.role === 'owner') {
      const s = (await q(c, 'SELECT owner_id own_id FROM rd_rest_stops WHERE rest_stop_id = :s', { s: Number(b.sid) }))[0];
      if (!s || Number(s.own_id) !== Number(me.id)) throw new AppError('هذه العملية غير مسموحة لحسابك', 403);
    }
    const v = Math.max(0, Math.min(100, Number(b.value) || 0));
    await run(c, `UPDATE rd_rest_stops SET occupancy_percentage = :v,
                         congestion_level = CASE WHEN :v < 40 THEN 'LOW' WHEN :v < 75 THEN 'MEDIUM' ELSE 'HIGH' END
                   WHERE rest_stop_id = :s`, { v, s: Number(b.sid) });
  },
  async comm(c, b, me) {
    need(me, 'admin');
    const clamp = v => Math.max(0, Math.min(50, Number(v) || 0));
    await run(c, "UPDATE rd_settings SET setting_value = :v WHERE setting_key = 'BOOKING_COMMISSION_PCT'", { v: clamp(b.b) });
    await run(c, "UPDATE rd_settings SET setting_value = :v WHERE setting_key = 'MEAL_COMMISSION_PCT'", { v: clamp(b.m) });
  },

  // صاحب المحطة يغيّر باقته
  async subscribe(c, b, me) {
    need(me, 'owner');
    if (!['basic', 'plus', 'gold'].includes(b.plan)) throw new AppError('الباقة غير صحيحة');
    const r = await run(c, 'UPDATE rd_rest_stops SET plan_code = :p, billing_cycle = :b WHERE owner_id = :id',
      { p: b.plan, b: b.bill === 'yearly' ? 'YEARLY' : 'MONTHLY', id: me.id });
    if (!r.rowsAffected) throw new AppError('ما فيه محطة مربوطة بحسابك');
  },

  // تعديل الملف الشخصي
  async profile(c, b, me) {
    need(me);
    const name = String(b.name || '').trim(), email = String(b.email || '').trim().toLowerCase();
    if (!name || !email) throw new AppError('أكمل الاسم والبريد الإلكتروني');
    await run(c, 'UPDATE rd_users SET full_name = :n, email = :e, phone = :p WHERE user_id = :id',
      { n: name, e: email, p: String(b.phone || '').trim() || null, id: me.id });
    if (me.role === 'campaign')
      await run(c, `MERGE INTO rd_campaign_profiles t USING (SELECT :id AS id FROM dual) s ON (t.user_id = s.id)
                    WHEN MATCHED THEN UPDATE SET t.manager_name = :m, t.license_no = :l
                    WHEN NOT MATCHED THEN INSERT (user_id, manager_name, license_no) VALUES (s.id, :m, :l)`,
        { id: me.id, m: String(b.mgr || '').trim() || null, l: String(b.lic || '').trim() || null });
    if (me.role === 'owner')
      await run(c, 'UPDATE rd_rest_stops SET commercial_reg = :cr WHERE owner_id = :id', { cr: String(b.cr || '').trim() || null, id: me.id });
    if (me.role === 'user')
      await run(c, `MERGE INTO rd_guest_profiles t USING (SELECT :id AS id FROM dual) s ON (t.user_id = s.id)
                    WHEN MATCHED THEN UPDATE SET t.campaign_id = :cid
                    WHEN NOT MATCHED THEN INSERT (user_id, campaign_id) VALUES (s.id, :cid)`,
        { id: me.id, cid: Number(b.cid) || null });
  },

  // موقع المستخدم الحالي (لحساب وقت الوصول)
  async loc(c, b, me) {
    need(me, 'user');
    await run(c, `MERGE INTO rd_guest_profiles t USING (SELECT :id AS id FROM dual) s ON (t.user_id = s.id)
                  WHEN MATCHED THEN UPDATE SET t.latitude = :lat, t.longitude = :lng
                  WHEN NOT MATCHED THEN INSERT (user_id, latitude, longitude) VALUES (s.id, :lat, :lng)`,
      { id: me.id, lat: Number(b.lat), lng: Number(b.lng) });
  },
};

// صاحب الحجز، أو صاحب المحطة، أو المدير
async function bookingFor(c, code, me) {
  need(me);
  const bk = (await q(c, `SELECT b.booking_id bid, b.booking_code code, b.driver_id drv, b.rest_stop_id sid, b.booking_type_id tid, s.owner_id own_id
                            FROM rd_bookings b JOIN rd_rest_stops s ON s.rest_stop_id = b.rest_stop_id
                           WHERE b.booking_code = :c OR ('B-' || b.booking_id) = :c`, { c: String(code || '') }))[0];
  if (!bk) throw new AppError('الحجز غير موجود', 404);
  if (!(me.role === 'admin' || bk.drv === me.id || (me.role === 'owner' && bk.own_id === me.id)))
    throw new AppError('هذا الحجز مو تابع لحسابك', 403);
  if (!bk.code) {  // حجوزات قديمة بدون رقم: نعطيها رقم عشان تشتغل معها الإجراءات
    bk.code = 'B-' + bk.bid;
    await run(c, 'UPDATE rd_bookings SET booking_code = :c WHERE booking_id = :id', { c: bk.code, id: bk.bid });
  }
  return bk;
}
// صاحب الطلب أو المدير
async function orderFor(c, code, me) {
  need(me);
  const o = (await q(c, 'SELECT order_id dbid, order_code code, campaign_id by_id, meal_id mid, status st FROM rd_meal_orders WHERE order_code = :c', { c: String(code || '') }))[0];
  if (!o) throw new AppError('الطلب غير موجود', 404);
  if (!(me.role === 'admin' || o.by_id === me.id)) throw new AppError('هذا الطلب مو تابع لحسابك', 403);
  if (o.st === 'DELIVERED') throw new AppError('لا يمكن تعديل أو حذف طلب تم تسليمه');
  return o;
}

// ---------------------------------------------------------------------
export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'استخدم POST' }, 405);
  let body;
  try { body = await req.json(); } catch { return json({ error: 'طلب غير صالح' }, 400); }
  const fn = A[body && body.action];
  if (!fn) return json({ error: 'عملية غير معروفة' }, 400);
  if (!process.env.FREESQL_USER || !process.env.FREESQL_PASSWORD || !process.env.FREESQL_CONNECT_STRING)
    return json({ error: 'بيانات الاتصال بـ FreeSQL غير مضافة في متغيرات البيئة في Netlify' }, 500);

  let c;
  try {
    c = await oracledb.getConnection({
      user: process.env.FREESQL_USER,
      password: process.env.FREESQL_PASSWORD,
      connectString: process.env.FREESQL_CONNECT_STRING,
    });
    const uid = verify(body.token);
    let me = null;
    if (uid) {
      const r = (await q(c, 'SELECT user_id id, user_type utype FROM rd_users WHERE user_id = :id', { id: uid }))[0];
      if (r) me = { id: r.id, role: ROLE_IN[r.utype] || 'user' };
    }
    const out = await fn(c, body, me);
    await c.commit();
    return json(out || { ok: true });
  } catch (e) {
    console.error(e);
    const msg = e instanceof AppError ? e.message : oraMsg(e);
    return json({ error: msg || 'تعذّر تنفيذ العملية على قاعدة البيانات', detail: msg ? undefined : String(e && e.message || e).slice(0, 300) },
      e instanceof AppError ? e.status : (msg ? 400 : 500));
  } finally {
    if (c) { try { await c.close(); } catch { /* تجاهل */ } }
  }
};
