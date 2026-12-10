/**
 * MT Truck & Trailer Repair — QuickBooks Online connector (Cloudflare Worker)
 * Worker name on Cloudflare: qbo-invoice-worker
 *
 * Paste this whole file into the worker's code editor and Deploy.
 * IMPORTANT (Cloudflare dashboard quirk): a deploy from the code editor can drop
 * the worker's bindings. Right after deploying, open Bindings and make sure
 * QBO_KV, QBO_CLIENT_ID, QBO_CLIENT_SECRET and APP_SHARED_SECRET are still there
 * (re-save them if not), then open /qbo/status to confirm "connected": true.
 *
 * ROUTES
 *   GET  /qbo/status                 Am I connected? (+ worker version)
 *   GET  /qbo/connect?key=<secret>   One-time: link a QuickBooks company (key = APP_SHARED_SECRET)
 *   GET  /qbo/callback               Intuit redirects here; tokens + realmId saved to KV
 *   POST /qbo/sync-invoice           Create or update an invoice (+ customer + payments)
 *   POST /qbo/sync-customer          Create or update a customer
 *   POST /qbo/sync-expense           Record a shop expense (Purchase)
 *   POST /qbo/sync-estimate          Create or update an estimate/quote (no payments)
 *   POST /qbo/sync-part              Create or update a part as a QuickBooks Item
 *                                     (Inventory type with qty on hand when the QuickBooks
 *                                     plan supports it, otherwise falls back to NonInventory)
 *   POST /qbo/send-invoice           Old June route (create + email with Pay Now) — kept
 *   All POST routes need header  X-App-Secret: <APP_SHARED_SECRET>
 *
 * BINDINGS
 *   KV:       QBO_KV
 *   Secrets:  QBO_CLIENT_ID, QBO_CLIENT_SECRET, APP_SHARED_SECRET (plain text or Secrets Store)
 *   Vars:     QBO_ENV ("sandbox" | "production"), QBO_REDIRECT_URI, ALLOWED_ORIGIN
 *   Optional: QBO_EXPENSE_FROM_ACCOUNT  name of the bank/card account expenses are paid from
 *             (default: first Bank account in QuickBooks)
 *
 * What gets created in QuickBooks automatically (once, then reused):
 *   Service items:  Labor, Parts, Fees, Shop Supplies, Sales Tax (from app)
 *   Accounts:       "Sales Tax Collected (from app)" (liability, for the tax line)
 *                   an Expense account per expense category the app uses, if missing
 *                   "Inventory Asset" / "Cost of Goods Sold", for parts sent as inventory
 *   The app already calculates tax, so tax goes in as its own line and every other
 *   line is marked non-taxable — QuickBooks never re-figures the tax.
 */

const WORKER_VERSION = "2026-12-09";
const MINOR_VERSION = "73";
const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const AUTHORIZE_URL = "https://appcenter.intuit.com/connect/oauth2";
const SCOPE = "com.intuit.quickbooks.accounting";
const KV_KEY = "qbo_tokens";

// ---- small helpers -------------------------------------------------------

// A binding can be a plain string OR a Secrets Store object (needs .get()).
async function secret(v) {
  if (v == null) return v;
  if (typeof v === "string") return v;
  if (typeof v.get === "function") return await v.get();
  return String(v);
}

function apiBase(env) {
  return env.QBO_ENV === "production"
    ? "https://quickbooks.api.intuit.com"
    : "https://sandbox-quickbooks.api.intuit.com";
}

function corsHeaders(env) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-App-Secret",
    "Access-Control-Max-Age": "86400",
  };
}

function json(data, status, env) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { "Content-Type": "application/json", ...corsHeaders(env) },
  });
}

