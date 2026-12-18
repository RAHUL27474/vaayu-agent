// Live flights (Tripjack) against a stand-in Tripjack server: search, price check, book (charged once, refunded when
// the airline says no, held for checking when Tripjack's answer is lost), hold → confirm / release, cancel with refund.
const http = require('http');

const D = (days) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
const DAY = D(30);
const BACK = D(35);

// ---------- stand-in Tripjack ----------
const calls = [];
const bookings = new Map(); // bookingId -> { status, pnr, amount }
const plan = { book: 'ok', confirm: 'ok', holdAllowed: true, dobRequired: false, passport: false, cancel: 'SUCCESS', refundable: 3000, fareNow: null, charges: 'types' };
let nextId = 1;

const seg = (from, to, day, hh, no, isRs = false) => ({
  id: String(nextId++), dt: `${day}T${hh}:00`, at: `${day}T${String(Number(hh) + 2).padStart(2, '0')}:10`, duration: 130, isRs,
  da: { code: from, city: from === 'DEL' ? 'Delhi' : from === 'BOM' ? 'Mumbai' : 'Dubai', countryCode: from === 'DXB' ? 'AE' : 'IN', name: `${from} airport`, terminal: 'T1' },
  aa: { code: to, city: to === 'DEL' ? 'Delhi' : to === 'BOM' ? 'Mumbai' : 'Dubai', countryCode: to === 'DXB' ? 'AE' : 'IN', name: `${to} airport`, terminal: 'T2' },
  fD: { aI: { code: '6E', name: 'IndiGo', isLcc: true }, fN: no },
});
const price = (id, adult, child = 0, infant = 0) => ({
  id, fareIdentifier: 'PUBLISHED',
  fd: Object.assign(
    { ADULT: { fC: { TF: adult }, rT: 1, bI: { iB: '15 Kg', cB: '7 Kg' }, sR: 4, cc: 'ECONOMY' } },
    child ? { CHILD: { fC: { TF: child } } } : {}, infant ? { INFANT: { fC: { TF: infant } } } : {},
  ),
});
const trips = {
  ONWARD: [
    { sI: [seg('DEL', 'BOM', DAY, '06', '2001')], totalPriceList: [price('P-CHEAP', 5000, 4000, 1000), price('P-FLEX', 7000, 6000, 1000)] },
    { sI: [seg('DEL', 'BOM', DAY, '09', '2002')], totalPriceList: [price('P-MID', 6000, 5000, 1000)] },
  ],
  RETURN: [{ sI: [seg('BOM', 'DEL', BACK, '18', '2003', true)], totalPriceList: [price('P-BACK', 4500, 3500, 1000)] }],
};
const tfOf = { 'P-CHEAP': 5000, 'P-FLEX': 7000, 'P-MID': 6000, 'P-BACK': 4500, 'P-DXB': 15000 };

