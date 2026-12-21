// Live flights through Tripjack: search, price check, hold, book, confirm a hold, release, cancel.
//
// Money: the agent pays VaayuTrip the Tripjack fare plus VaayuTrip's flight margin (Settings), from wallet then credit,
// through the normal quote → booking → invoice path (services.bookQuote). Tripjack is paid from VaayuTrip's own
// Tripjack balance. The agent is charged BEFORE Tripjack is asked to issue the ticket; if Tripjack says no, the charge
// is refunded at once. If Tripjack's answer is lost (timeout), the order is checked with Tripjack before anything else.
// On a cancellation the agent gets back what Tripjack refunds; VaayuTrip's margin is not refunded.
const { one, all, run, getSettings, notify } = require('./db');
const { round2, code } = require('./util');
const { marginPct } = require('./products');
const tj = require('./tripjack');
const svc = require('./services');

const { AppError } = svc;
const PAX_TYPES = ['ADULT', 'CHILD', 'INFANT'];
const CABINS = { ECONOMY: 'Economy', PREMIUM_ECONOMY: 'Premium economy', BUSINESS: 'Business', FIRST: 'First' };
const TITLES = { ADULT: ['Mr', 'Mrs', 'Ms'], CHILD: ['Master', 'Ms'], INFANT: ['Master', 'Ms'] };
const REFUND = { 0: 'Non-refundable', 1: 'Refundable', 2: 'Partly refundable' };

// Common airports for the search form (any 3-letter IATA code is accepted).
const AIRPORTS = [
  ['DEL', 'New Delhi'], ['BOM', 'Mumbai'], ['BLR', 'Bengaluru'], ['MAA', 'Chennai'], ['CCU', 'Kolkata'], ['HYD', 'Hyderabad'], ['AMD', 'Ahmedabad'],
  ['PNQ', 'Pune'], ['GOI', 'Goa (Dabolim)'], ['GOX', 'Goa (Mopa)'], ['COK', 'Kochi'], ['TRV', 'Thiruvananthapuram'], ['JAI', 'Jaipur'], ['LKO', 'Lucknow'],
  ['ATQ', 'Amritsar'], ['IXC', 'Chandigarh'], ['SXR', 'Srinagar'], ['IXL', 'Leh'], ['GAU', 'Guwahati'], ['IXB', 'Bagdogra'], ['PAT', 'Patna'],
  ['VNS', 'Varanasi'], ['BBI', 'Bhubaneswar'], ['IXZ', 'Port Blair'], ['UDR', 'Udaipur'], ['IDR', 'Indore'], ['NAG', 'Nagpur'], ['DED', 'Dehradun'],
  ['DXB', 'Dubai'], ['AUH', 'Abu Dhabi'], ['SHJ', 'Sharjah'], ['DOH', 'Doha'], ['MCT', 'Muscat'], ['BAH', 'Bahrain'], ['JED', 'Jeddah'], ['RUH', 'Riyadh'],
  ['DPS', 'Bali (Denpasar)'], ['SGN', 'Ho Chi Minh City'], ['HAN', 'Hanoi'], ['DAD', 'Da Nang'], ['PNH', 'Phnom Penh'], ['REP', 'Siem Reap'],
  ['BKK', 'Bangkok'], ['HKT', 'Phuket'], ['SIN', 'Singapore'], ['KUL', 'Kuala Lumpur'], ['MLE', 'Male (Maldives)'], ['CMB', 'Colombo'], ['KTM', 'Kathmandu'],
  ['HKG', 'Hong Kong'], ['NRT', 'Tokyo Narita'], ['ICN', 'Seoul'], ['SYD', 'Sydney'], ['MEL', 'Melbourne'], ['IST', 'Istanbul'],
  ['LHR', 'London Heathrow'], ['LGW', 'London Gatwick'], ['MAN', 'Manchester'], ['EDI', 'Edinburgh'], ['CDG', 'Paris'], ['AMS', 'Amsterdam'],
  ['FRA', 'Frankfurt'], ['MUC', 'Munich'], ['ZRH', 'Zurich'], ['GVA', 'Geneva'], ['VIE', 'Vienna'], ['PRG', 'Prague'], ['FCO', 'Rome'],
  ['MXP', 'Milan'], ['BCN', 'Barcelona'], ['MAD', 'Madrid'], ['JFK', 'New York JFK'], ['EWR', 'Newark'], ['SFO', 'San Francisco'], ['YYZ', 'Toronto'],
];

