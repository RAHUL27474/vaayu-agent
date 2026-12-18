const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { one, all, run, tx, notify, audit, getSettings, setSetting } = require('../db');
const { num, round2, hashPassword } = require('../util');
const { requireAdmin, h, idParam, MAX_AMOUNT } = require('../auth');
const svc = require('../services');
const { searchAll } = require('../search');
const phonepe = require('../phonepe');
const payments = require('../payments');
const { invoiceView } = require('../invoice-view');
const { KINDS, marginPct, repriceProducts, destinationOf, TIERS } = require('../products');
const { KYC_DIR, KYC_FILES, missingKyc, kycLabel, requiredFiles, imageSize } = require('../kyc');
const { restoreFile } = require('../files');
const { paging, pageOf } = require('../paging');
const { wantsXlsx, MAX_ROWS } = require('../exports');
const { reportPeriod, sendCsv, txnLabel, TXN_LABELS, normUtr } = require('../report-utils');
const { destinationPhoto, cityPhoto } = require('../destination-photos');
const air = require('../air');
const indiaToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

const router = express.Router();
router.param('id', idParam);
router.param('itemId', idParam);
router.use(requireAdmin);
// Menu badges, in one round trip.
router.use(async (req, res, next) => {
  const c = await one("SELECT (SELECT COUNT(*) FROM topup_requests WHERE status = 'pending') AS topups, (SELECT COUNT(*) FROM tickets WHERE status = 'open') AS tickets, (SELECT COUNT(*)::int FROM enquiries WHERE status = 'new') AS enquiries, (SELECT COUNT(*)::int FROM quotes WHERE approval_status = 'requested') AS requests");
  res.locals.pendingRequests = c.requests;
  res.locals.newEnquiries = c.enquiries;
  res.locals.pendingTopups = c.topups;
  res.locals.openTickets = c.tickets;
  next();
});

const str = (v) => String(v ?? '').trim();
const LOG_SQL = `SELECT l.*, u.name AS user_name, a.name AS agency_name FROM audit_log l
  LEFT JOIN users u ON u.id = l.user_id LEFT JOIN agencies a ON a.id = l.agency_id`;

// ---------- dashboard ----------

/**
 * Business figures for the dashboard over the last 12 months: revenue (agents' net paid to VaayuTrip) and
 * VaayuTrip's margin by month, this month against last, and the top agencies, destinations and services.
 * Margin is estimated from each service's current margin % (net = cost × (1 + margin)).
 */
async function businessFigures() {
  const settings = await getSettings();
  const lines = await all(`
    SELECT substr(b.created_at, 1, 7) AS month, qi.type, p.country, SUM(qi.net_price * qi.qty) AS net
    FROM bookings b JOIN quote_items qi ON qi.quote_id = b.quote_id AND qi.supplier = 'vaayu' LEFT JOIN products p ON p.id = qi.product_id
    WHERE b.status != 'cancelled' AND b.created_at >= sqldate('now', 'start of month', '-11 months')
    GROUP BY 1, 2, 3`);
  const months = [...Array(12)].map((_, i) => {
    const d = new Date();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - 11 + i);
    return { key: d.toISOString().slice(0, 7), label: d.toLocaleDateString('en-IN', { month: 'short', timeZone: 'UTC' }), revenue: 0, margin: 0 };
  });
  const byMonth = Object.fromEntries(months.map((m) => [m.key, m]));
  const byKind = {};
  const byDest = {};
  for (const l of lines) {
    const pct = marginPct(l.type, settings);
    const margin = l.net * pct / (100 + pct);
    const m = byMonth[l.month];
    if (m) { m.revenue += l.net; m.margin += margin; }
    byKind[l.type] = (byKind[l.type] || 0) + l.net;
    const dest = destinationOf(l.country) || (l.country ? l.country : 'Other');
    byDest[dest] = (byDest[dest] || 0) + l.net;
  }
  const [counts, agencies] = await Promise.all([
    all(`SELECT substr(created_at, 1, 7) AS month, COUNT(*) FILTER (WHERE status != 'cancelled') AS n, COUNT(*) FILTER (WHERE status = 'cancelled') AS cancelled
         FROM bookings WHERE created_at >= sqldate('now', 'start of month', '-11 months') GROUP BY 1`),
    all(`SELECT a.id, a.name, a.city, COUNT(b.id) AS n, SUM(b.total_net) AS revenue FROM bookings b JOIN agencies a ON a.id = b.agency_id
         WHERE b.status != 'cancelled' AND b.created_at >= sqldate('now', 'start of month', '-11 months') GROUP BY a.id ORDER BY revenue DESC LIMIT 6`),
  ]);
  for (const c of counts) if (byMonth[c.month]) Object.assign(byMonth[c.month], { bookings: c.n, cancelled: c.cancelled });
  const cur = months[11];
  const prev = months[10];
  const yearRevenue = months.reduce((s, m) => s + m.revenue, 0);
  const yearBookings = months.reduce((s, m) => s + (m.bookings || 0), 0);
  const yearCancelled = months.reduce((s, m) => s + (m.cancelled || 0), 0);
  const top = (obj, n) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n);
  return {
    months,
    cur, prev,
    change: prev.revenue ? Math.round(((cur.revenue - prev.revenue) / prev.revenue) * 100) : null,
    yearRevenue, yearMargin: months.reduce((s, m) => s + m.margin, 0),
    avgBooking: yearBookings ? yearRevenue / yearBookings : 0,
    cancelRate: yearBookings + yearCancelled ? Math.round((yearCancelled / (yearBookings + yearCancelled)) * 100) : 0,
    agencies: agencies.map((a) => ({ label: a.name, value: a.revenue, sub: `${a.city || ''} · ${a.n} booking${a.n === 1 ? '' : 's'}`, href: `/admin/agents/${a.id}` })),
    destinations: top(byDest, 6).map(([label, value]) => ({ label, value })),
    services: top(byKind, 6).map(([k, value]) => ({ label: KINDS[k] ? KINDS[k].plural : k, value })),
  };
}