const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const b = body ? JSON.parse(body) : {};
    calls.push({ path: req.url, body: b, key: req.headers.apikey });
    const ok = (obj) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ status: { success: true, httpStatus: 200 }, ...obj })); };
    const fail = (code, message) => { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ status: { success: false, httpStatus: 400 }, errors: [{ errCode: String(code), message }] })); };
    const gateway = () => { res.writeHead(504, { 'Content-Type': 'text/html' }); res.end('<html><body>504 Gateway Time-out</body></html>'); };
    if (req.headers.apikey !== 'test-key') return fail(412, 'bad key');
    switch (req.url) {
      case '/fms/v1/air-search-all': {
        const q = b.searchQuery;
        if (q.routeInfos[0].toCityOrAirport.code === 'DXB') {
          return ok({ searchResult: { tripInfos: { ONWARD: [{ sI: [seg('DEL', 'DXB', DAY, '10', '1401')], totalPriceList: [price('P-DXB', 15000)] }] } } });
        }
        if (q.routeInfos[0].toCityOrAirport.code === 'IXL') return ok({ searchResult: { tripInfos: {} } });
        return ok({ searchResult: { tripInfos: q.routeInfos.length > 1 ? trips : { ONWARD: trips.ONWARD } } });
      }
      case '/fms/v1/review': {
        const id = `TJS${100000 + nextId++}`;
        const all = [...trips.ONWARD, ...trips.RETURN, { sI: [seg('DEL', 'DXB', DAY, '10', '1401')], totalPriceList: [price('P-DXB', 15000)] }];
        const chosen = b.priceIds.map((p) => all.find((t) => t.totalPriceList.some((x) => x.id === p)));
        if (chosen.some((t) => !t)) return fail(1001, 'Fare not available');
        const pax = 1; // the tests price per adult; TF below is per party as Tripjack sends it
        const tf = b.priceIds.reduce((s, p) => s + tfOf[p], 0) * pax;
        bookings.set(id, { status: 'IN_PROGRESS', amount: tf });
        return ok({
          bookingId: id,
          tripInfos: chosen.map((t) => ({ ...t, totalPriceList: t.totalPriceList.filter((x) => b.priceIds.includes(x.id)) })),
          totalPriceInfo: { totalFareDetail: { fC: { TF: tf } } },
          conditions: { isBA: plan.holdAllowed, st: 840, dob: plan.dobRequired ? { adobr: true, cdobr: true, idobr: true } : {}, pcs: plan.passport ? { pm: true, pped: true } : {} },
        });
      }
      case '/oms/v1/air/book': {
        const bk = bookings.get(b.bookingId);
        if (!bk) return fail(1002, 'Unknown booking');
        if (plan.dobRequired && b.travellerInfo.some((t) => !t.dob)) return fail(810, 'DOB missing');
        if (b.paymentInfos) {
          if (plan.book === 'refuse') { bk.status = 'FAILED'; return fail(2001, 'Seats sold out'); }
          if (plan.book === 'lost') { bk.status = 'SUCCESS'; bk.pnr = 'LOST01'; return gateway(); }
          if (plan.book === 'lost-pending') { bk.status = 'PENDING'; return gateway(); }
          bk.status = 'SUCCESS'; bk.pnr = `PNR${String(nextId++).padStart(3, '0')}`;
        } else {
          bk.status = 'ON_HOLD'; bk.pnr = `HLD${String(nextId++).padStart(3, '0')}`;
        }
        bk.travellers = b.travellerInfo;
        return ok({ bookingId: b.bookingId });
      }
      case '/oms/v1/booking-details': {
        const bk = bookings.get(b.bookingId);
        if (!bk) return fail(1002, 'Unknown booking');
        return ok({
          order: { bookingId: b.bookingId, status: bk.status, amount: plan.fareNow || bk.amount },
          itemInfos: { AIR: { travellerInfos: (bk.travellers || [{}]).map(() => ({ pnrDetails: bk.pnr ? { 'DEL-BOM': bk.pnr } : {} })) } },
        });
      }
      case '/oms/v1/air/fare-validate': return ok({});
      case '/oms/v1/air/confirm-book': {
        const bk = bookings.get(b.bookingId);
        if (plan.confirm === 'refuse') return fail(2002, 'Hold expired at the airline');
        bk.status = 'SUCCESS';
        return ok({ bookingId: b.bookingId });
      }
      case '/oms/v1/air/unhold': {
        const bk = bookings.get(b.bookingId);
        if (!b.pnrs || !b.pnrs.length) return fail(1072, 'PNR list is empty');
        bk.status = 'UNCONFIRMED';
        return ok({});
      }
      case '/oms/v1/air/amendment/amendment-charges':
        if (plan.charges === 'lost') return gateway();
        if (plan.charges === 'travellers') return ok({ trips: [{ travellers: [{ fn: 'Rahul', amendmentCharges: 3303.5, refundableamount: 692, totalFare: 3995.5 }] }] });
        return ok({ trips: [{ amendmentInfo: { ADULT: { amendmentCharges: 1500, refundAmount: plan.refundable, totalFare: 4500 } } }] });
      case '/oms/v1/air/amendment/submit-amendment':
        return ok({ amendmentId: `A${b.bookingId}` });
      case '/oms/v1/air/amendment/amendment-details': {
        if (plan.cancel === 'lost') return gateway();
        return ok({ amendmentId: b.amendmentId, amendmentStatus: plan.cancel, refundableAmount: plan.refundable });
      }
      default: res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}');
    }
  });
});