const str = (v) => String(v ?? '').trim();
const json = (v, d = null) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '') && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const indiaToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
const nowSql = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const inSeconds = (s) => new Date(Date.now() + s * 1000).toISOString().slice(0, 19).replace('T', ' ');

// ---------- search ----------

/** Cleans the search form. Throws an AppError for anything Tripjack would refuse. */
function searchQuery(src) {
  const from = str(src.from).toUpperCase().slice(0, 3);
  const to = str(src.to).toUpperCase().slice(0, 3);
  const q = {
    from, to,
    date: str(src.date),
    ret: str(src.ret),
    trip: src.trip === 'return' ? 'return' : 'oneway',
    adults: Math.max(1, Math.min(9, parseInt(src.adults, 10) || 1)),
    children: Math.max(0, Math.min(8, parseInt(src.children, 10) || 0)),
    infants: Math.max(0, Math.min(4, parseInt(src.infants, 10) || 0)),
    cabin: CABINS[src.cabin] ? src.cabin : 'ECONOMY',
    direct: src.direct === '1' || src.direct === 'on',
  };
  if (q.trip === 'oneway') q.ret = '';
  return q;
}

function checkQuery(q) {
  if (!/^[A-Z]{3}$/.test(q.from) || !/^[A-Z]{3}$/.test(q.to)) throw new AppError('Enter the 3-letter airport codes for From and To (for example DEL and BOM).');
  if (q.from === q.to) throw new AppError('From and To are the same airport.');
  if (!isDay(q.date) || q.date < indiaToday()) throw new AppError('Choose a travel date from today onwards.');
  if (q.trip === 'return' && (!isDay(q.ret) || q.ret < q.date)) throw new AppError('Choose a return date on or after the travel date.');
  if (q.adults + q.children > 9) throw new AppError('At most 9 travellers (adults and children) per booking.');
  if (q.infants > q.adults) throw new AppError('Each infant must travel with an adult: no more infants than adults.');
}

const paxOf = (q) => ({ ADULT: q.adults, CHILD: q.children, INFANT: q.infants });

function segment(s) {
  return {
    from: s.da.code, fromCity: s.da.city, fromCountry: s.da.countryCode || '', toCountry: s.aa.countryCode || '', fromName: s.da.name, fromTerminal: s.da.terminal || '',
    to: s.aa.code, toCity: s.aa.city, toName: s.aa.name, toTerminal: s.aa.terminal || '',
    dep: s.dt, arr: s.at, duration: s.duration || 0,
    airline: s.fD.aI.name, airlineCode: s.fD.aI.code, flight: `${s.fD.aI.code} ${s.fD.fN}`, lcc: Boolean(s.fD.aI.isLcc),
    isReturn: Boolean(s.isRs),
  };
}

/** One fare option of a flight: totals for the whole party, Tripjack's and the agent's (with VaayuTrip's margin). */
function fareOption(p, pax, margin) {
  const per = Object.fromEntries(PAX_TYPES.map((t) => [t, p.fd[t] ? Number(p.fd[t].fC.TF) || 0 : 0]));
  const tf = round2(PAX_TYPES.reduce((s, t) => s + per[t] * (pax[t] || 0), 0));
  const a = p.fd.ADULT || {};
  return {
    id: p.id,
    type: p.fareIdentifier || 'PUBLISHED',
    tf,
    price: round2(tf * (1 + margin / 100)),
    perAdult: round2(per.ADULT * (1 + margin / 100)),
    refund: REFUND[a.rT] || '',
    checkin: (a.bI && a.bI.iB) || '',
    cabinBag: (a.bI && a.bI.cB) || '',
    seats: a.sR || null,
    meal: a.mI ? 'Free meal' : '',
    cabin: a.cc || '',
  };
}

function journey(trip, pax, margin) {
  const segs = trip.sI.map(segment);
  const fares = trip.totalPriceList.map((p) => fareOption(p, pax, margin)).sort((x, y) => x.price - y.price);
  const out = segs.filter((s) => !s.isReturn);
  const back = segs.filter((s) => s.isReturn);
  const leg = (list) => (list.length ? {
    dep: list[0].dep, arr: list[list.length - 1].arr, from: list[0].from, to: list[list.length - 1].to,
    stops: list.length - 1, via: list.slice(0, -1).map((s) => s.to),
    minutes: Math.round((Date.parse(`${list[list.length - 1].arr}Z`) - Date.parse(`${list[0].dep}Z`)) / 60000) || list.reduce((m, s) => m + s.duration, 0),
  } : null);
  return {
    segs, out: leg(out), back: leg(back), fares,
    airlines: [...new Set(segs.map((s) => s.airline))],
    airlineCode: segs[0].airlineCode,
    flights: segs.map((s) => s.flight),
    from: fares[0] ? fares[0].price : 0,
  };
}