router.get('/', h(async (req, res) => {
  const month = new Date().toISOString().slice(0, 7);
  // All headline numbers in one query; the lists below run in parallel.
  const statsQuery = one(`SELECT
      (SELECT COUNT(*) FROM agencies WHERE status = 'active') AS agents,
      (SELECT COUNT(*) FROM agencies WHERE status = 'pending') AS "pendingAgents",
      (SELECT COUNT(*) FROM products WHERE status = 'published') AS products,
      (SELECT COUNT(*) FROM products WHERE status = 'draft') AS drafts,
      (SELECT COUNT(*) FROM packages WHERE agency_id IS NOT NULL) AS "agentPackages",
      (SELECT COUNT(*) FROM bookings WHERE status != 'cancelled' AND substr(created_at, 1, 7) = ?) AS bookings,
      (SELECT COALESCE(SUM(total_net), 0) FROM bookings WHERE status != 'cancelled' AND substr(created_at, 1, 7) = ?) AS revenue,
      (SELECT COALESCE(SUM(wallet_balance), 0) FROM agencies) AS "walletFloat",
      (SELECT COALESCE(SUM(credit_used), 0) FROM agencies) AS "creditOut",
      (SELECT COUNT(*) FROM bookings WHERE status = 'cancel_requested') AS "cancelRequests",
      (SELECT COUNT(*) FROM agencies WHERE website_status = 'requested') AS "websiteRequests"`, month, month);
  const [stats, bookings, pending, topAgents, topProducts, recentLog, quietAgents, biz] = await Promise.all([
    statsQuery,
    all('SELECT b.*, a.name AS agency_name FROM bookings b JOIN agencies a ON a.id = b.agency_id ORDER BY b.id DESC LIMIT 8'),
    all("SELECT * FROM agencies WHERE status = 'pending' ORDER BY id DESC LIMIT 5"),
    all(
      `SELECT a.id, a.name, a.city, COUNT(b.id) AS bookings, COALESCE(SUM(b.total_net), 0) AS revenue
     FROM agencies a JOIN bookings b ON b.agency_id = a.id AND b.status != 'cancelled' AND b.created_at > datetime('now', '-90 days')
     WHERE a.status = 'active' GROUP BY a.id, a.name, a.city ORDER BY revenue DESC LIMIT 5`,
    ),
    all(
      `SELECT p.id, p.kind, p.title, p.city, COUNT(DISTINCT b.id) AS bookings FROM products p
     LEFT JOIN quote_items qi ON qi.product_id = p.id LEFT JOIN bookings b ON b.quote_id = qi.quote_id AND b.status != 'cancelled'
     GROUP BY p.id ORDER BY bookings DESC, p.id LIMIT 5`,
    ),
    all(`${LOG_SQL} WHERE l.action != 'user.login' ORDER BY l.id DESC LIMIT 8`),
    // Active for a month or more with no booking in 60 days: worth a call.
    all(`SELECT a.id, a.name, a.city, a.phone, MAX(b.created_at) AS last_booking,
        (SELECT MAX(l.created_at) FROM audit_log l WHERE l.agency_id = a.id AND l.action = 'user.login') AS last_login
      FROM agencies a LEFT JOIN bookings b ON b.agency_id = a.id
      WHERE a.status = 'active' AND a.created_at < datetime('now', '-30 days')
      GROUP BY a.id, a.name, a.city, a.phone
      HAVING MAX(b.created_at) IS NULL OR MAX(b.created_at) < datetime('now', '-60 days')
      ORDER BY MAX(b.created_at) NULLS FIRST LIMIT 6`),
    businessFigures(),
  ]);
  res.page('admin/dashboard', { title: 'Admin dashboard', stats, bookings, pending, topAgents, quietAgents, topProducts, recentLog, kinds: KINDS, biz });
}));

// ---------- agents ----------

router.get('/agents', h(async (req, res) => {
  const status = ['pending', 'active', 'suspended'].includes(req.query.status) ? req.query.status : '';
  const p = paging(req);
  const [rows, countRows] = await Promise.all([
    all(
      `SELECT a.*, (SELECT COUNT(*) FROM bookings b WHERE b.agency_id = a.id AND b.status != 'cancelled') AS bookings,
         (SELECT u.name FROM users u WHERE u.agency_id = a.id ORDER BY u.id LIMIT 1) AS contact
       FROM agencies a ${status ? 'WHERE a.status = ?' : ''} ORDER BY a.id DESC ${p.sql}`, ...(status ? [status] : []), ...p.params,
    ),
    all('SELECT status, COUNT(*) AS n FROM agencies GROUP BY status'),
  ]);
  const { rows: agents, pager } = pageOf(rows, p);
  // Agencies per status, for the tab counts.
  const counts = Object.fromEntries(countRows.map((r) => [r.status, r.n]));
  counts[''] = countRows.reduce((t, r) => t + Number(r.n), 0);
  res.page('admin/agents', { title: 'Agents', agents: agents.map((a) => ({ ...a, missing: missingKyc(a) })), pager, status, counts });
}));

router.get('/agents/:id', h(async (req, res, next) => {
  const agent = await one('SELECT * FROM agencies WHERE id = ?', num(req.params.id));
  if (!agent) return next();
  const [users, bookings, txns, totals] = await Promise.all([
    all('SELECT id, name, email, phone, email_verified, created_at FROM users WHERE agency_id = ?', agent.id),
    all('SELECT * FROM bookings WHERE agency_id = ? ORDER BY id DESC LIMIT 20', agent.id),
    all('SELECT * FROM wallet_txns WHERE agency_id = ? ORDER BY id DESC LIMIT 20', agent.id),
    one("SELECT COUNT(*) AS n, COALESCE(SUM(total_net), 0) AS revenue, COALESCE(SUM(total_sell - total_net - total_cost), 0) AS commission FROM bookings WHERE agency_id = ? AND status != 'cancelled'", agent.id),
  ]);
  res.page('admin/agent', { title: agent.name, agent, users, bookings, txns, totals, missing: missingKyc(agent) });
}));

// KYC files are private: served only here, inline, from the KYC folder.
// /agents/:id/tax-doc is kept for older links.
router.get(['/agents/:id/kyc/:field', '/agents/:id/tax-doc'], h(async (req, res, next) => {
  const field = req.params.field || 'tax_doc';
  if (!KYC_FILES[field]) return next();
  const a = await one(`SELECT ${field} AS doc FROM agencies WHERE id = ?`, num(req.params.id));
  const file = a && a.doc && path.join(KYC_DIR, path.basename(a.doc));
  if (!file || !await restoreFile(file)) return next();
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
  if (req.query.download) return res.download(file, `${field}-${req.params.id}${path.extname(file)}`);
  res.sendFile(file);
}));

// A page around one KYC document: shows images and PDFs inline, with the agency's other documents one click away.
router.get('/agents/:id/kyc/:field/view', h(async (req, res, next) => {
  const field = req.params.field;
  if (!KYC_FILES[field]) return next();
  const agent = await one('SELECT * FROM agencies WHERE id = ?', num(req.params.id));
  if (!agent) return next();
  const label = (f) => kycLabel(f, agent.country).replace(/^your /, 'applicant ').replace(/^./, (c) => c.toUpperCase());
  const tabs = requiredFiles(agent.country).map((f) => ({ field: f, label: label(f), have: Boolean(agent[f]) }));
  const file = agent[field] && path.join(KYC_DIR, path.basename(agent[field]));
  const exists = Boolean(file && await restoreFile(file));
  const ext = exists ? path.extname(file).toLowerCase() : '';
  const size = exists && ext !== '.pdf' ? imageSize(file) : null;
  res.page('admin/kyc-view', {
    title: `${label(field)} · ${agent.name}`, agent, field, label: label(field), tabs, exists,
    kind: ext === '.pdf' ? 'pdf' : 'image', bytes: exists ? fs.statSync(file).size : 0, size,
    tooLarge: Boolean(size && size.width * size.height > 40e6),
    src: `/admin/agents/${agent.id}/kyc/${field}`,
  });
}));

// Send KYC back to the agency with a reason; they fix it from Company & branding → Verification.
router.post('/agents/:id/kyc-reject', h(async (req, res) => {
  const id = num(req.params.id);
  const a = await one('SELECT id, name FROM agencies WHERE id = ?', id);
  if (!a) throw new svc.AppError('Agency not found.');
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  if (!reason) throw new svc.AppError('Give a reason so the agency knows what to fix.');
  await run("UPDATE agencies SET kyc_status = 'rejected', kyc_note = ? WHERE id = ?", reason, id);
  await notify(id, 'KYC documents need attention', `Your verification was not approved: ${reason.replace(/[.!?]?$/, ".")} Please upload corrected documents.`, '/agent/settings#tax');
  await audit(req.user, 'agency.kyc_rejected', { entity: 'agency', id, agencyId: id, link: `/admin/agents/${id}`, summary: `${a.name}: KYC rejected (${reason})` });
  req.flash('success', `KYC sent back to ${a.name}.`);
  res.redirect(`/admin/agents/${id}#kyc`);
}));