// QuickBooks query language escapes an apostrophe with a backslash.
function q(s) {
  return String(s == null ? "" : s).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function money(n) {
  const v = Number(n);
  return isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function clip(s, n) {
  s = String(s == null ? "" : s).trim();
  return s.length > n ? s.slice(0, n) : s;
}

// Accepts "2026-12-08", "12/8/2026" or "12/8/26"; returns YYYY-MM-DD or undefined.
function qbDate(s) {
  if (!s) return undefined;
  s = String(s).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) {
    const y = m[3].length === 2 ? "20" + m[3] : m[3];
    return `${y}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  }
  return undefined;
}

// ---- tokens (KV) ---------------------------------------------------------

async function getStored(env) {
  const raw = await env.QBO_KV.get(KV_KEY);
  return raw ? JSON.parse(raw) : null;
}

async function putStored(env, patch) {
  const next = { ...((await getStored(env)) || {}), ...patch };
  await env.QBO_KV.put(KV_KEY, JSON.stringify(next));
  return next;
}

async function exchangeToken(env, params) {
  const clientId = await secret(env.QBO_CLIENT_ID);
  const clientSecret = await secret(env.QBO_CLIENT_SECRET);
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams(params),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`QuickBooks login failed (${res.status}): ${JSON.stringify(body)}`);
  return body;
}

async function getAccessToken(env, force) {
  const stored = await getStored(env);
  if (!stored || !stored.refresh_token || !stored.realmId) {
    const e = new Error("QuickBooks is not connected. Open /qbo/connect on the worker.");
    e.status = 409;
    throw e;
  }
  const now = Date.now();
  if (!force && stored.access_token && stored.access_expires_at && stored.access_expires_at - 60000 > now) {
    return { accessToken: stored.access_token, realmId: stored.realmId };
  }
  const tok = await exchangeToken(env, { grant_type: "refresh_token", refresh_token: stored.refresh_token });
  const saved = await putStored(env, {
    access_token: tok.access_token,
    refresh_token: tok.refresh_token || stored.refresh_token,
    access_expires_at: now + (tok.expires_in || 3600) * 1000,
  });
  return { accessToken: saved.access_token, realmId: saved.realmId };
}

// ---- QuickBooks API ------------------------------------------------------

class QBError extends Error {
  constructor(msg, status, fault) {
    super(msg);
    this.status = status;
    this.fault = fault;
  }
  get code() {
    const e = this.fault && this.fault.Error && this.fault.Error[0];
    return e ? String(e.code) : "";
  }
}

function makeApi(env) {
  let tok = null;
  async function call(method, path, body, retried) {
    if (!tok) tok = await getAccessToken(env);
    const url = `${apiBase(env)}/v3/company/${tok.realmId}${path}${path.includes("?") ? "&" : "?"}minorversion=${MINOR_VERSION}`;
    const headers = { Authorization: `Bearer ${tok.accessToken}`, Accept: "application/json" };
    let payload;
    if (body != null) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(url, { method, headers, body: payload });
    if (res.status === 401 && !retried) {
      tok = await getAccessToken(env, true);
      return call(method, path, body, true);
    }
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { raw: text }; }
    if (!res.ok || data.Fault) {
      const f = data.Fault || null;
      const first = f && f.Error && f.Error[0];
      const msg = first ? `${first.Message}${first.Detail && first.Detail !== first.Message ? " - " + first.Detail : ""}` : text.slice(0, 300);
      throw new QBError(`QuickBooks: ${msg}`, res.status, f);
    }
    return data;
  }
  async function query(sql) {
    const r = await call("GET", `/query?query=${encodeURIComponent(sql)}`);
    return r.QueryResponse || {};
  }
  return { call, query };
}

// ---- lookups that get created once and reused ------------------------------

async function kvJSON(env, key) {
  const v = await env.QBO_KV.get(key);
  return v ? JSON.parse(v) : null;
}

async function findAccount(api, name, types) {
  const r = await api.query(`select * from Account where Name = '${q(name)}'`);
  const hit = (r.Account || []).find((a) => !types || types.indexOf(a.AccountType) !== -1);
  return hit || null;
}

async function firstAccountOfType(api, type) {
  const r = await api.query(`select * from Account where AccountType = '${q(type)}' maxresults 1`);
  return (r.Account || [])[0] || null;
}

async function ensureAccount(env, api, name, type, subType) {
  const ck = `acct:${type}:${name.toLowerCase()}`;
  const cached = await kvJSON(env, ck);
  if (cached) return cached;
  let a = await findAccount(api, name, [type]);
  if (!a) {
    const body = { Name: clip(name, 100), AccountType: type };
    if (subType) body.AccountSubType = subType;
    a = (await api.call("POST", "/account", body)).Account;
  }
  const out = { id: a.Id, name: a.Name };
  await env.QBO_KV.put(ck, JSON.stringify(out));
  return out;
}

async function incomeAccount(env, api) {
  const ck = "acct:income-default";
  const cached = await kvJSON(env, ck);
  if (cached) return cached;
  let a =
    (await findAccount(api, "Services", ["Income"])) ||
    (await findAccount(api, "Sales of Product Income", ["Income"])) ||
    (await firstAccountOfType(api, "Income"));
  if (!a) a = (await api.call("POST", "/account", { Name: "Repair Income", AccountType: "Income" })).Account;
  const out = { id: a.Id, name: a.Name };
  await env.QBO_KV.put(ck, JSON.stringify(out));
  return out;
}

// itemKey: labor | part | fee | supplies | tax
const ITEM_NAMES = { labor: "Labor", part: "Parts", fee: "Fees", supplies: "Shop Supplies", tax: "Sales Tax (from app)" };

async function ensureItem(env, api, itemKey) {
  const name = ITEM_NAMES[itemKey] || ITEM_NAMES.part;
  const ck = `item:${name.toLowerCase()}`;
  const cached = await kvJSON(env, ck);
  if (cached) return cached;
  const r = await api.query(`select * from Item where Name = '${q(name)}'`);
  let item = (r.Item || [])[0];
  if (!item) {
    let acct;
    if (itemKey === "tax") {
      acct = await ensureAccount(env, api, "Sales Tax Collected (from app)", "Other Current Liability", "OtherCurrentLiabilities");
    } else {
      acct = await incomeAccount(env, api);
    }
    item = (await api.call("POST", "/item", { Name: name, Type: "Service", IncomeAccountRef: { value: String(acct.id) } })).Item;
  }
  const out = { id: item.Id, name: item.Name };
  await env.QBO_KV.put(ck, JSON.stringify(out));
  return out;
}

// ---- customers -------------------------------------------------------------

async function syncCustomer(env, api, c) {
  const name = clip(c && c.name, 100);
  if (!name) throw new Error("Customer name is missing");
  const ck = `cust:${name.toLowerCase()}`;
  let id = await env.QBO_KV.get(ck);
  let cust = null;
  if (id) {
    const r = await api.query(`select * from Customer where Id = '${q(id)}'`);
    cust = (r.Customer || [])[0] || null;
  }
  if (!cust) {
    const r = await api.query(`select * from Customer where DisplayName = '${q(name)}' and Active in (true, false)`);
    cust = (r.Customer || [])[0] || null;
  }
  const want = {};
  if (c.email) want.PrimaryEmailAddr = { Address: clip(c.email, 100) };
  if (c.phone) want.PrimaryPhone = { FreeFormNumber: clip(c.phone, 30) };
  if (c.company) want.CompanyName = clip(c.company, 100);
  if (c.address) want.BillAddr = { Line1: clip(c.address, 500) };

  if (cust) {
    const patch = {};
    if (cust.Active === false) patch.Active = true;
    if (want.PrimaryEmailAddr && (!cust.PrimaryEmailAddr || cust.PrimaryEmailAddr.Address !== want.PrimaryEmailAddr.Address)) patch.PrimaryEmailAddr = want.PrimaryEmailAddr;
    if (want.PrimaryPhone && (!cust.PrimaryPhone || cust.PrimaryPhone.FreeFormNumber !== want.PrimaryPhone.FreeFormNumber)) patch.PrimaryPhone = want.PrimaryPhone;
    if (want.CompanyName && cust.CompanyName !== want.CompanyName) patch.CompanyName = want.CompanyName;
    if (want.BillAddr && !cust.BillAddr) patch.BillAddr = want.BillAddr;
    if (Object.keys(patch).length) {
      cust = (await api.call("POST", "/customer", { Id: cust.Id, SyncToken: cust.SyncToken, sparse: true, ...patch })).Customer;
    }
  } else {
    const body = { DisplayName: name, ...want };
    try {
      cust = (await api.call("POST", "/customer", body)).Customer;
    } catch (e) {
      // Name already used by a vendor or employee in QuickBooks — add a tag.
      if (e.code === "6240") {
        body.DisplayName = clip(`${name} (Customer)`, 100);
        const r = await api.query(`select * from Customer where DisplayName = '${q(body.DisplayName)}' and Active in (true, false)`);
        cust = (r.Customer || [])[0] || (await api.call("POST", "/customer", body)).Customer;
      } else throw e;
    }
  }
  await env.QBO_KV.put(ck, String(cust.Id));
  return { id: cust.Id, name: cust.DisplayName };
}

// ---- invoices --------------------------------------------------------------

async function buildInvoiceLines(env, api, inv) {
  const out = [];
  const nonTax = { value: "NON" };
  for (const l of inv.lines || []) {
    const amount = money(l.amount);
    if (!amount && !l.keepZero) continue;
    const item = await ensureItem(env, api, l.kind);
    let qty = Number(l.qty) || 1;
    let rate = Number(l.rate);
    if (!isFinite(rate) || Math.abs(money(qty * rate) - amount) > 0.005) {
      qty = 1;
      rate = amount;
    }
    out.push({
      DetailType: "SalesItemLineDetail",
      Amount: amount,
      Description: clip(l.description, 4000),
      SalesItemLineDetail: { ItemRef: { value: String(item.id) }, Qty: qty, UnitPrice: rate, TaxCodeRef: nonTax },
    });
  }
  const addFlat = async (key, amount, desc) => {
    amount = money(amount);
    if (!amount) return;
    const item = await ensureItem(env, api, key);
    out.push({
      DetailType: "SalesItemLineDetail",
      Amount: amount,
      Description: desc,
      SalesItemLineDetail: { ItemRef: { value: String(item.id) }, Qty: 1, UnitPrice: amount, TaxCodeRef: nonTax },
    });
  };
  await addFlat("supplies", inv.supplies, "Shop supplies");
  if (money(inv.discount) > 0) {
    out.push({ DetailType: "DiscountLineDetail", Amount: money(inv.discount), Description: "Discount", DiscountLineDetail: { PercentBased: false } });
  }
  await addFlat("tax", inv.tax, `Sales tax${inv.taxPct ? " (" + inv.taxPct + "%)" : ""}`);
  return out;
}

async function findInvoice(env, api, num) {
  const ck = `inv:${num}`;
  const id = await env.QBO_KV.get(ck);
  if (id) {
    const r = await api.query(`select * from Invoice where Id = '${q(id)}'`);
    const hit = (r.Invoice || [])[0];
    if (hit) return hit;
  }
  const r = await api.query(`select * from Invoice where DocNumber = '${q(num)}'`);
  return (r.Invoice || [])[0] || null;
}

async function syncPayments(env, api, qbInvoice, customerId, payments) {
  const results = [];
  for (const p of payments || []) {
    const amount = money(p.amount);
    if (!p.key || amount <= 0) continue;
    const ck = `pay:${qbInvoice.Id}:${p.key}`;
    const existing = await env.QBO_KV.get(ck);
    if (existing) {
      results.push({ key: p.key, id: existing, already: true });
      continue;
    }
    const body = {
      CustomerRef: { value: String(customerId) },
      TotalAmt: amount,
      Line: [{ Amount: amount, LinkedTxn: [{ TxnId: String(qbInvoice.Id), TxnType: "Invoice" }] }],
      PrivateNote: clip(`From shop app - ${p.method || "payment"}${p.note ? " - " + p.note : ""}`, 4000),
    };
    const d = qbDate(p.date);
    if (d) body.TxnDate = d;
    if (p.ref) body.PaymentRefNum = clip(p.ref, 21);
    try {
      const pay = (await api.call("POST", "/payment", body)).Payment;
      await env.QBO_KV.put(ck, String(pay.Id));
      results.push({ key: p.key, id: pay.Id });
    } catch (e) {
      results.push({ key: p.key, error: e.message });
    }
  }
  return results;
}

async function syncInvoice(env, api, payload) {
  const inv = payload.invoice || {};
  const num = clip(inv.num, 21);
  if (!num) throw new Error("Invoice number is missing");
  const cust = await syncCustomer(env, api, inv.customer || {});
  const Line = await buildInvoiceLines(env, api, inv);
  if (!Line.length) throw new Error("This invoice has no lines with an amount");

  const body = {
    DocNumber: num,
    CustomerRef: { value: String(cust.id) },
    Line,
    PrivateNote: clip(inv.memo, 4000),
  };
  const d = qbDate(inv.date);
  if (d) body.TxnDate = d;
  const due = qbDate(inv.dueDate);
  if (due) body.DueDate = due;
  if (inv.customer && inv.customer.email) body.BillEmail = { Address: clip(inv.customer.email, 100) };
  if (inv.message) body.CustomerMemo = { value: clip(inv.message, 1000) };

  let existing = await findInvoice(env, api, num);
  let saved;
  if (existing) {
    saved = (await api.call("POST", "/invoice", { ...body, Id: existing.Id, SyncToken: existing.SyncToken, sparse: true })).Invoice;
  } else {
    saved = (await api.call("POST", "/invoice", body)).Invoice;
  }
  await env.QBO_KV.put(`inv:${num}`, String(saved.Id));

  const payments = await syncPayments(env, api, saved, cust.id, payload.payments);
  // Re-read so the balance reflects the payments just added.
  const fresh = (await api.query(`select * from Invoice where Id = '${q(saved.Id)}'`)).Invoice;
  const f = (fresh && fresh[0]) || saved;
  return {
    ok: true,
    created: !existing,
    invoiceId: f.Id,
    docNumber: f.DocNumber || null,
    customerId: cust.id,
    customerName: cust.name,
    total: f.TotalAmt,
    balance: f.Balance,
    payments,
  };
}

// ---- estimates ---------------------------------------------------------------
// Same line-building idea as invoices, but no payments and no discount/supplies
// fields (the app's estimate screen doesn't have those).

async function buildEstimateLines(env, api, est) {
  const out = [];
  const nonTax = { value: "NON" };
  for (const l of est.lines || []) {
    const amount = money(l.subtotal != null ? l.subtotal : (Number(l.qty || l.hrs) || 1) * Number(l.sell || l.rate || 0));
    if (!amount) continue;
    const kind = l.type === "labor" ? "labor" : l.type === "fee" ? "fee" : "part";
    const item = await ensureItem(env, api, kind);
    let qty = Number(l.type === "labor" ? l.hrs : l.qty) || 1;
    let rate = Number(l.type === "labor" ? l.rate : l.sell);
    if (!isFinite(rate) || Math.abs(money(qty * rate) - amount) > 0.005) {
      qty = 1;
      rate = amount;
    }
    out.push({
      DetailType: "SalesItemLineDetail",
      Amount: amount,
      Description: clip(l.desc, 4000),
      SalesItemLineDetail: { ItemRef: { value: String(item.id) }, Qty: qty, UnitPrice: rate, TaxCodeRef: nonTax },
    });
  }
  const tax = money(est.tax);
  if (tax) {
    const item = await ensureItem(env, api, "tax");
    out.push({
      DetailType: "SalesItemLineDetail",
      Amount: tax,
      Description: `Sales tax${est.taxPct ? " (" + est.taxPct + "%)" : ""}`,
      SalesItemLineDetail: { ItemRef: { value: String(item.id) }, Qty: 1, UnitPrice: tax, TaxCodeRef: nonTax },
    });
  }
  return out;
}

async function findEstimate(env, api, num) {
  const ck = `est:${num}`;
  const id = await env.QBO_KV.get(ck);
  if (id) {
    const r = await api.query(`select * from Estimate where Id = '${q(id)}'`);
    const hit = (r.Estimate || [])[0];
    if (hit) return hit;
  }
  const r = await api.query(`select * from Estimate where DocNumber = '${q(num)}'`);
  return (r.Estimate || [])[0] || null;
}

async function syncEstimate(env, api, payload) {
  const est = payload.estimate || {};
  const num = clip(est.num, 21);
  if (!num) throw new Error("Estimate number is missing");
  const cust = await syncCustomer(env, api, est.customer || {});
  const Line = await buildEstimateLines(env, api, est);
  if (!Line.length) throw new Error("This estimate has no lines with an amount");

  const body = { DocNumber: num, CustomerRef: { value: String(cust.id) }, Line };
  const d = qbDate(est.date);
  if (d) body.TxnDate = d;
  if (est.customer && est.customer.email) body.BillEmail = { Address: clip(est.customer.email, 100) };
  if (est.message) body.CustomerMemo = { value: clip(est.message, 1000) };

  const existing = await findEstimate(env, api, num);
  let saved;
  if (existing) {
    saved = (await api.call("POST", "/estimate", { ...body, Id: existing.Id, SyncToken: existing.SyncToken, sparse: true })).Estimate;
  } else {
    saved = (await api.call("POST", "/estimate", body)).Estimate;
  }
  await env.QBO_KV.put(`est:${num}`, String(saved.Id));
  return {
    ok: true,
    created: !existing,
    estimateId: saved.Id,
    docNumber: saved.DocNumber || null,
    customerId: cust.id,
    customerName: cust.name,
    total: saved.TotalAmt,
  };
}

// ---- parts / inventory -------------------------------------------------------
// One-way snapshot push: creates/updates a QuickBooks Item per part with its
// current cost, price, and quantity on hand. QuickBooks only supports
// Inventory-type items (with tracked quantity) on the Plus/Advanced plans -
// on Simple Start/Essentials the Inventory create is rejected, so this falls
// back to a plain NonInventory item (name/cost/price only, no quantity).

async function inventoryAssetAccount(env, api) {
  const ck = "acct:inventory-asset";
  const cached = await kvJSON(env, ck);
  if (cached) return cached;
  const r = await api.query(`select * from Account where AccountSubType = 'Inventory'`);
  let a = (r.Account || [])[0];
  let out;
  if (a) out = { id: a.Id, name: a.Name };
  else out = await ensureAccount(env, api, "Inventory Asset", "Other Current Asset", "Inventory");
  await env.QBO_KV.put(ck, JSON.stringify(out));
  return out;
}

async function cogsAccount(env, api) {
  const ck = "acct:cogs";
  const cached = await kvJSON(env, ck);
  if (cached) return cached;
  let a = await firstAccountOfType(api, "Cost of Goods Sold");
  if (!a) a = (await api.call("POST", "/account", { Name: "Cost of Goods Sold", AccountType: "Cost of Goods Sold" })).Account;
  const out = { id: a.Id, name: a.Name };
  await env.QBO_KV.put(ck, JSON.stringify(out));
  return out;
}

async function findItemByKey(api, sku, name) {
  if (sku) {
    const r = await api.query(`select * from Item where Sku = '${q(sku)}'`);
    const hit = (r.Item || [])[0];
    if (hit) return hit;
  }
  const r2 = await api.query(`select * from Item where Name = '${q(name)}'`);
  return (r2.Item || [])[0] || null;
}

async function syncPart(env, api, p) {
  const key = clip(p.partNum || p.name, 100);
  if (!key) throw new Error("Part name/number is missing");
  const name = clip(p.partNum ? `${p.partNum} - ${p.name || ""}`.replace(/ - $/, "") : p.name, 100);
  const sku = p.partNum ? clip(p.partNum, 100) : undefined;
  const ck = `part:${key.toLowerCase()}`;
  const qty = Number(p.qty) || 0;
  const sell = money(p.sell);
  const cost = money(p.cost);

  let existing = null;
  const cachedId = await env.QBO_KV.get(ck);
  if (cachedId) {
    const r = await api.query(`select * from Item where Id = '${q(cachedId)}'`);
    existing = (r.Item || [])[0] || null;
  }
  if (!existing) existing = await findItemByKey(api, sku, name);

  if (existing) {
    const patch = { Id: existing.Id, SyncToken: existing.SyncToken, sparse: true };
    if (sell) patch.UnitPrice = sell;
    if (cost) patch.PurchaseCost = cost;
    if (existing.TrackQtyOnHand) patch.QtyOnHand = qty;
    const saved = (await api.call("POST", "/item", patch)).Item;
    await env.QBO_KV.put(ck, String(saved.Id));
    return { ok: true, itemId: saved.Id, tracked: !!saved.TrackQtyOnHand };
  }

  const income = await incomeAccount(env, api);
  const base = { Name: name, Sku: sku, IncomeAccountRef: { value: String(income.id) } };
  if (sell) base.UnitPrice = sell;
  if (cost) base.PurchaseCost = cost;

  try {
    const asset = await inventoryAssetAccount(env, api);
    const cogs = await cogsAccount(env, api);
    const created = (
      await api.call("POST", "/item", {
        ...base,
        Type: "Inventory",
        TrackQtyOnHand: true,
        QtyOnHand: qty,
        InvStartDate: new Date().toISOString().slice(0, 10),
        AssetAccountRef: { value: String(asset.id) },
        ExpenseAccountRef: { value: String(cogs.id) },
      })
    ).Item;
    await env.QBO_KV.put(ck, String(created.Id));
    return { ok: true, itemId: created.Id, tracked: true };
  } catch (e) {
    // Inventory tracking likely isn't enabled on this QuickBooks plan - fall
    // back to a plain item so the part's name/cost/price still land.
    const created = (await api.call("POST", "/item", { ...base, Type: "NonInventory" })).Item;
    await env.QBO_KV.put(ck, String(created.Id));
    return { ok: true, itemId: created.Id, tracked: false, note: "Added without quantity tracking - your QuickBooks plan may not support inventory." };
  }
}

// ---- expenses --------------------------------------------------------------

async function payFromAccount(env, api) {
  const ck = "acct:payfrom";
  const cached = await kvJSON(env, ck);
  if (cached) return cached;
  let a = null;
  if (env.QBO_EXPENSE_FROM_ACCOUNT) a = await findAccount(api, env.QBO_EXPENSE_FROM_ACCOUNT, ["Bank", "Credit Card"]);
  if (!a) a = await firstAccountOfType(api, "Bank");
  if (!a) throw new Error("No bank account in QuickBooks to pay expenses from");
  const out = { id: a.Id, name: a.Name, type: a.AccountType };
  await env.QBO_KV.put(ck, JSON.stringify(out));
  return out;
}

async function ensureVendor(env, api, name) {
  name = clip(name, 100);
  if (!name) return null;
  const ck = `vend:${name.toLowerCase()}`;
  const id = await env.QBO_KV.get(ck);
  if (id) return id;
  const r = await api.query(`select * from Vendor where DisplayName = '${q(name)}' and Active in (true, false)`);
  let v = (r.Vendor || [])[0];
  if (!v) {
    try {
      v = (await api.call("POST", "/vendor", { DisplayName: name })).Vendor;
    } catch (e) {
      if (e.code === "6240") return null; // name taken by a customer — leave vendor blank
      throw e;
    }
  }
  await env.QBO_KV.put(ck, String(v.Id));
  return v.Id;
}

async function syncExpense(env, api, payload) {
  const x = payload.expense || {};
  if (!x.key) throw new Error("Expense id is missing");
  const amount = money(x.amount);
  if (amount <= 0) throw new Error("Expense amount must be more than $0");
  const ck = `exp:${x.key}`;
  const existing = await env.QBO_KV.get(ck);
  if (existing) return { ok: true, already: true, purchaseId: existing };

  const from = await payFromAccount(env, api);
  const cat = await ensureAccount(env, api, clip(x.category || "Shop Expenses", 100), "Expense");
  const vendorId = await ensureVendor(env, api, x.vendor);
  const body = {
    PaymentType: from.type === "Credit Card" ? "CreditCard" : "Cash",
    AccountRef: { value: String(from.id) },
    Line: [
      {
        DetailType: "AccountBasedExpenseLineDetail",
        Amount: amount,
        Description: clip(x.description || x.category, 4000),
        AccountBasedExpenseLineDetail: { AccountRef: { value: String(cat.id) } },
      },
    ],
    PrivateNote: clip(`From shop app${x.ref ? " - vendor invoice " + x.ref : ""}${x.receiptUrl ? " - receipt: " + x.receiptUrl : ""}`, 4000),
  };
  const d = qbDate(x.date);
  if (d) body.TxnDate = d;
  if (x.ref) body.DocNumber = clip(x.ref, 21);
  if (vendorId) body.EntityRef = { value: String(vendorId), type: "Vendor" };
  const p = (await api.call("POST", "/purchase", body)).Purchase;
  await env.QBO_KV.put(ck, String(p.Id));
  return { ok: true, purchaseId: p.Id, account: cat.name, paidFrom: from.name };
}

// ---- old June route: create + email with Pay Now --------------------------

async function legacySendInvoice(env, api, payload) {
  const { customer, lines, docNumber, allowACH } = payload;
  if (!customer || !customer.email) throw new Error("customer.email is required");
  if (!Array.isArray(lines) || !lines.length) throw new Error("lines[] is required");
  const cust = await syncCustomer(env, api, customer);
  const item = await ensureItem(env, api, "part");
  const body = {
    CustomerRef: { value: String(cust.id) },
    BillEmail: { Address: customer.email },
    AllowOnlineCreditCardPayment: true,
    AllowOnlineACHPayment: allowACH === true,
    Line: lines.map((l) => ({
      DetailType: "SalesItemLineDetail",
      Amount: money(l.amount),
      Description: l.description || "",
      SalesItemLineDetail: { ItemRef: { value: String(l.itemId || env.QBO_DEFAULT_ITEM_ID || item.id) } },
    })),
  };
  if (docNumber) body.DocNumber = String(docNumber);
  const inv = (await api.call("POST", "/invoice", body)).Invoice;
  const sent = await api.call("POST", `/invoice/${inv.Id}/send?sendTo=${encodeURIComponent(customer.email)}`, null);
  const s = sent.Invoice || inv;
  return { ok: true, invoiceId: s.Id, docNumber: s.DocNumber || null, emailStatus: s.EmailStatus || "Unknown", customerId: cust.id, total: s.TotalAmt };
}

// ---- OAuth (browser) -------------------------------------------------------

async function handleConnect(request, env) {
  const url = new URL(request.url);
  const appSecret = await secret(env.APP_SHARED_SECRET);
  if (!appSecret || url.searchParams.get("key") !== appSecret) {
    return new Response("Forbidden - add ?key=<your app secret> to the link", { status: 403 });
  }
  const clientId = await secret(env.QBO_CLIENT_ID);
  const state = crypto.randomUUID();
  await env.QBO_KV.put(`state:${state}`, "1", { expirationTtl: 600 });
  const u = new URL(AUTHORIZE_URL);
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", SCOPE);
  u.searchParams.set("redirect_uri", env.QBO_REDIRECT_URI);
  u.searchParams.set("state", state);
  return Response.redirect(u.toString(), 302);
}

async function handleCallback(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const realmId = url.searchParams.get("realmId");
  const state = url.searchParams.get("state");
  if (!code || !realmId) return new Response("Missing code or realmId", { status: 400 });
  if (!state || !(await env.QBO_KV.get(`state:${state}`))) return new Response("Link expired - start again from /qbo/connect", { status: 400 });
  await env.QBO_KV.delete(`state:${state}`);
  const tok = await exchangeToken(env, { grant_type: "authorization_code", code, redirect_uri: env.QBO_REDIRECT_URI });
  const before = await getStored(env);
  await putStored(env, {
    refresh_token: tok.refresh_token,
    access_token: tok.access_token,
    access_expires_at: Date.now() + (tok.expires_in || 3600) * 1000,
    realmId,
  });
  // New company (e.g. sandbox -> real): forget the cached ids from the old one.
  if (before && before.realmId && before.realmId !== realmId) await clearCache(env);
  return new Response("QuickBooks connected. You can close this tab.", { status: 200, headers: { "Content-Type": "text/plain" } });
}

async function clearCache(env) {
  let cursor;
  do {
    const page = await env.QBO_KV.list({ cursor });
    for (const k of page.keys) {
      if (k.name !== KV_KEY && !k.name.startsWith("state:")) await env.QBO_KV.delete(k.name);
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
}

async function handleStatus(env) {
  const stored = await getStored(env);
  return json(
    {
      connected: !!(stored && stored.refresh_token && stored.realmId),
      realmId: stored ? stored.realmId : null,
      env: env.QBO_ENV || "sandbox",
      version: WORKER_VERSION,
    },
    200,
    env
  );
}

// ---- router ----------------------------------------------------------------

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(env) });
    try {
      if (request.method === "GET") {
        if (pathname === "/qbo/status") return handleStatus(env);
        if (pathname === "/qbo/connect") return handleConnect(request, env);
        if (pathname === "/qbo/callback") return handleCallback(request, env);
        return json({ ok: false, error: "Not found" }, 404, env);
      }
      if (request.method !== "POST") return json({ ok: false, error: "Not found" }, 404, env);

      const appSecret = await secret(env.APP_SHARED_SECRET);
      if (!appSecret || request.headers.get("X-App-Secret") !== appSecret) {
        return json({ ok: false, error: "Wrong app secret - check Settings > QuickBooks in the app" }, 401, env);
      }
      const payload = await request.json().catch(() => ({}));
      const api = makeApi(env);
      if (pathname === "/qbo/sync-invoice") return json(await syncInvoice(env, api, payload), 200, env);
      if (pathname === "/qbo/sync-customer") {
        const c = await syncCustomer(env, api, payload.customer || {});
        return json({ ok: true, customerId: c.id, customerName: c.name }, 200, env);
      }
      if (pathname === "/qbo/sync-expense") return json(await syncExpense(env, api, payload), 200, env);
      if (pathname === "/qbo/sync-estimate") return json(await syncEstimate(env, api, payload), 200, env);
      if (pathname === "/qbo/sync-part") return json(await syncPart(env, api, payload.part || {}), 200, env);
      if (pathname === "/qbo/send-invoice") return json(await legacySendInvoice(env, api, payload), 200, env);
      return json({ ok: false, error: "Not found" }, 404, env);
    } catch (err) {
      const status = err && err.status && err.status >= 400 && err.status < 600 ? (err.status === 401 ? 502 : err.status) : 500;
      return json({ ok: false, error: String(err && err.message ? err.message : err) }, status, env);
    }
  },
};