/** Searches Tripjack. Returns { q, groups: { ONWARD?, RETURN?, COMBO? } } with journeys sorted by price. */
async function search(q) {
  checkQuery(q);
  const routes = [{ fromCityOrAirport: { code: q.from }, toCityOrAirport: { code: q.to }, travelDate: q.date }];
  if (q.trip === 'return') routes.push({ fromCityOrAirport: { code: q.to }, toCityOrAirport: { code: q.from }, travelDate: q.ret });
  // A search changes nothing at Tripjack, so a gateway error is tried once more before the agent sees it.
  const ask = () => tj.call('/fms/v1/air-search-all', {
    searchQuery: {
      cabinClass: q.cabin,
      paxInfo: { ADULT: String(q.adults), CHILD: String(q.children), INFANT: String(q.infants) },
      routeInfos: routes,
      searchModifiers: q.direct ? { isDirectFlight: true, isConnectingFlight: false } : { isDirectFlight: true, isConnectingFlight: true },
    },
  }, { timeout: 90000 });
  let r;
  try {
    r = await ask();
  } catch (e) {
    if (!(e instanceof tj.TripjackError) || !e.uncertain) throw e;
    try {
      r = await ask();
    } catch (e2) {
      if (e2 instanceof tj.TripjackError && e2.uncertain) throw new AppError('The airlines are slow to answer right now. Try the search again in a minute.');
      throw e2;
    }
  }
  const margin = marginPct('flight', await getSettings());
  const groups = {};
  for (const [k, list] of Object.entries((r.searchResult && r.searchResult.tripInfos) || {})) {
    groups[k] = list.map((t) => journey(t, paxOf(q), margin)).filter((j) => j.fares.length).sort((a, b) => a.from - b.from);
  }
  return { q, groups };
}

// ---------- price check (review) ----------

function requirementsOf(c = {}) {
  const dob = c.dob || {};
  const pcs = c.pcs || {};
  return {
    // pcs.dobe: the airline wants every traveller's date of birth (full-service carriers on international routes).
    dob: { ADULT: Boolean(dob.adobr || pcs.dobe), CHILD: Boolean(dob.cdobr || pcs.dobe), INFANT: Boolean(dob.idobr || pcs.dobe) },
    passport: Boolean(pcs.pm || pcs.pped || c.ipa),
    passportIssueDate: Boolean(pcs.pid),
    hold: Boolean(c.isBA),
    gst: Boolean(c.gst && c.gst.igm),
    nameMax: (c.anlm && c.anlm.fN) || 32,
    validSeconds: Number(c.st) || 600,
  };
}