router.post('/agents/:id/status', h(async (req, res) => {
  const id = num(req.params.id);
  const status = ['active', 'suspended', 'pending'].includes(req.body.status) ? req.body.status : null;
  const kyc = ['verified', 'rejected', 'pending'].includes(req.body.kyc_status) ? req.body.kyc_status : null;
  // Approval needs complete KYC: tax number, certificate, PAN card (India) and the applicant's photo.
  if (kyc === 'verified' || status === 'active') {
    const a = await one('SELECT * FROM agencies WHERE id = ?', id);
    const missing = a ? missingKyc(a) : ['agency'];
    if (missing.length) throw new svc.AppError(`Can't approve yet: the agency still has to provide ${missing.join(', ')}.`);
  }
  if (status) await run('UPDATE agencies SET status = ? WHERE id = ?', status, id);
  if (kyc) await run('UPDATE agencies SET kyc_status = ? WHERE id = ?', kyc, id);
  if (kyc === 'verified' || status === 'active') await run('UPDATE agencies SET kyc_note = NULL WHERE id = ?', id);
  if (status === 'active') {
    const agency = await one('SELECT api_key FROM agencies WHERE id = ?', id);
    if (!agency.api_key) await run('UPDATE agencies SET api_key = ? WHERE id = ?', `vt_live_${crypto.randomBytes(18).toString('hex')}`, id);
    await notify(id, 'Account approved', 'Welcome aboard! You can now build your own packages from VaayuTrip airfares, hotels, activities and more, and book them.', '/agent');
  }
  if (status === 'suspended') await notify(id, 'Account suspended', 'Contact VaayuTrip support for details.', null);
  const name = (await one('SELECT name FROM agencies WHERE id = ?', id))?.name;
  await audit(req.user, 'agency.updated', { entity: 'agency', id, agencyId: id, link: `/admin/agents/${id}`, summary: [name, status && `status ${status}`, kyc && `KYC ${kyc}`].filter(Boolean).join(': ') });
  req.flash('success', 'Agent updated.');
  res.redirect(`/admin/agents/${id}`);
}));

