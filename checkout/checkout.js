// THE SACRED ABSURD checkout Worker (Cloudflare Workers, module syntax). Sibling of WHITE Theory's wt-checkout.
// POST /checkout  { items: [{tag, ml, q}], pay: 'card' | 'pp' }  ->  { url }  (Stripe Checkout page)
// Prices come only from the site's own /api/catalog.json, never from the browser.
// Secret STRIPE_SECRET_KEY is set by the owner in Cloudflare (Settings > Variables and Secrets). Never commit it.

const ALLOWED = ['https://sacredabsurd.com', 'https://www.sacredabsurd.com'];

function cors(origin) {
  const ok = ALLOWED.includes(origin) ? origin : ALLOWED[0];
  return { 'Access-Control-Allow-Origin': ok, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
           'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin' };
}
function json(body, status, origin) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors(origin) } });
}

// Stripe wants application/x-www-form-urlencoded with bracket keys.
function form(obj, prefix, out) {
  out = out || [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') form(v, key, out);
    else out.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(v)));
  }
  return out.join('&');
}

async function catalog(site) {
  const r = await fetch(site + '/api/catalog.json', { cf: { cacheTtl: 300, cacheEverything: true } });
  if (!r.ok) throw new Error('catalog ' + r.status);
  return r.json();
}

// Same rules as the site cart (js/site.js lineTotal): 100 ml 15% off, free 15 ml per 50/100 ml, card +3% min 500.
// Cart total = Math.round(sum of line totals), so the discount is taken as subtotal minus that rounded total.
function price(cat, items, pay) {
  if (!Array.isArray(items) || !items.length || items.length > 60) throw new Error('bag');
  const lines = [];
  let sub = 0, offRaw = 0, free = 0;
  for (const x of items) {
    const q = x.q | 0;
    if (q < 1 || q > 20) throw new Error('qty');
    const name = cat.scents[x.tag];
    if (!name) throw new Error('item ' + x.tag);
    const row = cat.pricing.find(p => p[0] === Number(x.ml));
    if (!row) throw new Error('size ' + x.tag);
    const amt = row[1] * q;
    const off = row[0] === 100 ? amt * cat.off100 : 0;
    sub += amt; offRaw += off;
    if (row[0] === 50 || row[0] === 100) free += q;
    lines.push({ tag: x.tag, name, ml: row[0], q, unit: row[1], amt, off });
  }
  const total = Math.round(sub - offRaw), off = sub - total;
  const card = pay === 'card';
  if (card && total < cat.cardMin) throw new Error('min');
  const fee = card ? Math.round(total * cat.cardFee) : 0;

  // The 15% is folded into the 100 ml lines so the Stripe total matches the cart to the baht.
  const li = [];
  let offLeft = off;
  const hundreds = lines.filter(l => l.off);
  lines.forEach(l => {
    if (!l.off) { li.push({ name: `${l.name} (${l.tag}) ${l.ml} ml`, unit: l.unit, q: l.q }); return; }
    const last = l === hundreds[hundreds.length - 1];
    const d = last ? offLeft : Math.round(l.off);
    offLeft -= d;
    li.push({ name: `${l.name} (${l.tag}) 100 ml x${l.q} (ลด 15%)`, unit: l.amt - d, q: 1 });
  });
  if (fee) li.push({ name: 'ค่าธรรมเนียมชำระด้วยบัตร 3%', unit: fee, q: 1 });
  const check = li.reduce((a, l) => a + l.unit * l.q, 0);
  if (check !== total + fee) throw new Error('sum');
  return { li, sub, off, total, fee, free, lines };
}

function summary(p) {
  const t = p.lines.map(l => `${l.tag} ${l.name} ${l.ml}ml x${l.q}`);
  if (p.free) t.push(`แถม 15 ml x${p.free}`);
  return t.join(' | ');
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(origin) });
    const url = new URL(req.url);
    if (req.method !== 'POST' || url.pathname !== '/checkout') return json({ error: 'not found' }, 404, origin);
    if (!ALLOWED.includes(origin)) return json({ error: 'origin' }, 403, origin);
    if (!env.STRIPE_SECRET_KEY) return json({ error: 'not configured' }, 503, origin);
    const site = env.SITE || ALLOWED[0];
    let body, p;
    try { body = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400, origin); }
    try { p = price(await catalog(site), body.items, body.pay); }
    catch (e) { return json({ error: 'bag', detail: String(e.message || e) }, 400, origin); }

    const s = summary(p);
    const meta = { site: 'sacredabsurd.com' };
    for (let i = 0; i * 480 < s.length && i < 10; i++) meta['order_' + (i + 1)] = s.slice(i * 480, (i + 1) * 480);
    meta.pay = body.pay === 'card' ? 'card' : 'promptpay';
    const params = {
      mode: 'payment',
      locale: 'th',
      currency: 'thb',
      allowed_payment_method_types: [body.pay === 'card' ? 'card' : 'promptpay'],
      success_url: site + '/fragrances.html?paid={CHECKOUT_SESSION_ID}',
      cancel_url: site + '/fragrances.html',
      shipping_address_collection: { allowed_countries: ['TH'] },
      phone_number_collection: { enabled: true },
      billing_address_collection: 'auto',
      metadata: meta,
      payment_intent_data: { description: 'THE SACRED ABSURD web order', metadata: meta },
      custom_text: { submit: { message: (p.free ? `แถม 15 ml x${p.free} · ` : '') + 'ส่งฟรีในไทย พร้อมของที่ระลึกและตัวอย่าง 2 ml 2 กลิ่น' } },
      line_items: p.li.map(l => ({
        quantity: l.q,
        price_data: { currency: 'thb', unit_amount: l.unit * 100, product_data: { name: l.name } },
      })),
    };
    const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form(params),
    });
    const out = await r.json();
    if (!r.ok) return json({ error: 'stripe', detail: (out.error && out.error.message) || r.status }, 502, origin);
    return json({ url: out.url }, 200, origin);
  },
};
