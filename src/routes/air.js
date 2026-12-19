// Agent pages for live flights (Tripjack). Mounted under /agent/air by routes/agent.js, after its login and role checks.
const express = require('express');
const { audit } = require('../db');
const { requireActiveAgency, h } = require('../auth');
const air = require('../air');
const tj = require('../tripjack');
const { AppError } = require('../services');

const router = express.Router();
const id = (req) => Number(req.params.id) || 0;

// Tripjack's own failures reach the agent as a message on the page they came from.
const act = (fn) => h(async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (e) {
    if (e instanceof tj.TripjackError) throw new AppError(e.message);
    throw e;
  }
});

router.use((req, res, next) => {
  res.locals.liveFlights = tj.enabled();
  res.locals.flightTest = tj.isTest();
  next();
});

router.get('/', act(async (req, res) => {
  const q = air.searchQuery(req.query);
  let result = null;
  let error = null;
  if (req.query.from && tj.enabled()) {
    try {
      result = await air.search(q);
    } catch (e) {
      if (!(e instanceof AppError) && !(e instanceof tj.TripjackError)) throw e;
      error = e.message;
    }
  }
  res.page('agent/air', { title: 'Flights', q, result, error, airports: air.AIRPORTS, cabins: air.CABINS, STATUS: air.STATUS, recent: await air.ordersOf(req.agency.id, { limit: 5 }) });
}));

router.post('/review', requireActiveAgency, act(async (req, res) => {
  const q = air.searchQuery(req.body);
  const ids = [req.body.combo, req.body.onward, req.body.back].filter(Boolean);
  if (q.trip === 'return' && !req.body.combo && (!req.body.onward || !req.body.back)) throw new AppError('Choose both an onward and a return flight.');
  const orderId = await air.review(req.user, req.agency, ids, q);
  res.redirect(`/agent/air/orders/${orderId}`);
}));

router.get('/orders', act(async (req, res) => {
  res.page('agent/air-orders', { title: 'Flight bookings', orders: await air.ordersOf(req.agency.id, { limit: 200 }), STATUS: air.STATUS });
}));

router.get('/orders/:id', act(async (req, res, next) => {
  const order = await air.getOrder(id(req), req.agency.id);
  if (!order) return next();
  let charges = null;
  if (req.query.cancel === '1' && order.status === 'booked') charges = await air.cancelCharges(order);
  res.page('agent/air-order', { title: `Flight ${order.code}`, order, charges, STATUS: air.STATUS, TITLES: air.TITLES, PAX_TYPES: air.PAX_TYPES });
}));

const done = async (req, res, action, message) => {
  const order = await air.getOrder(id(req), req.agency.id);
  await audit(req.user, `flight.${action}`, { entity: 'air_order', id: order.id, summary: `${order.title} (${order.code}, Tripjack ${order.tj_booking_id})`, link: `/admin/air/${order.id}` });
  req.flash('success', typeof message === 'function' ? message(order) : message);
  res.redirect(`/agent/air/orders/${order.id}`);
};

router.post('/orders/:id/book', requireActiveAgency, act(async (req, res) => {
  await air.book(req.user, req.agency, id(req), req.body);
  await done(req, res, 'booked', (o) => `Flight booked${Object.values(o.pnrs)[0] ? `, PNR ${Object.values(o.pnrs)[0]}` : ''}. VaayuTrip has been paid from your wallet/credit.`);
}));

router.post('/orders/:id/hold', requireActiveAgency, act(async (req, res) => {
  await air.book(req.user, req.agency, id(req), req.body, { hold: true });
  await done(req, res, 'held', 'Seats are on hold. Nothing is charged until you confirm. The airline may release the hold, so confirm soon.');
}));

router.post('/orders/:id/confirm', requireActiveAgency, act(async (req, res) => {
  await air.confirmHold(req.user, req.agency, id(req));
  await done(req, res, 'confirmed', 'Hold confirmed and the ticket is issued. VaayuTrip has been paid from your wallet/credit.');
}));

router.post('/orders/:id/release', act(async (req, res) => {
  await air.release(req.user, req.agency, id(req));
  await done(req, res, 'released', 'The hold is released. Nothing was charged.');
}));

router.post('/orders/:id/cancel', requireActiveAgency, act(async (req, res) => {
  const outcome = await air.cancel(req.user, req.agency, id(req), String(req.body.reason || '').trim());
  await done(req, res, 'cancelled', outcome === 'cancelled' ? 'Cancelled with the airline and the refund is in your wallet/credit.'
    : outcome === 'rejected' ? 'The airline refused the cancellation. Contact VaayuTrip support.' : 'Cancellation sent to the airline. The refund follows once the airline confirms; use "Check status".');
}));

router.post('/orders/:id/refresh', act(async (req, res) => {
  const status = await air.refresh(id(req), req.agency.id);
  req.flash('success', `Checked with Tripjack: ${air.STATUS[status] || status}.`);
  res.redirect(`/agent/air/orders/${id(req)}`);
}));

module.exports = router;