router.post('/agents/:id/website', h(async (req, res, next) => {
  const a = await one('SELECT id, name, website_status FROM agencies WHERE id = ?', num(req.params.id));
  if (!a) return next();
  const status = ['none', 'requested', 'in_progress', 'live'].includes(req.body.website_status) ? req.body.website_status : a.website_status;
  const domain = String(req.body.website_domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').slice(0, 100) || null;
  if (status === 'live' && !domain) throw new svc.AppError('Enter the domain the website is live on.');
  await run('UPDATE agencies SET website_status = ?, website_domain = ? WHERE id = ?', status, domain, a.id);
  await audit(req.user, 'agency.website', { entity: 'agency', id: a.id, agencyId: a.id, link: `/admin/agents/${a.id}#website`, summary: `${a.name}: website ${status}${domain ? ` (${domain})` : ''}` });
  if (status !== a.website_status && status === 'in_progress') await notify(a.id, 'Your website is being built', 'Our team has started on your website.', '/agent/website');
  if (status !== a.website_status && status === 'live') await notify(a.id, 'Your website is live', `Your website is live on ${domain}. Packages you publish show there.`, '/agent/website');
  req.flash('success', 'Website status saved.');
  res.redirect(`/admin/agents/${a.id}#website`);
}));

// ---------- Silver / Gold for many agents at once ----------

router.get('/tiers', h(async (req, res) => {
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  const rows = await all(`SELECT a.id, a.name, a.city, a.rate_tier, a.rate_tier_until,
      (SELECT u.email FROM users u WHERE u.agency_id = a.id ORDER BY u.id LIMIT 1) AS email
    FROM agencies a WHERE a.status = 'active' ORDER BY a.name`);
  // An expired tier counts as standard.
  const agents = rows.map((a) => ({ ...a, tier: TIERS[a.rate_tier] && a.rate_tier !== 'standard' && (!a.rate_tier_until || a.rate_tier_until >= today) ? a.rate_tier : 'standard' }));
  res.page('admin/tiers', {
    title: 'Silver / Gold', agents, values: await getSettings(),
    gold: agents.filter((a) => a.tier === 'gold'), silver: agents.filter((a) => a.tier === 'silver'),
  });
}));

router.post('/tiers/apply', h(async (req, res) => {
  const tier = req.body.tier === 'gold' ? 'gold' : 'silver';
  const until = /^\d{4}-\d{2}-\d{2}$/.test(req.body.until || '') ? req.body.until : null;
  const ids = [...new Set([].concat(req.body.ids || []).map((v) => num(v, 0)).filter((v) => v > 0))];
  if (!ids.length) throw new svc.AppError('Tick at least one agent.');
  const agencies = await all(`SELECT id, name, rate_tier FROM agencies WHERE status = 'active' AND id IN (${ids.map(() => '?').join(', ')})`, ...ids);
  for (const a of agencies) {
    await run('UPDATE agencies SET rate_tier = ?, rate_tier_until = ? WHERE id = ?', tier, until, a.id);
    if (a.rate_tier !== tier) await notify(a.id, `You're now a ${TIERS[tier]} partner`, `Your net rates on VaayuTrip inventory and packages are now lower${until ? ` until ${until}` : ''}. Prices update across the portal.`, '/agent/vaayutrip-packages');
  }
  await audit(req.user, 'agency.tier_bulk', { entity: 'agency', summary: `${TIERS[tier]}: ${agencies.map((a) => a.name).join(', ')}${until ? ` until ${until}` : ''}`, link: '/admin/tiers' });
  req.flash('success', `${agencies.length} agent${agencies.length === 1 ? '' : 's'} added to ${TIERS[tier]}.`);
  res.redirect('/admin/tiers');
}));

router.post('/tiers/:id/remove', h(async (req, res, next) => {
  const a = await one('SELECT id, name, rate_tier FROM agencies WHERE id = ?', num(req.params.id));
  if (!a) return next();
  await run("UPDATE agencies SET rate_tier = 'standard', rate_tier_until = NULL WHERE id = ?", a.id);
  await audit(req.user, 'agency.tier', { entity: 'agency', id: a.id, agencyId: a.id, summary: `${a.name}: ${TIERS[a.rate_tier] || a.rate_tier} → Standard`, link: '/admin/tiers' });
  req.flash('success', `${a.name} is back on standard rates.`);
  res.redirect('/admin/tiers');
}));

router.post('/tiers/clear', h(async (req, res) => {
  const tier = req.body.tier === 'gold' ? 'gold' : 'silver';
  const n = (await run("UPDATE agencies SET rate_tier = 'standard', rate_tier_until = NULL WHERE rate_tier = ?", tier)).changes;
  await audit(req.user, 'agency.tier_cleared', { entity: 'agency', summary: `All ${TIERS[tier]} agents (${n}) back to standard`, link: '/admin/tiers' });
  req.flash('success', `${n} ${TIERS[tier]} agent${n === 1 ? '' : 's'} moved back to standard rates.`);
  res.redirect('/admin/tiers');
}));

router.post('/agents/:id/tier', h(async (req, res, next) => {
  const a = await one('SELECT id, name, rate_tier FROM agencies WHERE id = ?', num(req.params.id));
  if (!a) return next();
  const tier = TIERS[req.body.rate_tier] ? req.body.rate_tier : 'standard';
  const until = /^\d{4}-\d{2}-\d{2}$/.test(req.body.rate_tier_until || '') && tier !== 'standard' ? req.body.rate_tier_until : null;
  await run('UPDATE agencies SET rate_tier = ?, rate_tier_until = ? WHERE id = ?', tier, until, a.id);
  await audit(req.user, 'agency.tier', { entity: 'agency', id: a.id, agencyId: a.id, link: `/admin/agents/${a.id}`, summary: `${a.name}: ${TIERS[a.rate_tier] || a.rate_tier} → ${TIERS[tier]}` });
  if (tier !== a.rate_tier && tier !== 'standard') await notify(a.id, `You're now a ${TIERS[tier]} partner`, `Your net rates on VaayuTrip inventory and packages are now lower${until ? ` until ${until}` : ''}. Prices update across the portal.`, '/agent/vaayutrip-packages');
  req.flash('success', `${a.name} is now on ${TIERS[tier]} rates.`);
  res.redirect(`/admin/agents/${a.id}`);
}));

router.post('/agents/:id/credit', h(async (req, res) => {
  const id = num(req.params.id);
  const limit = round2(num(req.body.credit_limit, NaN));
  if (!(limit >= 0 && limit <= MAX_AMOUNT)) throw new svc.AppError('Enter a credit limit between ₹0 and ₹1 crore.');
  const days = Math.min(180, Math.max(1, Math.round(num(req.body.credit_days, 15)) || 15));
  await run('UPDATE agencies SET credit_limit = ?, credit_days = ? WHERE id = ?', limit, days, id);
  await notify(id, 'Credit limit updated', `Your credit limit is now ₹${Math.max(0, num(req.body.credit_limit, 0)).toLocaleString('en-IN')}, to be repaid within ${days} days of use.`, '/agent/wallet');
  await audit(req.user, 'agency.credit_limit', { entity: 'agency', id, agencyId: id, link: `/admin/agents/${id}`, summary: `Credit limit set to ₹${Math.max(0, num(req.body.credit_limit, 0)).toLocaleString('en-IN')}` });
  req.flash('success', 'Credit limit updated.');
  res.redirect(`/admin/agents/${id}`);
}));

router.post('/agents/:id/wallet', h(async (req, res) => {
  const id = num(req.params.id);
  const amount = round2(num(req.body.amount, 0));
  if (!amount) throw new svc.AppError('Enter a non-zero amount (negative to debit).');
  if (Math.abs(amount) > MAX_AMOUNT) throw new svc.AppError('That adjustment is too large (limit ₹1 crore).');
  await tx(async () => await svc.moveWallet(id, amount > 0 ? 'topup' : 'adjustment', amount, str(req.body.ref) || null, str(req.body.note) || 'Adjustment by VaayuTrip'));
  await notify(id, amount > 0 ? 'Wallet credited' : 'Wallet debited', `₹${Math.abs(amount).toLocaleString('en-IN')} ${amount > 0 ? 'added to' : 'deducted from'} your wallet.`, '/agent/wallet');
  await audit(req.user, 'wallet.adjusted', { entity: 'agency', id, agencyId: id, link: `/admin/agents/${id}`, summary: `₹${amount.toLocaleString('en-IN')}: ${str(req.body.note) || 'Adjustment by VaayuTrip'}` });
  req.flash('success', 'Wallet updated.');
  res.redirect(`/admin/agents/${id}`);
}));

// ---------- activity log ----------

const LOG_ROLES = ['backend', 'agent', 'admin'];
const LOG_AREAS = {
  product: 'Inventory', package: 'Agent packages', quote: 'Quotes', booking: 'Bookings', agency: 'Agencies',
  topup: 'Wallet top-ups', wallet: 'Wallet', user: 'Users & logins', offer: 'Offers', settings: 'Settings', ticket: 'Support',
};

// Plain names for settings, used in the activity log.
const SETTING_LABELS = { booking_approval: 'booking approval', company_name: 'brand name', legal_name: 'legal name', gstin: 'GSTIN', address: 'address', phone: 'support phone', whatsapp: 'WhatsApp number', email: 'support email', gst_enabled: 'GST on/off', tax_rate: 'GST rate', tcs_rate: 'TCS rate', bank_details: 'bank details', sac_code: 'SAC code', tier_silver_pct: 'Silver discount', tier_gold_pct: 'Gold discount', tier_all: 'offer for every agent', tier_all_label: 'offer name', tier_all_from: 'offer start', tier_all_to: 'offer end' };
// Older log entries stored raw setting keys ("gst_enabled, tcs_rate"); show them by name.
const niceSettingKeys = (summary) => String(summary || '').split(', ').map((k) => {
  if (SETTING_LABELS[k]) return SETTING_LABELS[k];
  const mk = /^margin_(\w+)$/.exec(k);
  return mk ? `${(KINDS[mk[1]] || {}).plural || mk[1]} margin` : k;
}).join(', ').replace(/^./, (c) => c.toUpperCase());

router.get('/log', h(async (req, res) => {
  const f = {
    role: LOG_ROLES.includes(req.query.role) ? req.query.role : '',
    area: LOG_AREAS[req.query.area] ? req.query.area : '',
    user: num(req.query.user, 0) || '',
    agency: num(req.query.agency, 0) || '',
    from: /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : '',
    to: /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : '',
    logins: req.query.logins === '1',
  };
  const where = [];
  const params = [];
  if (f.role) { where.push('l.role = ?'); params.push(f.role); }
  if (f.area) { where.push('l.action LIKE ?'); params.push(`${f.area}.%`); }
  if (f.user) { where.push('l.user_id = ?'); params.push(f.user); }
  if (f.agency) { where.push('l.agency_id = ?'); params.push(f.agency); }
  if (f.from) { where.push('sqldate(l.created_at) >= ?'); params.push(f.from); }
  if (f.to) { where.push('sqldate(l.created_at) <= ?'); params.push(f.to); }
  if (!f.logins && f.area !== 'user') where.push("l.action != 'user.login'");
  const page = Math.max(1, Math.round(num(req.query.page, 1)));
  const [rows, users, agencies, pulse, busy, people, daily] = await Promise.all([
    all(`${LOG_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY l.id DESC LIMIT ? OFFSET ?`, ...params, ...(wantsXlsx(req) ? [MAX_ROWS, 0] : [101, (page - 1) * 100])),
    all("SELECT id, name, role FROM users WHERE role IN ('admin', 'backend') ORDER BY role, name"),
    all('SELECT id, name FROM agencies ORDER BY name'),
    // Headline numbers and the busiest areas this week (logins left out).
    one("SELECT COUNT(*) FILTER (WHERE sqldate(created_at) = sqldate('now')) AS today, COUNT(*) FILTER (WHERE created_at > datetime('now', '-7 days')) AS week, COUNT(DISTINCT user_id) FILTER (WHERE created_at > datetime('now', '-7 days')) AS people, COUNT(*) FILTER (WHERE action LIKE 'booking.%' AND created_at > datetime('now', '-7 days')) AS bookings FROM audit_log WHERE action != 'user.login'"),
    all("SELECT split_part(action, '.', 1) AS area, COUNT(*)::int AS n FROM audit_log WHERE action != 'user.login' AND created_at > datetime('now', '-30 days') GROUP BY 1 ORDER BY n DESC LIMIT 8"),
    all("SELECT u.id, u.name, l.role, MAX(a.name) AS agency, COUNT(*)::int AS n FROM audit_log l JOIN users u ON u.id = l.user_id LEFT JOIN agencies a ON a.id = l.agency_id WHERE l.action != 'user.login' AND l.created_at > datetime('now', '-30 days') GROUP BY u.id, u.name, l.role ORDER BY n DESC LIMIT 6"),
    // Changes per day for the 12-week heatmap.
    all("SELECT sqldate(created_at)::text AS d, COUNT(*)::int AS n FROM audit_log WHERE action != 'user.login' AND created_at > datetime('now', '-84 days') GROUP BY 1"),
  ]);
  res.page('admin/log', {
    title: 'Activity log', entries: rows.slice(0, wantsXlsx(req) ? MAX_ROWS : 100).map((l) => (l.action === 'settings.updated' ? { ...l, summary: niceSettingKeys(l.summary) } : l)), more: rows.length > 100, page, f, users, agencies, areas: LOG_AREAS, roles: LOG_ROLES, pulse, busy, people, daily,
  });
}));

// ---------- team (admins and the backend team) ----------

router.get('/team', h(async (req, res) => {
  const team = await all(
    `SELECT u.*, (SELECT COUNT(*) FROM audit_log l WHERE l.user_id = u.id AND l.action LIKE 'product.%') AS changes,
       (SELECT MAX(created_at) FROM audit_log l WHERE l.user_id = u.id) AS last_seen
     FROM users u WHERE u.role IN ('admin', 'backend') ORDER BY u.role, u.name`,
  );
  res.page('admin/team', { title: 'Team', team });
}));

router.post('/team', h(async (req, res) => {
  const name = str(req.body.name);
  const email = str(req.body.email).toLowerCase();
  const password = String(req.body.password || '');
  const role = req.body.role === 'admin' ? 'admin' : 'backend';
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new svc.AppError('Enter a name and a valid email.');
  if (password.length < 8) throw new svc.AppError('The password must be at least 8 characters.');
  if (await one('SELECT 1 FROM users WHERE email = ?', email)) throw new svc.AppError('Someone already uses that email.');
  const id = (await run('INSERT INTO users (role, name, email, password_hash) VALUES (?, ?, ?, ?)', role, name, email, hashPassword(password))).lastInsertRowid;
  await audit(req.user, 'user.created', { entity: 'user', id, summary: `${name} (${role === 'admin' ? 'admin' : 'backend team'})`, link: '/admin/team' });
  req.flash('success', `${name} can now log in at /login with that email and password.`);
  res.redirect('/admin/team');
}));

router.post('/team/:id/toggle', h(async (req, res, next) => {
  const u = await one("SELECT * FROM users WHERE id = ? AND role IN ('admin', 'backend')", num(req.params.id));
  if (!u) return next();
  if (u.id === req.user.id) throw new svc.AppError("You can't switch off your own account.");
  await run('UPDATE users SET is_active = 1 - is_active WHERE id = ?', u.id);
  await audit(req.user, u.is_active ? 'user.deactivated' : 'user.reactivated', { entity: 'user', id: u.id, summary: u.name, link: '/admin/team' });
  req.flash('success', u.is_active ? `${u.name} can no longer log in.` : `${u.name} can log in again.`);
  res.redirect('/admin/team');
}));

router.post('/agents/:id/users/:userId/password', h(async (req, res, next) => {
  const u = await one("SELECT * FROM users WHERE id = ? AND agency_id = ? AND role = 'agent'", num(req.params.userId), num(req.params.id));
  if (!u) return next();
  const password = String(req.body.password || '');
  if (password.length < 8) throw new svc.AppError('The password must be at least 8 characters.');
  await run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(password), u.id);
  await run('DELETE FROM login_failures WHERE email = ?', u.email);
  await audit(req.user, 'user.password_reset', { entity: 'user', id: u.id, summary: `${u.name} (agency user)`, link: `/admin/agents/${req.params.id}` });
  req.flash('success', `New password set for ${u.name}. Ask them to change it in My account after logging in.`);
  res.redirect(`/admin/agents/${req.params.id}`);
}));