(async () => {
  await new Promise((r) => fake.listen(0, r));
  Object.assign(process.env, { TRIPJACK_API_KEY: 'test-key', TRIPJACK_BASE_URL: `http://localhost:${fake.address().port}` });
  const { start, finish, check, db, ROLES } = require('./helpers');
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const c = await start();
  const agent = await c.login(...ROLES.agent);
  const admin = await c.login(...ROLES.admin);
  const agencyId = (await one('SELECT agency_id FROM users WHERE email = ?', ROLES.agent[0])).agency_id;
  const money = async () => one('SELECT wallet_balance AS w, credit_used AS u FROM agencies WHERE id = ?', agencyId);
  const spent = (a, b) => Math.round(((a.w - b.w) + (b.u - a.u)) * 100) / 100;
  await db.prepare('UPDATE agencies SET wallet_balance = 200000 WHERE id = ?').run(agencyId);
  await require('../src/db').setSetting('margin_flight', '2');
  const lastOrder = () => one('SELECT * FROM air_orders WHERE agency_id = ? ORDER BY id DESC LIMIT 1', agencyId);
  const page = async (p, who = agent) => (await c.get(p, who)).text();
  const form = (extra = {}) => ({
    ADULT_0_ti: 'Mr', ADULT_0_fN: 'Rahul', ADULT_0_lN: 'Sharma', ADULT_0_dob: '1990-04-12', email: 'trip@example.com', phone: '9876543210', ...extra,
  });
  const reviewOf = async (fields) => {
    const r = await c.post('/agent/air/review', agent, { from: 'DEL', to: 'BOM', date: DAY, trip: 'oneway', adults: '1', children: '0', infants: '0', cabin: 'ECONOMY', ...fields });
    return { r, order: await lastOrder() };
  };

  // ---------- menu, search ----------
  let html = await page('/agent');
  check('Flights shows in the agent menu when Tripjack is on', html.includes('href="/agent/air"'));
  html = await page('/agent/air');
  check('flight search form', html.includes('Search flights') && html.includes('name="from"'));
  html = await page(`/agent/air?from=del&to=bom&date=${DAY}&adults=1&children=0&infants=0&cabin=ECONOMY&trip=oneway`);
  const search = calls.filter((x) => x.path === '/fms/v1/air-search-all').pop();
  check('search sends the route, date, party and the API key', search && search.key === 'test-key' && search.body.searchQuery.routeInfos[0].fromCityOrAirport.code === 'DEL'
    && search.body.searchQuery.routeInfos[0].travelDate === DAY && search.body.searchQuery.paxInfo.ADULT === '1');
  check('results list both flights and their fares', html.includes('6E 2001') && html.includes('6E 2002') && html.includes('value="P-CHEAP"') && html.includes('value="P-FLEX"'));
  const margin = 2;
  check('fares show the agent price (Tripjack fare plus margin)', html.includes(Math.round(5000 * (1 + margin / 100)).toLocaleString('en-IN')));
  html = await page(`/agent/air?from=DEL&to=IXL&date=${DAY}&adults=1`);
  check('no flights: says so', html.includes('No flights found'));
  html = await page(`/agent/air?from=DEL&to=DEL&date=${DAY}&adults=1`);
  check('same from and to is refused before calling Tripjack', !html.includes('6E 2001') && /alert error/.test(html));
  html = await page(`/agent/air?from=DEL&to=BOM&date=${DAY}&adults=1&infants=2`);
  check('more infants than adults is refused', /alert error/.test(html) && !html.includes('6E 2001'));
  html = await page(`/agent/air?from=DEL&to=BOM&date=${DAY}&ret=${BACK}&trip=return&adults=1`);
  check('return search lists onward and return legs', html.includes('name="onward"') && html.includes('name="back"') && html.includes('6E 2003'));

  // ---------- price check ----------
  let { r, order } = await reviewOf({ onward: 'P-CHEAP' });
  check('choosing a fare prices it and opens the order', r.status === 302 && r.headers.get('location') === `/agent/air/orders/${order.id}` && order.status === 'review' && order.fare_total === 5000);
  check('agent price = Tripjack fare + flight margin', Math.abs(order.price - Math.round(5000 * (1 + margin / 100) * 100) / 100) < 0.01);
  html = await page(`/agent/air/orders/${order.id}`);
  check('order page asks for traveller names and offers Book now and Hold', html.includes('name="ADULT_0_fN"') && html.includes('Book now') && html.includes('Hold seats'));
  const other = await c.login(...ROLES.agent2);
  check("another agency can't open the order", (await c.get(`/agent/air/orders/${order.id}`, other)).status === 404);
  check("another agency can't book it", (await c.post(`/agent/air/orders/${order.id}/book`, other, form())).status !== 302 || (await lastOrder()).status === 'review');

  // ---------- book now ----------
  r = await c.post(`/agent/air/orders/${order.id}/book`, agent, form({ ADULT_0_fN: 'Rahul1' }));
  check('a name with digits is refused', /letters only/.test(await c.follow(r, agent)) && (await lastOrder()).status === 'review');
  r = await c.post(`/agent/air/orders/${order.id}/book`, agent, form({ phone: '12345' }));
  check('a bad mobile number is refused', /10-digit mobile/.test(await c.follow(r, agent)));
  let m0 = await money();
  r = await c.post(`/agent/air/orders/${order.id}/book`, agent, form());
  order = await lastOrder();
  let m1 = await money();
  const bookCall = calls.filter((x) => x.path === '/oms/v1/air/book').pop();
  check('book sends travellers, contact and payment to Tripjack', bookCall.body.bookingId === order.tj_booking_id && bookCall.body.travellerInfo[0].fN === 'Rahul'
    && bookCall.body.paymentInfos[0].amount === 5000 && bookCall.body.deliveryInfo.contacts[0] === '9876543210');
  check('order is booked with the PNR', order.status === 'booked' && /PNR\d+/.test(order.pnrs), `${order.status} ${order.pnrs}`);
  const bk = await one('SELECT * FROM bookings WHERE id = ?', order.booking_id);
  check('a booking and an invoice are made', bk && bk.status === 'confirmed' && !!(await one('SELECT id FROM invoices WHERE booking_id = ? OR quote_id = ?', bk.id, bk.quote_id)));
  check('the agent is charged once: price plus GST', Math.abs(spent(m0, m1) - (bk.paid_wallet + bk.paid_credit)) < 0.01 && bk.paid_wallet + bk.paid_credit >= order.price - 0.01, `${spent(m0, m1)}`);
  html = await c.follow(r, agent);
  check('agent sees the PNR', html.includes(JSON.parse(order.pnrs)['DEL-BOM']));
  r = await c.post(`/agent/air/orders/${order.id}/book`, agent, form());
  check('booking the same order again does nothing', (await money()).w === m1.w && (await one('SELECT COUNT(*)::int AS n FROM bookings WHERE quote_id = ?', bk.quote_id)).n === 1);
  html = await page(`/agent/bookings/${bk.id}`);
  check('the booking page points to the flight page instead of a plain cancel request', html.includes(`/agent/air/orders/${order.id}`) && !html.includes('Request cancellation</button>'));
  r = await c.post(`/agent/bookings/${bk.id}/cancel`, agent, { reason: 'x' });
  check('a plain cancellation request is refused for a flight', (await one('SELECT status FROM bookings WHERE id = ?', bk.id)).status === 'confirmed');
  html = await page('/agent/air/orders');
  check('flight bookings list shows it', html.includes(order.code) && html.includes('Booked'));

  // ---------- double click ----------
  ({ order } = await reviewOf({ onward: 'P-MID' }));
  m0 = await money();
  await Promise.all([c.post(`/agent/air/orders/${order.id}/book`, agent, form()), c.post(`/agent/air/orders/${order.id}/book`, agent, form())]);
  m1 = await money();
  order = await lastOrder();
  check('two Book clicks at once charge once and issue once',
    (await one('SELECT COUNT(*)::int AS n FROM bookings WHERE quote_id = ?', order.quote_id)).n === 1 && calls.filter((x) => x.path === '/oms/v1/air/book' && x.body.bookingId === order.tj_booking_id).length === 1
    && order.status === 'booked');

  // ---------- cancel ----------
  html = await page(`/agent/air/orders/${order.id}?cancel=1`);
  check('cancel shows Tripjack charges and the refund', html.includes('Cancellation charges') && html.includes('3,000'));
  m0 = await money();
  r = await c.post(`/agent/air/orders/${order.id}/cancel`, agent, { reason: 'Plans changed' });
  m1 = await money();
  order = await lastOrder();
  check('cancel: order cancelled and Tripjack\'s refund credited', order.status === 'cancelled' && order.refund === 3000 && Math.abs(spent(m1, m0) - 3000) < 0.01, `${order.status} ${spent(m1, m0)}`);
  check('the booking is cancelled too', (await one('SELECT status FROM bookings WHERE id = ?', order.booking_id)).status === 'cancelled');
  r = await c.post(`/agent/air/orders/${order.id}/cancel`, agent, {});
  check('cancelling twice refunds nothing more', Math.abs(spent((await money()), m1)) < 0.01);

  ({ order } = await reviewOf({ onward: 'P-CHEAP' }));
  await c.post(`/agent/air/orders/${order.id}/book`, agent, form());
  plan.charges = 'travellers';
  html = await page(`/agent/air/orders/${order.id}?cancel=1`);
  check('cancel charges sent per traveller are read', html.includes('₹3,304') && html.includes('₹692'));
  plan.charges = 'lost';
  html = await page(`/agent/air/orders/${order.id}?cancel=1`);
  check('cancel charges not answered: page still offers the cancellation', html.includes('did not send the cancellation charges') && html.includes('Cancel with the airline'));
  plan.charges = 'types';

  // Cancellation whose result is not back yet: refund only once the airline confirms.
  ({ order } = await reviewOf({ onward: 'P-CHEAP' }));
  await c.post(`/agent/air/orders/${order.id}/book`, agent, form());
  plan.cancel = 'PENDING';
  m0 = await money();
  await c.post(`/agent/air/orders/${order.id}/cancel`, agent, {});
  order = await lastOrder();
  check('pending cancellation: nothing refunded yet', order.status === 'cancelling' && Math.abs(spent(await money(), m0)) < 0.01);
  plan.cancel = 'SUCCESS';
  await c.post(`/agent/air/orders/${order.id}/refresh`, agent, {});
  order = await lastOrder();
  check('check status: confirmed cancellation is refunded', order.status === 'cancelled' && Math.abs(spent(m0, await money()) + 3000) < 0.01);

  // ---------- airline refuses ----------
  ({ order } = await reviewOf({ onward: 'P-CHEAP' }));
  plan.book = 'refuse';
  m0 = await money();
  r = await c.post(`/agent/air/orders/${order.id}/book`, agent, form());
  html = await c.follow(r, agent);
  order = await lastOrder();
  check('airline refuses: order failed, full amount back, agent told', order.status === 'failed' && Math.abs(spent(m0, await money())) < 0.01 && html.includes('Seats sold out'));
  check('its booking is cancelled', (await one('SELECT status FROM bookings WHERE id = ?', order.booking_id)).status === 'cancelled');

  // ---------- Tripjack's answer lost ----------
  ({ order } = await reviewOf({ onward: 'P-CHEAP' }));
  plan.book = 'lost';
  r = await c.post(`/agent/air/orders/${order.id}/book`, agent, form());
  order = await lastOrder();
  check('answer lost but Tripjack issued: order booked', order.status === 'booked' && order.pnrs.includes('LOST01'));
  ({ order } = await reviewOf({ onward: 'P-CHEAP' }));
  plan.book = 'lost-pending';
  m0 = await money();
  r = await c.post(`/agent/air/orders/${order.id}/book`, agent, form());
  html = await c.follow(r, agent);
  order = await lastOrder();
  check('answer lost and still pending: kept for checking, money held, agent told', order.status === 'unknown' && spent(m0, await money()) > 0 && /checking with the airline/.test(html));
  check('admin is told to check it', !!(await one("SELECT id FROM notifications WHERE agency_id IS NULL AND link = ?", `/admin/air/${order.id}`)));
  bookings.get(order.tj_booking_id).status = 'FAILED';
  await c.post(`/admin/air/${order.id}/refresh`, admin, {});
  order = await lastOrder();
  check('admin check: failed at Tripjack → full refund', order.status === 'failed' && Math.abs(spent(m0, await money())) < 0.01);
  plan.book = 'ok';

  // ---------- hold, confirm, release ----------
  ({ order } = await reviewOf({ onward: 'P-FLEX' }));
  m0 = await money();
  r = await c.post(`/agent/air/orders/${order.id}/hold`, agent, form());
  order = await lastOrder();
  check('hold: seats held, PNR shown, nothing charged', order.status === 'held' && order.pnrs.includes('HLD') && Math.abs(spent(m0, await money())) < 0.01);
  check('hold is sent without payment', !calls.filter((x) => x.path === '/oms/v1/air/book').pop().body.paymentInfos);
  plan.fareNow = 7300;
  r = await c.post(`/agent/air/orders/${order.id}/confirm`, agent, {});
  html = await c.follow(r, agent);
  order = await lastOrder();
  check('fare changed on the hold: agent told the new price, nothing charged', order.status === 'held' && order.fare_total === 7300 && /changed the fare/.test(html) && Math.abs(spent(m0, await money())) < 0.01);
  r = await c.post(`/agent/air/orders/${order.id}/confirm`, agent, {});
  order = await lastOrder();
  const confirmCall = calls.filter((x) => x.path === '/oms/v1/air/confirm-book').pop();
  check('confirm: charged at the new price and ticket issued', order.status === 'booked' && confirmCall.body.paymentInfos[0].amount === 7300 && spent(m0, await money()) >= order.price - 0.01);
  plan.fareNow = null;

  ({ order } = await reviewOf({ onward: 'P-FLEX' }));
  await c.post(`/agent/air/orders/${order.id}/hold`, agent, form());
  m0 = await money();
  await c.post(`/agent/air/orders/${order.id}/release`, agent, {});
  order = await lastOrder();
  const unhold = calls.filter((x) => x.path === '/oms/v1/air/unhold').pop();
  check('release: hold released with its PNR, nothing charged', order.status === 'released' && unhold.body.pnrs.length === 1 && Math.abs(spent(m0, await money())) < 0.01);

  ({ order } = await reviewOf({ onward: 'P-FLEX' }));
  await c.post(`/agent/air/orders/${order.id}/hold`, agent, form());
  bookings.get(order.tj_booking_id).status = 'UNCONFIRMED';
  m0 = await money();
  r = await c.post(`/agent/air/orders/${order.id}/confirm`, agent, {});
  order = await lastOrder();
  check('confirming a hold the airline dropped: released, nothing charged', order.status === 'released' && Math.abs(spent(m0, await money())) < 0.01);

  plan.holdAllowed = false;
  ({ order } = await reviewOf({ onward: 'P-FLEX' }));
  html = await page(`/agent/air/orders/${order.id}`);
  r = await c.post(`/agent/air/orders/${order.id}/hold`, agent, form());
  check('fares that can\'t be held: no Hold button and hold refused', !html.includes('Hold seats') && (await lastOrder()).status === 'review');
  plan.holdAllowed = true;

  // ---------- rules from the price check ----------
  plan.dobRequired = true;
  ({ order } = await reviewOf({ onward: 'P-CHEAP', adults: '1', children: '1', infants: '1' }));
  html = await page(`/agent/air/orders/${order.id}`);
  check('family: a block for each traveller with DOB required', html.includes('name="CHILD_0_fN"') && html.includes('name="INFANT_0_fN"') && /name="INFANT_0_dob" max="[^"]+" required/.test(html));
  const fam = (extra) => form({ CHILD_0_ti: 'Master', CHILD_0_fN: 'Aarav', CHILD_0_lN: 'Sharma', CHILD_0_dob: D(-365 * 6), INFANT_0_ti: 'Ms', INFANT_0_fN: 'Siya', INFANT_0_lN: 'Sharma', INFANT_0_dob: D(-200), ...extra });
  r = await c.post(`/agent/air/orders/${order.id}/book`, agent, fam({ INFANT_0_dob: D(-365 * 3) }));
  check('an infant aged 2+ on the travel date is refused', /under 2/.test(await c.follow(r, agent)));
  r = await c.post(`/agent/air/orders/${order.id}/book`, agent, fam({ CHILD_0_dob: '' }));
  check('missing child DOB is refused when the airline needs it', /date of birth/.test(await c.follow(r, agent)));
  r = await c.post(`/agent/air/orders/${order.id}/book`, agent, fam());
  order = await lastOrder();
  check('family booked with each DOB sent', order.status === 'booked' && calls.filter((x) => x.path === '/oms/v1/air/book').pop().body.travellerInfo.every((t) => t.dob));
  plan.dobRequired = false;

  plan.passport = true;
  r = await c.post('/agent/air/review', agent, { from: 'DEL', to: 'DXB', date: DAY, trip: 'oneway', adults: '1', cabin: 'ECONOMY', onward: 'P-DXB' });
  order = await lastOrder();
  html = await page(`/agent/air/orders/${order.id}`);
  check('international: passport asked', html.includes('name="ADULT_0_pNum"'));
  r = await c.post(`/agent/air/orders/${order.id}/book`, agent, form({ ADULT_0_pNum: 'Z1234567', ADULT_0_eD: D(20), ADULT_0_pNat: 'IN' }));
  check('passport expiring before the trip is refused', /passport expiry/.test(await c.follow(r, agent)));
  r = await c.post(`/agent/air/orders/${order.id}/book`, agent, form({ ADULT_0_pNum: 'z1234567', ADULT_0_eD: D(2000), ADULT_0_pNat: 'in' }));
  order = await lastOrder();
  const intl = calls.filter((x) => x.path === '/oms/v1/air/book').pop().body.travellerInfo[0];
  check('international booked with the passport; quote marked international', order.status === 'booked' && intl.pNum === 'Z1234567' && intl.pNat === 'IN'
    && (await one('SELECT is_international FROM quotes WHERE id = ?', order.quote_id)).is_international === 1);
  plan.passport = false;

  // ---------- expiry ----------
  ({ order } = await reviewOf({ onward: 'P-CHEAP' }));
  await db.prepare("UPDATE air_orders SET price_valid_until = '2000-01-01 00:00:00' WHERE id = ?").run(order.id);
  const before = calls.length;
  r = await c.post(`/agent/air/orders/${order.id}/book`, agent, form());
  html = await page(`/agent/air/orders/${order.id}`);
  check('an expired fare is not booked and asks to search again', (await lastOrder()).status === 'review' && calls.length === before && html.includes('This fare has expired'));

  // ---------- admin ----------
  html = await page('/admin/air', admin);
  check('admin sees live flights with agency and Tripjack ref', html.includes('Skyline') && html.includes(order.tj_booking_id) === false && html.includes('TJS'));
  const anyBooked = await one("SELECT * FROM air_orders WHERE status = 'booked' ORDER BY id DESC LIMIT 1");
  html = await page(`/admin/air/${anyBooked.id}`, admin);
  check('admin flight page shows the PNR and travellers', html.includes(JSON.parse(anyBooked.pnrs)['DEL-BOM'] || 'x') && html.includes('Sharma'));
  html = await page(`/admin/bookings/${anyBooked.booking_id}`, admin);
  check('admin booking page warns it is a live flight', html.includes('Live flight (Tripjack)'));
  check('agents cannot open the admin flight pages', (await c.get('/admin/air', agent)).status !== 200);

  // ---------- switched off ----------
  delete process.env.TRIPJACK_API_KEY;
  html = await page('/agent/air');
  check('without a key: no Flights menu item and a friendly page', !html.includes('href="/agent/air"') && html.includes('not switched on'));

  fake.close();
  finish(c);
})().catch((e) => { console.error(e); process.exit(1); });