/** Asks Tripjack to price the chosen fares and saves the order (status review). Returns the order id. */
async function review(user, agency, priceIds, q) {
  const ids = [].concat(priceIds).map(str).filter(Boolean).slice(0, 2);
  if (!ids.length) throw new AppError('Choose a fare first.');
  checkQuery(q);
  const r = await tj.call('/fms/v1/review', { priceIds: ids }, { timeout: 90000 });
  if (!r.bookingId) throw new AppError('Tripjack did not confirm this fare. Search again.');
  const margin = marginPct('flight', await getSettings());
  const segs = (r.tripInfos || []).flatMap((t) => t.sI.map(segment));
  const fc = r.totalPriceInfo.totalFareDetail.fC;
  const tf = round2(Number(fc.TF) || 0);
  const req = requirementsOf(r.conditions);
  // Low-cost airlines don't ask for passports through Tripjack even abroad, but the traveller needs one at the airport.
  const abroad = (r.tripInfos || []).some((t) => t.sI.some((x) => (x.da.countryCode && x.da.countryCode !== 'IN') || (x.aa.countryCode && x.aa.countryCode !== 'IN')));
  if (abroad) req.passport = true;
  const pax = paxOf(q);
  const fares = (r.tripInfos || []).flatMap((t) => t.totalPriceList || []);
  const a = fares[0] && fares[0].fd && fares[0].fd.ADULT ? fares[0].fd.ADULT : {};
  const first = segs[0];
  const last = segs.filter((s) => !s.isReturn).pop() || first;
  const title = `${first.from} → ${last.to}${q.trip === 'return' ? ` → ${first.from}` : ''} · ${[...new Set(segs.map((s) => s.flight))].join(', ')}`;
  return (await run(
    `INSERT INTO air_orders (agency_id, user_id, code, tj_booking_id, status, title, travel_date, return_date, pax, segments, fare_total, price, margin_pct,
       requirements, fare_info, alerts, price_valid_until)
     VALUES (?, ?, ?, ?, 'review', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    agency.id, user.id, code('FL'), r.bookingId, title, q.date, q.ret || null, JSON.stringify(pax), JSON.stringify(segs), tf, round2(tf * (1 + margin / 100)), margin,
    JSON.stringify(req), JSON.stringify({ refund: REFUND[a.rT] || '', checkin: (a.bI && a.bI.iB) || '', cabinBag: (a.bI && a.bI.cB) || '', type: (fares[0] && fares[0].fareIdentifier) || '', cabin: CABINS[q.cabin] }),
    JSON.stringify((r.alerts || []).map((x) => ({
      type: x.type, old: x.oldFare, now: x.newFare,
      changes: Object.values(x.miscAlert || {}).flat().map((m) => ({ key: m.key, old: m.oldValue, now: m.newValue })),
    }))), inSeconds(req.validSeconds - 30),
  )).lastInsertRowid;
}

// ---------- orders ----------

const present = (o) => o && {
  ...o,
  pax: json(o.pax, {}),
  segments: json(o.segments, []),
  requirements: json(o.requirements, {}),
  fareInfo: json(o.fare_info, {}),
  alerts: json(o.alerts, []),
  travellers: json(o.travellers, []),
  contact: json(o.contact, {}),
  pnrs: json(o.pnrs, {}),
  priceValid: o.status === 'review' && o.price_valid_until > nowSql(),
};

async function getOrder(id, agencyId) {
  return present(agencyId ? await one('SELECT * FROM air_orders WHERE id = ? AND agency_id = ?', id, agencyId) : await one('SELECT * FROM air_orders WHERE id = ?', id));
}

const NAME = /^[A-Za-z][A-Za-z ]*$/;
const PASSPORT = /^[A-Z0-9]{6,12}$/;
function ageOn(dob, day) {
  const [y, m, d] = dob.split('-').map(Number);
  const [ty, tm, td] = day.split('-').map(Number);
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
}

/** Reads travellers and contact from the form; throws an AppError naming the first problem. */
function travellersFrom(order, body) {
  const req = order.requirements;
  const list = [];
  for (const t of PAX_TYPES) {
    for (let i = 0; i < (order.pax[t] || 0); i++) {
      const g = (k) => str(body[`${t}_${i}_${k}`]);
      const label = `${t === 'ADULT' ? 'Adult' : t === 'CHILD' ? 'Child' : 'Infant'} ${i + 1}`;
      const p = { pt: t, ti: g('ti'), fN: g('fN').replace(/\s+/g, ' '), lN: g('lN').replace(/\s+/g, ' ') };
      if (!TITLES[t].includes(p.ti)) throw new AppError(`${label}: choose a title.`);
      if (!NAME.test(p.fN) || !NAME.test(p.lN)) throw new AppError(`${label}: first and last name, letters only, as on the ID.`);
      if (p.fN.length + p.lN.length > (req.nameMax || 32) * 2) throw new AppError(`${label}: the name is too long for the airline.`);
      const dob = g('dob');
      if (dob || req.dob[t]) {
        if (!isDay(dob) || dob >= indiaToday()) throw new AppError(`${label}: enter the date of birth.`);
        const age = ageOn(dob, order.travel_date);
        if (t === 'INFANT' && age >= 2) throw new AppError(`${label} must be under 2 on the travel date.`);
        if (t === 'CHILD' && (age < 2 || age >= 12)) throw new AppError(`${label} must be 2 to 11 years old on the travel date.`);
        if (t === 'ADULT' && age < 12) throw new AppError(`${label} must be 12 or older on the travel date.`);
        p.dob = dob;
      }
      const pNum = g('pNum').toUpperCase().replace(/\s+/g, '');
      if (pNum || req.passport) {
        if (!PASSPORT.test(pNum)) throw new AppError(`${label}: enter the passport number.`);
        const eD = g('eD');
        if (!isDay(eD) || eD <= (order.return_date || order.travel_date)) throw new AppError(`${label}: the passport expiry date must be after the trip.`);
        const pNat = g('pNat').toUpperCase().slice(0, 2) || 'IN';
        if (!/^[A-Z]{2}$/.test(pNat)) throw new AppError(`${label}: passport nationality as a 2-letter country code (IN for India).`);
        Object.assign(p, { pNum, eD, pNat });
        const pid = g('pid');
        if (pid || req.passportIssueDate) {
          if (!isDay(pid) || pid > indiaToday()) throw new AppError(`${label}: enter the passport issue date.`);
          p.pid = pid;
        }
      }
      list.push(p);
    }
  }
  const email = str(body.email).toLowerCase();
  const phone = str(body.phone).replace(/[^\d]/g, '').slice(-10);
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new AppError('Enter an email for the e-ticket.');
  if (!/^[6-9]\d{9}$/.test(phone)) throw new AppError('Enter a 10-digit mobile number for flight updates.');
  return { travellers: list, contact: { email, phone } };
}

const tjTravellers = (list) => list.map((p) => {
  const o = { ti: p.ti, fN: p.fN, lN: p.lN, pt: p.pt };
  if (p.dob) o.dob = p.dob;
  if (p.pNum) Object.assign(o, { pNum: p.pNum, eD: p.eD, pNat: p.pNat }, p.pid ? { pid: p.pid } : {});
  return o;
});

async function fromTripjack(order) {
  const d = await tj.call('/oms/v1/booking-details', { bookingId: order.tj_booking_id, requirePaxPricing: true }, { timeout: 70000 });
  const air = (d.itemInfos && d.itemInfos.AIR) || {};
  const pnrs = {};
  for (const t of air.travellerInfos || []) Object.assign(pnrs, t.pnrDetails || {});
  const holdUntil = JSON.stringify(d).match(/"(?:holdTimeLimit|timeLimit|ticketingTimeLimit)"\s*:\s*"([^"]+)"/);
  return { status: d.order && d.order.status, amount: d.order && d.order.amount, pnrs, holdUntil: holdUntil ? holdUntil[1] : null };
}

async function save(id, fields) {
  const keys = Object.keys(fields);
  await run(`UPDATE air_orders SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`,
    ...keys.map((k) => (fields[k] !== null && typeof fields[k] === 'object' ? JSON.stringify(fields[k]) : fields[k])), id);
}

/** Moves an order from one status to the next only if it is still in the first one, so a double click or a second tab can't charge twice. */
async function claim(order, from, to) {
  const r = await run("UPDATE air_orders SET status = ?, updated_at = datetime('now') WHERE id = ? AND status = ?", to, order.id, from);
  if (!r.changes) throw new AppError('This booking is already being processed. Refresh the page in a moment.');
  order.status = to;
}

/** Makes the quote that carries the flight through the normal booking, invoice and refund paths. */
async function quoteFor(order, agency) {
  if (order.quote_id) return order.quote_id;
  const { travellers } = order;
  const lead = travellers[0] ? `${travellers[0].fN} ${travellers[0].lN}` : '';
  const quoteId = await svc.createQuote(agency, {
    title: `Flight ${order.title}${lead ? ` — ${lead}` : ''}`, travelDate: order.travel_date,
    adults: order.pax.ADULT || 1, children: order.pax.CHILD || 0, infants: order.pax.INFANT || 0,
  });
  const segs = order.segments.map((s) => `${s.flight} ${s.from}→${s.to} ${s.dep.replace('T', ' ')}`).join('; ');
  await svc.addQuoteItem(quoteId, {
    type: 'flight', title: `Air ticket ${order.title}`, description: `${segs}. ${travellers.length} traveller(s): ${travellers.map((t) => `${t.ti} ${t.fN} ${t.lN}`).join(', ')}`,
    supplier: 'vaayu', net: order.price, qty: 1,
  });
  const abroad = order.segments.some((s) => (s.fromCountry && s.fromCountry !== 'IN') || (s.toCountry && s.toCountry !== 'IN'));
  await run('UPDATE quotes SET is_international = ? WHERE id = ?', abroad ? 1 : 0, quoteId);
  await save(order.id, { quote_id: quoteId });
  return quoteId;
}

/** Charges the agent through the normal booking path; returns the booking id. */
async function charge(order, agency) {
  const quoteId = await quoteFor(order, agency);
  const bookingId = await svc.bookQuote(agency.id, quoteId, { skipApproval: true, quiet: true });
  await save(order.id, { booking_id: bookingId });
  return bookingId;
}

async function refundAll(order, bookingId, why) {
  const b = await one('SELECT * FROM bookings WHERE id = ?', bookingId);
  if (!b || b.status === 'cancelled') return;
  await run('UPDATE bookings SET cancel_reason = ? WHERE id = ?', why, bookingId);
  await svc.approveCancellation(bookingId, round2(b.paid_wallet + b.paid_credit), { quiet: true });
  await notify(order.agency_id, 'Flight not booked', `${order.title}: ${why} The full amount is back in your wallet/credit.`, `/agent/air/orders/${order.id}`);
}

async function ticketed(order, agency, bookingId) {
  let info = null;
  try { info = await fromTripjack(order); } catch { /* the booking stands; PNRs show after a refresh */ }
  await save(order.id, { status: 'booked', pnrs: (info && info.pnrs) || {}, note: null });
  const pnr = info && Object.values(info.pnrs)[0];
  await notify(order.agency_id, 'Flight booked', `${order.title} is booked${pnr ? `, PNR ${pnr}` : ''}.`, `/agent/air/orders/${order.id}`);
  await notify(null, 'New flight booking', `${agency.name} booked ${order.title}${pnr ? ` (PNR ${pnr})` : ''}.`, `/admin/bookings/${bookingId}`);
}

/**
 * The agent's money is taken, then Tripjack is asked to issue. Settles the order from Tripjack's answer:
 * booked, refunded (Tripjack said no), or "unknown" for VaayuTrip operations when Tripjack's answer was lost.
 */
async function issue(order, agency, bookingId, request) {
  try {
    await request();
  } catch (e) {
    if (!(e instanceof tj.TripjackError)) throw e;
    if (e.uncertain) {
      let info = null;
      try { info = await fromTripjack(order); } catch { /* still unknown */ }
      if (info && info.status === 'SUCCESS') return ticketed(order, agency, bookingId);
      if (!info || ['PENDING', 'IN_PROGRESS', 'ON_HOLD', 'PAYMENT_SUCCESS'].includes(info.status)) {
        await save(order.id, { status: 'unknown', note: `${e.message} Tripjack status: ${info ? info.status : 'not known'}.` });
        await notify(null, 'Flight booking needs checking', `${agency.name}: ${order.title} (${order.tj_booking_id}). Tripjack did not answer; the agent has paid. Check it in Tripjack.`, `/admin/air/${order.id}`);
        throw new AppError('Tripjack is taking long to confirm. You have been charged; VaayuTrip is checking with the airline and will update this booking soon.');
      }
    }
    await refundAll(order, bookingId, `Tripjack could not issue the ticket (${e.message}).`);
    await save(order.id, { status: 'failed', note: e.message });
    throw new AppError(`The airline did not issue the ticket: ${e.message} Nothing was charged: the full amount is back.`);
  }
  return ticketed(order, agency, bookingId);
}

/** Book now (pay and issue) or hold (no payment yet). */
async function book(user, agency, orderId, body, { hold = false } = {}) {
  const order = await getOrder(orderId, agency.id);
  if (!order || order.status !== 'review') throw new AppError('This fare is no longer open. Search again.');
  if (!order.priceValid) throw new AppError('This fare has expired (fares are held for about 14 minutes). Search again.');
  if (hold && !order.requirements.hold) throw new AppError('This airline does not allow holding this fare. Book it now or choose another flight.');
  const { travellers, contact } = travellersFrom(order, body);
  await claim(order, 'review', hold ? 'holding' : 'booking');
  await save(order.id, { travellers, contact });
  Object.assign(order, { travellers, contact });
  const request = (payment) => tj.call('/oms/v1/air/book', {
    bookingId: order.tj_booking_id, travellerInfo: tjTravellers(travellers),
    deliveryInfo: { emails: [contact.email], contacts: [contact.phone] },
    ...(payment ? { paymentInfos: [{ amount: order.fare_total }] } : {}),
  }, { timeout: 90000 });

  if (hold) {
    try {
      await request(false);
    } catch (e) {
      if (e instanceof tj.TripjackError && !e.uncertain) {
        await save(order.id, { status: 'review', note: e.message });
        throw new AppError(`The airline did not hold the seats: ${e.message}`);
      }
      if (!(e instanceof tj.TripjackError)) {
        await save(order.id, { status: 'review' });
        throw e;
      }
    }
    let info = null;
    try { info = await fromTripjack(order); } catch { /* checked again on the order page */ }
    if (info && info.status && info.status !== 'ON_HOLD') {
      await save(order.id, { status: 'review', note: `Tripjack status ${info.status}` });
      throw new AppError(`The airline did not hold the seats (status ${info.status}). Book it now or search again.`);
    }
    await save(order.id, { status: 'held', pnrs: (info && info.pnrs) || {}, hold_until: (info && info.holdUntil) || null, note: null });
    await notify(agency.id, 'Seats on hold', `${order.title} is on hold. Pay and confirm before the airline releases it.`, `/agent/air/orders/${order.id}`);
    return order.id;
  }

  let bookingId;
  try {
    bookingId = await charge(order, agency);
  } catch (e) {
    await save(order.id, { status: 'review' });
    throw e;
  }
  await issue(order, agency, bookingId, () => request(true));
  return order.id;
}

/** Pays for a held booking and asks Tripjack to issue it. */
async function confirmHold(user, agency, orderId) {
  const order = await getOrder(orderId, agency.id);
  if (!order || order.status !== 'held') throw new AppError('This booking is not on hold.');
  await tj.call('/oms/v1/air/fare-validate', { bookingId: order.tj_booking_id }, { timeout: 70000 });
  const info = await fromTripjack(order);
  if (info.status !== 'ON_HOLD') {
    await save(order.id, { status: 'released', note: `Tripjack status ${info.status}` });
    throw new AppError('The airline has released this hold. Search again to book.');
  }
  // Pay what Tripjack asks now; if the fare went up, the agent's price goes up by the same amount plus margin.
  const amount = round2(Number(info.amount) || order.fare_total);
  if (Math.abs(amount - order.fare_total) > 0.5) {
    const price = round2(amount * (1 + order.margin_pct / 100));
    await save(order.id, { fare_total: amount, price, note: `Fare changed from ${order.fare_total} to ${amount}` });
    throw new AppError(`The airline changed the fare to ₹${price.toLocaleString('en-IN')} (was ₹${order.price.toLocaleString('en-IN')}). Check it and confirm again.`);
  }
  await claim(order, 'held', 'booking');
  let bookingId;
  try {
    bookingId = await charge(order, agency);
  } catch (e) {
    await save(order.id, { status: 'held' });
    throw e;
  }
  await issue(order, agency, bookingId, () => tj.call('/oms/v1/air/confirm-book', { bookingId: order.tj_booking_id, paymentInfos: [{ amount }] }, { timeout: 90000 }));
  return order.id;
}

async function release(user, agency, orderId) {
  const order = await getOrder(orderId, agency.id);
  if (!order || order.status !== 'held') throw new AppError('This booking is not on hold.');
  let pnrs = Object.values(order.pnrs);
  if (!pnrs.length) pnrs = Object.values((await fromTripjack(order)).pnrs);
  await tj.call('/oms/v1/air/unhold', { bookingId: order.tj_booking_id, pnrs }, { timeout: 70000 });
  await save(order.id, { status: 'released', note: null });
}

/** What cancelling would cost: { charges, refund, fare } in rupees, from Tripjack (refund = what the agent gets back). */
async function cancelCharges(order) {
  const ask = () => tj.call('/oms/v1/air/amendment/amendment-charges', { bookingId: order.tj_booking_id, type: 'CANCELLATION', remarks: 'Cancellation quote' }, { timeout: 70000 });
  let r;
  try {
    r = await ask();
  } catch (e) {
    if (!(e instanceof tj.TripjackError)) throw e;
    if (!e.uncertain) return { error: e.message };
    try { r = await ask(); } catch (e2) {
      if (!(e2 instanceof tj.TripjackError)) throw e2;
      return { error: 'Tripjack did not send the cancellation charges just now.' };
    }
  }
  let charges = 0; let refund = 0; let fare = 0;
  for (const t of r.trips || []) {
    // Per traveller (as amendment-details sends it), or per passenger type with one traveller's amounts.
    for (const x of t.travellers || []) {
      charges += Number(x.amendmentCharges) || 0;
      refund += Number(x.refundableamount ?? x.refundAmount) || 0;
      fare += Number(x.totalFare) || 0;
    }
    if (!(t.travellers || []).length) {
      for (const [pt, a] of Object.entries(t.amendmentInfo || {})) {
        const n = order.pax[pt] || 1;
        charges += (Number(a.amendmentCharges) || 0) * n;
        refund += (Number(a.refundAmount ?? a.refundableamount) || 0) * n;
        fare += (Number(a.totalFare) || 0) * n;
      }
    }
  }
  return { charges: round2(charges), refund: round2(refund), fare: round2(fare) };
}

async function settleCancel(order, amendment) {
  const refund = round2(Number(amendment.refundableAmount) || 0);
  if (amendment.amendmentStatus === 'SUCCESS') {
    if (order.booking_id) {
      await run('UPDATE bookings SET cancel_reason = COALESCE(cancel_reason, ?) WHERE id = ?', 'Flight cancelled with the airline', order.booking_id);
      await svc.approveCancellation(order.booking_id, refund, { quiet: true });
    }
    await save(order.id, { status: 'cancelled', refund, note: null });
    await notify(order.agency_id, 'Flight cancelled', `${order.title}: cancelled. ₹${refund.toLocaleString('en-IN')} refunded.`, `/agent/air/orders/${order.id}`);
    return 'cancelled';
  }
  if (/REJECT|FAIL/.test(amendment.amendmentStatus || '')) {
    await save(order.id, { status: 'booked', note: `Cancellation ${amendment.amendmentStatus.toLowerCase()} by the airline.` });
    return 'rejected';
  }
  return 'pending';
}

/** Cancels a booked flight with the airline and refunds what Tripjack refunds. */
async function cancel(user, agency, orderId, reason) {
  const order = await getOrder(orderId, agency.id);
  if (!order || order.status !== 'booked') throw new AppError('Only booked flights can be cancelled here.');
  await claim(order, 'booked', 'cancelling');
  let r;
  try {
    r = await tj.call('/oms/v1/air/amendment/submit-amendment', { bookingId: order.tj_booking_id, type: 'CANCELLATION', remarks: (reason || 'Cancelled by the agent').slice(0, 200) }, { timeout: 90000 });
  } catch (e) {
    if (!(e instanceof tj.TripjackError) || !e.uncertain) await save(order.id, { status: 'booked' });
    else await notify(null, 'Flight cancellation needs checking', `${agency.name}: ${order.title} (${order.tj_booking_id}). Tripjack did not answer the cancellation. Check it in Tripjack.`, `/admin/air/${order.id}`);
    throw e;
  }
  if (!r.amendmentId) {
    await save(order.id, { status: 'booked' });
    throw new AppError('Tripjack did not accept the cancellation. Try again or contact VaayuTrip support.');
  }
  await save(order.id, { amendment_id: String(r.amendmentId) });
  if (order.booking_id) await run("UPDATE bookings SET status = 'cancel_requested', cancel_reason = ? WHERE id = ?", (reason || 'Cancelled by the agent').slice(0, 200), order.booking_id);
  let d = null;
  try { d = await tj.call('/oms/v1/air/amendment/amendment-details', { amendmentId: r.amendmentId }, { timeout: 70000 }); } catch { /* checked again later */ }
  return d ? settleCancel({ ...order, amendment_id: r.amendmentId }, d) : 'pending';
}

/** Re-reads an order from Tripjack (held, unknown or cancelling ones). Returns the new status. */
async function refresh(orderId, agencyId) {
  const order = await getOrder(orderId, agencyId);
  if (!order) throw new AppError('Not found');
  if (order.status === 'cancelling' && order.amendment_id) {
    const d = await tj.call('/oms/v1/air/amendment/amendment-details', { amendmentId: order.amendment_id }, { timeout: 70000 });
    const s = await settleCancel(order, d);
    return s === 'pending' ? 'cancelling' : s === 'cancelled' ? 'cancelled' : 'booked';
  }
  if (!['held', 'unknown', 'booked'].includes(order.status)) return order.status;
  const info = await fromTripjack(order);
  if (order.status === 'held' && info.status !== 'ON_HOLD') {
    await save(order.id, { status: 'released', note: `Released by the airline (status ${info.status}).` });
    return 'released';
  }
  if (order.status === 'unknown' && info.status === 'SUCCESS') {
    await ticketed(order, await one('SELECT * FROM agencies WHERE id = ?', order.agency_id), order.booking_id);
    return 'booked';
  }
  if (order.status === 'unknown' && ['FAILED', 'ABORTED', 'UNCONFIRMED', 'CANCELLED'].includes(info.status)) {
    if (order.booking_id) await refundAll(order, order.booking_id, `The airline did not issue the ticket (status ${info.status}).`);
    await save(order.id, { status: 'failed', note: `Tripjack status ${info.status}` });
    return 'failed';
  }
  await save(order.id, { pnrs: Object.keys(info.pnrs).length ? info.pnrs : order.pnrs, hold_until: info.holdUntil || order.hold_until });
  return order.status;
}

const STATUS = {
  review: 'Fare checked', holding: 'Holding…', held: 'On hold', booking: 'Booking…', booked: 'Booked', failed: 'Not booked',
  released: 'Hold released', cancelling: 'Cancellation in progress', cancelled: 'Cancelled', unknown: 'Being checked',
};

async function ordersOf(agencyId, { limit = 50 } = {}) {
  return (await all("SELECT * FROM air_orders WHERE agency_id = ? AND status <> 'review' ORDER BY id DESC LIMIT ?", agencyId, limit)).map(present);
}

module.exports = {
  AIRPORTS, CABINS, TITLES, PAX_TYPES, STATUS, searchQuery, search, review, getOrder, book, confirmHold, release, cancelCharges, cancel, refresh, ordersOf, present,
};