router.post('/team/:id/password', h(async (req, res, next) => {
  const u = await one("SELECT * FROM users WHERE id = ? AND role IN ('admin', 'backend')", num(req.params.id));
  if (!u) return next();
  const password = String(req.body.password || '');
  if (password.length < 8) throw new svc.AppError('The password must be at least 8 characters.');
  await run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(password), u.id);
  await audit(req.user, 'user.password_reset', { entity: 'user', id: u.id, summary: u.name, link: '/admin/team' });
  req.flash('success', `Password reset for ${u.name}.`);
  res.redirect('/admin/team');
}));

// ---------- bookings ----------

router.get('/bookings', h(async (req, res) => {
  const status = ['confirmed', 'cancel_requested', 'cancelled'].includes(req.query.status) ? req.query.status : '';
  const p = paging(req);
  const today = indiaToday();
  const [rows, counts, figs] = await Promise.all([
    all(
      `SELECT b.*, a.name AS agency_name, a.brand_color, a.logo_path, c.name AS customer_name, p.destination AS pkg_dest,
         (SELECT pr.image_url FROM quote_items i JOIN products pr ON pr.id = i.product_id WHERE i.quote_id = b.quote_id ORDER BY i.sort, i.id LIMIT 1) AS item_image,
         (SELECT pr.city FROM quote_items i JOIN products pr ON pr.id = i.product_id WHERE i.quote_id = b.quote_id ORDER BY i.sort, i.id LIMIT 1) AS item_city
       FROM bookings b JOIN agencies a ON a.id = b.agency_id
       LEFT JOIN customers c ON c.id = b.customer_id LEFT JOIN quotes q ON q.id = b.quote_id LEFT JOIN packages p ON p.id = q.package_id
       ${status ? 'WHERE b.status = ?' : ''} ORDER BY b.id DESC ${p.sql}`, ...(status ? [status] : []), ...p.params,
    ),
    all('SELECT status, COUNT(*)::int AS n FROM bookings GROUP BY status'),
    one(`SELECT COUNT(*) FILTER (WHERE status != 'cancelled' AND created_at >= sqldate('now', 'start of month'))::int AS month_n,
           COALESCE(SUM(total_net) FILTER (WHERE status != 'cancelled' AND created_at >= sqldate('now', 'start of month')), 0) AS month_net,
           COUNT(*) FILTER (WHERE status = 'confirmed' AND travel_date >= ? AND travel_date <= sqldate(?, '+30 days'))::int AS soon,
           COUNT(*) FILTER (WHERE status = 'confirmed' AND travel_date >= ?)::int AS ahead,
           COALESCE(SUM(paid_wallet + paid_credit) FILTER (WHERE status != 'cancelled'), 0) AS paid,
           COUNT(DISTINCT agency_id) FILTER (WHERE status != 'cancelled')::int AS agencies
         FROM bookings`, today, today, today),
  ]);
  const { rows: list, pager } = pageOf(rows, p);
  const bookings = list.map((b) => ({ ...b, place: b.pkg_dest || b.item_city || '', photo: b.item_image || destinationPhoto(b.pkg_dest) || cityPhoto(b.item_city) || null }));
  const byStatus = Object.fromEntries(counts.map((r) => [r.status, r.n]));
  byStatus[''] = counts.reduce((s, r) => s + r.n, 0);
  res.page('admin/bookings', { title: 'Bookings', bookings, pager, status, byStatus, figs, today });
}));

router.get('/bookings/:id', h(async (req, res, next) => {
  const booking = await one('SELECT b.*, a.name AS agency_name FROM bookings b JOIN agencies a ON a.id = b.agency_id WHERE b.id = ?', num(req.params.id));
  if (!booking) return next();
  const [full, invoices] = await Promise.all([
    booking.quote_id ? svc.getQuote(booking.quote_id) : null,
    all('SELECT * FROM invoices WHERE booking_id = ? OR (quote_id = ? AND quote_id IS NOT NULL) ORDER BY id DESC', booking.id, booking.quote_id),
  ]);
  const airOrder = await one('SELECT id, status, tj_booking_id, pnrs FROM air_orders WHERE booking_id = ?', booking.id);
  res.page('admin/booking', { title: `Booking ${booking.code}`, booking, full, invoices, airOrder });
}));

router.post('/bookings/:id/cancel', h(async (req, res) => {
  const id = num(req.params.id);
  await svc.approveCancellation(id, Math.max(0, num(req.body.refund, 0)));
  const cb = await one('SELECT code, agency_id, refund_amount FROM bookings WHERE id = ?', id);
  await audit(req.user, 'booking.cancelled', { entity: 'booking', id, agencyId: cb.agency_id, link: `/admin/bookings/${id}`, summary: `${cb.code}: refund ₹${(cb.refund_amount || 0).toLocaleString('en-IN')}` });
  req.flash('success', 'Booking cancelled and refund credited to the agent.');
  res.redirect(`/admin/bookings/${id}`);
}));

router.post('/bookings/:id/reject-cancel', h(async (req, res) => {
  const id = num(req.params.id);
  const b = await one('SELECT * FROM bookings WHERE id = ?', id);
  await run("UPDATE bookings SET status = 'confirmed' WHERE id = ? AND status = 'cancel_requested'", id);
  await audit(req.user, 'booking.cancel_declined', { entity: 'booking', id, agencyId: b.agency_id, link: `/admin/bookings/${id}`, summary: b.code });
  await notify(b.agency_id, 'Cancellation declined', `${b.code}: ${str(req.body.reason) || 'non-refundable as per supplier policy.'}`, `/agent/bookings/${id}`);
  req.flash('success', 'Cancellation request declined.');
  res.redirect(`/admin/bookings/${id}`);
}));

// ---------- wallet top-ups ----------

router.get('/topups', h(async (req, res) => {
  await payments.settlePending().catch(() => 0);
  const rows = await all('SELECT t.*, a.name AS agency_name, a.wallet_balance FROM topup_requests t JOIN agencies a ON a.id = t.agency_id ORDER BY t.status = \'pending\' DESC, t.id DESC');
  // The same bank transfer (UTR) on more than one live request: flag it so it isn't credited twice.
  const byUtr = {};
  for (const r of rows) if (r.method === 'bank' && r.utr && r.status !== 'rejected') (byUtr[normUtr(r.utr)] ||= []).push(r);
  const requests = rows.map((r) => {
    const same = r.utr && r.status !== 'rejected' ? (byUtr[normUtr(r.utr)] || []).filter((o) => o.id !== r.id) : [];
    return { ...r, dupOf: same.map((o) => `#${o.id} ${o.agency_name} (${o.status})`) };
  });
  const pending = requests.filter((r) => r.status === 'pending');
  res.page('admin/topups', { title: 'Top-up requests', requests, pendingTotal: round2(pending.reduce((s, r) => s + r.amount, 0)), pendingCount: pending.length });
}));

router.post('/topups/:id/approve', h(async (req, res) => {
  const t = await one('SELECT agency_id, amount, utr FROM topup_requests WHERE id = ?', num(req.params.id));
  await svc.approveTopup(num(req.params.id));
  await audit(req.user, 'topup.approved', { entity: 'topup', id: num(req.params.id), agencyId: t.agency_id, link: '/admin/topups', summary: `₹${t.amount.toLocaleString('en-IN')} (UTR ${t.utr})` });
  req.flash('success', 'Top-up approved and wallet credited.');
  res.redirect('/admin/topups');
}));

// ---------- wallet ledger: every agent's money movements, and a check that it adds up ----------

async function ledgerQuery(q) {
  const { from, to } = reportPeriod(q, 30);
  const agencyId = num(q.agency, 0) || null;
  const type = TXN_LABELS[q.type] ? q.type : '';
  const where = ['sqldate(t.created_at) BETWEEN ? AND ?'];
  const args = [from, to];
  if (agencyId) { where.push('t.agency_id = ?'); args.push(agencyId); }
  if (type) { where.push('t.type = ?'); args.push(type); }
  return { from, to, agencyId, type, where: where.join(' AND '), args };
}

router.get('/ledger', h(async (req, res) => {
  const f = await ledgerQuery(req.query);
  const [txns, byType, count, money, pendingBank, mismatches, agencies] = await Promise.all([
    all(`SELECT t.*, a.name AS agency_name FROM wallet_txns t JOIN agencies a ON a.id = t.agency_id WHERE ${f.where} ORDER BY t.id DESC LIMIT ?`, ...f.args, wantsXlsx(req) ? MAX_ROWS : 500),
    all(`SELECT t.type, COUNT(*) AS n, COALESCE(SUM(t.amount), 0) AS total FROM wallet_txns t WHERE ${f.where} GROUP BY t.type`, ...f.args),
    one(`SELECT COUNT(*) AS n FROM wallet_txns t WHERE ${f.where}`, ...f.args),
    one(`SELECT COALESCE(SUM(wallet_balance), 0) AS wallets, COALESCE(SUM(credit_used), 0) AS credit,
      COALESCE(SUM(CASE WHEN wallet_balance > 0 THEN wallet_balance ELSE 0 END), 0) AS held FROM agencies`),
    one("SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM topup_requests WHERE status = 'pending' AND method = 'bank'"),
    // Each wallet's balance must equal the sum of its ledger entries; anything else means money moved without a record.
    all(`SELECT a.id, a.name, a.wallet_balance, COALESCE(SUM(t.amount), 0) AS ledger
    FROM agencies a LEFT JOIN wallet_txns t ON t.agency_id = a.id GROUP BY a.id, a.name, a.wallet_balance
    HAVING ABS(a.wallet_balance - COALESCE(SUM(t.amount), 0)) >= 0.01 ORDER BY a.name`),
    all('SELECT id, name FROM agencies ORDER BY name'),
  ]);
  res.page('admin/ledger', {
    title: 'Wallet ledger', ...f, txns, total: count.n, byType: Object.fromEntries(byType.map((r) => [r.type, r])), money, pendingBank, mismatches,
    agencies, txnLabel, TXN_LABELS,
  });
}));

router.get('/ledger.csv', h(async (req, res) => {
  const f = await ledgerQuery(req.query);
  const rows = await all(`SELECT t.*, a.name AS agency_name FROM wallet_txns t JOIN agencies a ON a.id = t.agency_id WHERE ${f.where} ORDER BY t.id`, ...f.args);
  sendCsv(res, `vaayutrip-wallet-ledger_${f.from}_to_${f.to}.csv`, ['Date', 'Agent', 'Type', 'Amount', 'Balance after', 'Reference', 'Note'],
    rows.map((t) => [t.created_at.slice(0, 10), t.agency_name, txnLabel(t.type), t.amount, t.balance_after, t.ref, t.note]));
}));

router.post('/topups/:id/reject', h(async (req, res) => {
  const r = await one("SELECT * FROM topup_requests WHERE id = ? AND status = 'pending'", num(req.params.id));
  if (r) {
    await run("UPDATE topup_requests SET status = 'rejected' WHERE id = ?", r.id);
    await audit(req.user, 'topup.rejected', { entity: 'topup', id: r.id, agencyId: r.agency_id, link: '/admin/topups', summary: `₹${r.amount.toLocaleString('en-IN')} (UTR ${r.utr})` });
    await notify(r.agency_id, 'Top-up not verified', `We couldn't verify your ₹${r.amount.toLocaleString('en-IN')} payment. Contact support with the UTR.`, '/agent/wallet');
  }
  res.redirect('/admin/topups');
}));

// ---------- invoices, notifications, settings ----------

router.get('/invoices', h(async (req, res) => {
  const kind = ['b2b', 'customer_vaayu', 'customer_agent'].includes(req.query.kind) ? req.query.kind : '';
  const p = paging(req);
  const [list, sums, byMonth, top] = await Promise.all([
    all(
      `SELECT i.*, a.name AS agency_name, a.brand_color, a.logo_path FROM invoices i JOIN agencies a ON a.id = i.agency_id ${kind ? 'WHERE i.kind = ?' : ''} ORDER BY i.id DESC ${p.sql}`, ...(kind ? [kind] : []), ...p.params,
    ),
    all(`SELECT kind, COUNT(*) AS n, COALESCE(SUM(total), 0) AS total,
           COALESCE(SUM(total) FILTER (WHERE created_at >= sqldate('now', 'start of month')), 0) AS month_total,
           COUNT(*) FILTER (WHERE created_at >= sqldate('now', 'start of month')) AS month_n
         FROM invoices GROUP BY kind`),
    all(`SELECT substr(created_at, 1, 7) AS month, COALESCE(SUM(total), 0) AS total, COUNT(*) AS n FROM invoices
         WHERE kind = 'b2b' AND created_at >= sqldate('now', 'start of month', '-5 months') GROUP BY 1`),
    all(`SELECT a.id, a.name, COALESCE(SUM(i.total), 0) AS total, COUNT(*) AS n FROM invoices i JOIN agencies a ON a.id = i.agency_id
         WHERE i.kind = 'b2b' GROUP BY a.id, a.name ORDER BY total DESC LIMIT 5`),
  ]);
  const page = pageOf(list, p);
  const pager = page.pager;
  const invoices = page.rows.map((i) => ({ ...i, doc: JSON.parse(i.data) }));
  const totals = Object.fromEntries(sums.map((r) => [r.kind, { n: Number(r.n), total: Number(r.total), monthTotal: Number(r.month_total), monthN: Number(r.month_n) }]));
  const got = Object.fromEntries(byMonth.map((r) => [r.month, r]));
  const months = [...Array(6)].map((_, i) => {
    const d = new Date();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - 5 + i);
    const k = d.toISOString().slice(0, 7);
    return { label: d.toLocaleDateString('en-IN', { month: 'short', timeZone: 'UTC' }), value: Math.round(Number(got[k]?.total || 0)), note: `${Number(got[k]?.n || 0)} invoices` };
  });
  const topAgencies = top.map((r) => ({ label: r.name, value: Math.round(Number(r.total)), sub: `${r.n} invoice${Number(r.n) === 1 ? '' : 's'}`, href: `/admin/agents/${r.id}` }));
  res.page('admin/invoices', { title: 'Invoices', pager, invoices, kind, totals, months, topAgencies });
}));

router.get('/invoices/:id', h(async (req, res, next) => {
  const inv = await one('SELECT * FROM invoices WHERE id = ?', num(req.params.id));
  if (!inv) return next();
  res.page('invoice', { title: `Invoice ${inv.number}`, inv, ...await invoiceView(inv), back: '/admin/invoices', noindex: true }, 'doc');
}));

router.get('/search', h(async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80);
  res.page('search', { title: 'Search', q, groups: q.length >= 2 ? await searchAll(q) : [] });
}));

router.get('/notifications', h(async (req, res) => {
  const items = await all('SELECT * FROM notifications WHERE agency_id IS NULL ORDER BY id DESC LIMIT ?', wantsXlsx(req) ? MAX_ROWS : 100);
  await run('UPDATE notifications SET is_read = 1 WHERE agency_id IS NULL');
  res.locals.unread = 0;
  res.page('agent/notifications', { title: 'Notifications', items });
}));

// ---------- offers ----------

router.get('/offers', h(async (req, res) => {
  const offers = await all(`SELECT o.*, (o.is_active = 1 AND (o.valid_until IS NULL OR o.valid_until >= sqldate('now'))) AS live,
      (SELECT COUNT(*)::int FROM bookings b WHERE o.code IS NOT NULL AND UPPER(b.coupon_code) = UPPER(o.code) AND b.status <> 'cancelled') AS used,
      (SELECT COALESCE(SUM(b.discount), 0) FROM bookings b WHERE o.code IS NOT NULL AND UPPER(b.coupon_code) = UPPER(o.code) AND b.status <> 'cancelled') AS given
    FROM offers o ORDER BY o.id DESC`);
  res.page('admin/offers', { title: 'Offers & deals', offers, kinds: KINDS });
}));

// The booking discount an offer code gives, from the offer form: { type, value, max, min, kinds, uses }.
function discountRule(b, code) {
  const type = ['percent', 'flat'].includes(b.discount_type) ? b.discount_type : null;
  if (!type) return { type: null, value: 0, max: null, min: 0, kinds: null, uses: 1 };
  const value = round2(Math.max(0, Number(b.discount_value) || 0));
  if (!value) throw new svc.AppError('Enter the discount: a percentage or an amount in rupees.');
  if (type === 'percent' && value > 100) throw new svc.AppError('A percentage discount can be at most 100%.');
  if (!code) throw new svc.AppError('A booking discount needs a promo code for agents to enter.');
  const kinds = [].concat(b.kinds || []).filter((k) => KINDS[k]).join(',') || null;
  return {
    type, value,
    max: type === 'percent' && Number(b.max_discount) > 0 ? round2(Number(b.max_discount)) : null,
    min: round2(Math.max(0, Number(b.min_amount) || 0)),
    kinds,
    uses: Math.max(0, Math.floor(Number(b.uses_per_agency ?? 1) || 0)),
  };
}

async function assertCodeFree(code, exceptId = 0) {
  if (!code) return;
  const other = await one('SELECT id, title FROM offers WHERE UPPER(code) = ? AND is_active = 1 AND id <> ?', code, exceptId);
  if (other) throw new svc.AppError(`Code ${code} is already used by the live offer "${other.title}". Pause that one or pick another code.`);
}

router.post('/offers', h(async (req, res) => {
  const b = req.body;
  const title = str(b.title).slice(0, 120);
  if (!title) throw new svc.AppError('Give the offer a title.');
  // Links stay inside the agent portal so an offer can't send agents to another site.
  const link = str(b.link);
  if (link && !/^\/agent(\/[\w\-/?=&.%]*)?$/.test(link)) throw new svc.AppError('Link must be a page in the agent portal, starting with /agent');
  const offerCode = str(b.code).toUpperCase().replace(/\s+/g, '').slice(0, 30) || null;
  const d = discountRule(b, offerCode);
  await assertCodeFree(offerCode);
  await run(`INSERT INTO offers (title, body, code, link, valid_until, discount_type, discount_value, max_discount, min_amount, kinds, uses_per_agency)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    title, str(b.body).slice(0, 400) || null, offerCode, link || null, /^\d{4}-\d{2}-\d{2}$/.test(b.valid_until) ? b.valid_until : null,
    d.type, d.value, d.max, d.min, d.kinds, d.uses);
  for (const a of await all("SELECT id FROM agencies WHERE status = 'active'")) await notify(a.id, 'New offer', title, '/agent/offers');
  await audit(req.user, 'offer.published', { entity: 'offer', summary: title, link: '/admin/offers' });
  req.flash('success', 'Offer published to all active agents.');
  res.redirect('/admin/offers');
}));

// Change an offer's code, end date and booking discount (title and text stay as published).
router.post('/offers/:id/discount', h(async (req, res) => {
  const id = num(req.params.id);
  const o = await one('SELECT * FROM offers WHERE id = ?', id);
  if (!o) throw new svc.AppError('Offer not found');
  const b = req.body;
  const offerCode = str(b.code).toUpperCase().replace(/\s+/g, '').slice(0, 30) || null;
  const d = discountRule(b, offerCode);
  if (o.is_active) await assertCodeFree(offerCode, id);
  await run('UPDATE offers SET code = ?, valid_until = ?, discount_type = ?, discount_value = ?, max_discount = ?, min_amount = ?, kinds = ?, uses_per_agency = ? WHERE id = ?',
    offerCode, /^\d{4}-\d{2}-\d{2}$/.test(b.valid_until) ? b.valid_until : null, d.type, d.value, d.max, d.min, d.kinds, d.uses, id);
  await audit(req.user, 'offer.updated', { entity: 'offer', summary: `${o.title}: ${d.type ? (d.type === 'percent' ? d.value + '%' : '₹' + d.value) + ' off' : 'no booking discount'}`, link: '/admin/offers' });
  req.flash('success', 'Offer updated.');
  res.redirect('/admin/offers');
}));

router.post('/offers/:id/toggle', h(async (req, res) => {
  await run('UPDATE offers SET is_active = 1 - is_active WHERE id = ?', num(req.params.id));
  res.redirect('/admin/offers');
}));

router.post('/offers/:id/delete', h(async (req, res) => {
  await run('DELETE FROM offers WHERE id = ?', num(req.params.id));
  req.flash('success', 'Offer deleted.');
  res.redirect('/admin/offers');
}));

// ---------- support tickets ----------

router.get('/tickets', h(async (req, res) => {
  const status = ['open', 'answered', 'closed'].includes(req.query.status) ? req.query.status : '';
  const tickets = await all(
    `SELECT t.*, a.name AS agency_name, (SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id) AS messages
     FROM tickets t JOIN agencies a ON a.id = t.agency_id ${status ? 'WHERE t.status = ?' : ''}
     ORDER BY CASE t.status WHEN 'open' THEN 0 WHEN 'answered' THEN 1 ELSE 2 END, t.updated_at DESC`, ...(status ? [status] : []),
  );
  res.page('admin/tickets', { title: 'Support tickets', tickets, status });
}));

router.get('/tickets/:id', h(async (req, res, next) => {
  const ticket = await one('SELECT t.*, a.name AS agency_name, b.code AS booking_code FROM tickets t JOIN agencies a ON a.id = t.agency_id LEFT JOIN bookings b ON b.id = t.booking_id WHERE t.id = ?', num(req.params.id));
  if (!ticket) return next();
  const messages = await all('SELECT m.*, u.name AS author FROM ticket_messages m LEFT JOIN users u ON u.id = m.user_id WHERE m.ticket_id = ? ORDER BY m.id', ticket.id);
  res.page('ticket', { title: `${ticket.code} · ${ticket.subject}`, ticket, messages, base: '/admin/tickets', back: '/admin/tickets' });
}));

router.post('/tickets/:id/reply', h(async (req, res, next) => {
  const ticket = await one('SELECT * FROM tickets WHERE id = ?', num(req.params.id));
  if (!ticket) return next();
  const body = str(req.body.body).slice(0, 4000);
  const close = req.body.close === '1';
  if (!body && !close) throw new svc.AppError('Write a reply first.');
  await tx(async () => {
    if (body) await run('INSERT INTO ticket_messages (ticket_id, user_id, from_admin, body) VALUES (?, ?, 1, ?)', ticket.id, req.user.id, body);
    await run("UPDATE tickets SET status = ?, updated_at = datetime('now') WHERE id = ?", close ? 'closed' : 'answered', ticket.id);
    await notify(ticket.agency_id, close ? 'Ticket closed' : 'Support replied', `${ticket.code}: ${ticket.subject}`, `/agent/support/${ticket.id}`);
  });
  req.flash('success', close ? 'Ticket closed.' : 'Reply sent.');
  res.redirect(`/admin/tickets/${ticket.id}`);
}));

const MARGIN_KEYS = Object.keys(KINDS).map((k) => `margin_${k}`);
const SETTING_KEYS = ['booking_approval', 'company_name', 'legal_name', 'gstin', 'address', 'phone', 'whatsapp', 'email', 'gst_enabled', 'tax_rate', 'tcs_rate', 'bank_details', 'sac_code', 'tier_silver_pct', 'tier_gold_pct', 'tier_all', 'tier_all_label', 'tier_all_from', 'tier_all_to', ...MARGIN_KEYS];

router.get('/settings', async (req, res) => {
  const values = await getSettings();
  res.page('admin/settings', { title: 'Settings', phonepe: phonepe.describe(), origin: res.locals.origin, keys: SETTING_KEYS, values, kinds: KINDS, margins: Object.fromEntries(Object.keys(KINDS).map((k) => [k, marginPct(k, values)])) });
});

router.post('/settings', h(async (req, res) => {
  const before = await getSettings();
  if (req.body.tier_all !== undefined && !['none', 'silver', 'gold'].includes(req.body.tier_all)) req.body.tier_all = 'none';
  for (const k of ['tier_all_from', 'tier_all_to']) if (req.body[k] !== undefined && req.body[k] !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(req.body[k])) req.body[k] = '';
  for (const k of ['tier_silver_pct', 'tier_gold_pct']) if (req.body[k] !== undefined && req.body[k] !== '' && !(parseFloat(req.body[k]) >= 0 && parseFloat(req.body[k]) <= 50)) throw new svc.AppError('Tier discounts must be between 0 and 50%.');
  // The form sends a hidden 0 and, when ticked, a 1.
  if (req.body.gst_enabled !== undefined) req.body.gst_enabled = [].concat(req.body.gst_enabled).includes('1') ? '1' : '0';
  if (req.body.booking_approval !== undefined) req.body.booking_approval = [].concat(req.body.booking_approval).includes('1') ? '1' : '0';
  for (const k of MARGIN_KEYS) {
    if (req.body[k] === undefined) continue;
    const v = parseFloat(req.body[k]);
    if (!(v >= 0 && v <= 100)) throw new svc.AppError('Margins must be between 0 and 100%.');
    req.body[k] = String(v);
  }
  // What each setting is in effect before saving (defaults included), so untouched fields don't count as changes.
  const effective = (k) => {
    if (MARGIN_KEYS.includes(k)) return String(marginPct(k.replace('margin_', ''), before));
    if (k === 'booking_approval') return before[k] ?? '1';
    if (k === 'tier_all') return before[k] || 'none';
    return before[k] ?? '';
  };
  const same = (x, y) => (x !== '' && y !== '' && !Number.isNaN(Number(x)) && !Number.isNaN(Number(y)) ? Number(x) === Number(y) : x === y);
  const changed = SETTING_KEYS.filter((k) => req.body[k] !== undefined && !same(str(req.body[k]), effective(k)));
  for (const k of SETTING_KEYS) if (req.body[k] !== undefined) await setSetting(k, str(req.body[k]));
  // New margins apply to agents' prices right away (quotes already made keep theirs).
  for (const k of changed.filter((x) => MARGIN_KEYS.includes(x))) await repriceProducts(k.replace('margin_', ''));
  const nice = (k) => (MARGIN_KEYS.includes(k)
    ? `${(KINDS[k.replace('margin_', '')] || {}).plural || k} margin ${effective(k)}% → ${str(req.body[k])}%`
    : SETTING_LABELS[k] || k);
  if (changed.length) await audit(req.user, 'settings.updated', { entity: 'settings', summary: changed.map(nice).join(', '), link: '/admin/settings' });
  req.flash('success', 'Settings saved.');
  res.redirect('/admin/settings');
}));

// ---------- live flights (Tripjack) ----------

router.get('/air', h(async (req, res) => {
  const status = str(req.query.status);
  const orders = (await all(`SELECT o.*, a.name AS agency_name FROM air_orders o JOIN agencies a ON a.id = o.agency_id
    WHERE o.status <> 'review' ${status ? 'AND o.status = ?' : ''} ORDER BY o.id DESC LIMIT 300`, ...(status ? [status] : []))).map(air.present);
  res.page('admin/air', { title: 'Live flights', orders, status, STATUS: air.STATUS, live: require('../tripjack').enabled(), test: require('../tripjack').isTest() });
}));

router.get('/air/:id', h(async (req, res, next) => {
  const order = await air.getOrder(num(req.params.id));
  if (!order) return next();
  const owner = await one('SELECT id, name FROM agencies WHERE id = ?', order.agency_id);
  res.page('admin/air-order', { title: `Flight ${order.code}`, order, owner, STATUS: air.STATUS });
}));

router.post('/air/:id/refresh', h(async (req, res) => {
  const id = num(req.params.id);
  try {
    const s = await air.refresh(id, null);
    req.flash('success', `Checked with Tripjack: ${air.STATUS[s] || s}.`);
  } catch (e) {
    req.flash('error', e.message);
  }
  res.redirect(`/admin/air/${id}`);
}));

module.exports = router;
