import { dukanCatalog } from '../dukanCatalog.js';
import { dukanOrders, selectOrders, ordersQueryFor, canTransitionOrder } from '../dukanOrders.js';
import { dukanBot } from '../dukanBot.js';
import { resolveCustomerWhatsappJid } from '../orderNotifications.js';
import { sendCustomerStatusOnce } from '../statusBridge.js';
import { fetchCloudOrderByExternalId, updateCloudOrderStatusService } from '../dukanCloud.js';
import { isOrderMutationAuthorized } from '../security.js';

async function resolveOrderForMutation(orderId, reqAuth) {
  const local = dukanOrders.getById(orderId);
  if (local) return { source: 'local', order: local };

  const cloudRow = await fetchCloudOrderByExternalId(orderId, {
    userId: reqAuth?.userId || null,
    isOperator: Boolean(reqAuth?.isOperator),
  });
  if (!cloudRow) return null;
  const cust = cloudRow.customer && typeof cloudRow.customer === 'object' ? cloudRow.customer : {};
  const phone = String(cloudRow.customer_phone || cust.whatsappNumber || '').replace(/\D/g, '');
  return {
    source: 'cloud',
    order: {
      rowId: cloudRow.id || null,
      id: String(cloudRow.external_id || orderId),
      userId: cloudRow.user_id || null,
      customerPhone: phone,
      customerName: cloudRow.customer_name || cust.name || 'Customer',
      customer: cust,
      items: Array.isArray(cloudRow.items) ? cloudRow.items : [],
      totalAmount: Number(cloudRow.total) || 0,
      status: cloudRow.status,
      notes: cloudRow.notes || '',
    },
  };
}

const ORDER_TRANSITIONS = {
  accept: { localStatus: 'ACCEPTED', cloudStatus: 'PREPARING', kind: 'accepted', closeChat: false },
  ready: { localStatus: 'OUT_FOR_DELIVERY', cloudStatus: 'READY_FOR_PICKUP', kind: 'atPickup', closeChat: true },
  delivered: { localStatus: 'DELIVERED', cloudStatus: 'COMPLETED', kind: 'delivered', closeChat: true },
  reject: { localStatus: 'REJECTED', cloudStatus: 'REJECTED', kind: 'rejected', closeChat: true },
};

export function registerDukanOrderRoutes(app, { getSock, broadcastSSE, mirrorOrderQuietly }) {
  // Catalog routes — strictly scoped to the authenticated shopkeeper (or operator).
  app.get('/api/dukan/catalog', (req, res) => {
    const items = dukanCatalog.getForOwner(req.auth?.userId, { isOperator: Boolean(req.auth?.isOperator) });
    res.json({ catalog: items });
  });

  app.post('/api/dukan/catalog/sync', (req, res) => {
    const { products } = req.body || {};
    if (!Array.isArray(products)) {
      return res.status(400).json({ error: 'Array of products is required' });
    }
    const updatedCatalog = dukanCatalog.syncFromStore(products, req.auth?.userId || null);
    broadcastSSE({ type: 'dukan_catalog_updated', userId: req.auth?.userId || null });
    res.json({ success: true, count: updatedCatalog.length, catalog: updatedCatalog });
  });

  app.post('/api/dukan/catalog', (req, res) => {
    const { name, category, price, unit, inStock } = req.body || {};
    if (!name || price === undefined || price === null || price === '') {
      return res.status(400).json({ error: 'Name and price are required' });
    }
    const item = dukanCatalog.addProduct({ name, category, price, unit, inStock }, req.auth?.userId || null);
    broadcastSSE({ type: 'dukan_catalog_updated', userId: req.auth?.userId || null });
    res.json({ success: true, product: item });
  });

  app.put('/api/dukan/catalog/:id', (req, res) => {
    const updated = dukanCatalog.updateProduct(req.params.id, req.body, req.auth);
    if (!updated) return res.status(404).json({ error: 'Product not found' });
    if (updated.forbidden) return res.status(403).json({ error: 'forbidden' });
    broadcastSSE({ type: 'dukan_catalog_updated', userId: updated.userId || null });
    res.json({ success: true, product: updated });
  });

  app.delete('/api/dukan/catalog/:id', (req, res) => {
    const result = dukanCatalog.deleteProduct(req.params.id, req.auth);
    if (!result?.found) return res.status(404).json({ error: 'Product not found' });
    if (result.forbidden) return res.status(403).json({ error: 'forbidden' });
    broadcastSSE({ type: 'dukan_catalog_updated', userId: req.auth?.userId || null });
    res.json({ success: true });
  });

  // Orders & Stats — scoped to the requesting account (`?scope=all` requires operator).
  app.get('/api/dukan/orders', (req, res) => {
    res.json({ orders: selectOrders(ordersQueryFor(req)) });
  });

  app.get('/api/dukan/stats', (req, res) => {
    const all = selectOrders(ordersQueryFor(req));
    const pending = all.filter((o) => o.status === 'PENDING').length;
    const accepted = all.filter(
      (o) => o.status === 'ACCEPTED' || o.status === 'PREPARING' || o.status === 'OUT_FOR_DELIVERY'
    ).length;
    const delivered = all.filter((o) => o.status === 'DELIVERED').length;
    const totalRevenue = all
      .filter((o) => o.status === 'DELIVERED' || o.status === 'ACCEPTED' || o.status === 'OUT_FOR_DELIVERY')
      .reduce((sum, o) => sum + (o.totalAmount || 0), 0);
    const catalogItems = dukanCatalog.getForOwner(req.auth?.userId, {
      isOperator: Boolean(req.auth?.isOperator),
    }).length;

    res.json({ totalOrders: all.length, pending, accepted, delivered, totalRevenue, catalogItems });
  });

  async function transitionOrderStatus(req, res, actionKey) {
    const spec = ORDER_TRANSITIONS[actionKey];
    const resolved = await resolveOrderForMutation(req.params.id, req.auth);
    if (!resolved || !isOrderMutationAuthorized(req, resolved.order)) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const existing = resolved.order;
    if (dukanOrders.isFinalStatus(existing.status)) {
      return res.status(409).json({ error: 'order_already_final', status: existing.status });
    }
    if (!canTransitionOrder(existing.status, actionKey)) {
      return res.status(409).json({ error: 'invalid_order_transition', status: existing.status, action: actionKey });
    }

    const reason = actionKey === 'reject' ? req.body?.reason || 'Item temporarily unavailable' : undefined;
    const extra = reason ? { rejectReason: reason } : undefined;
    const order =
      resolved.source === 'local'
        ? dukanOrders.updateStatus(req.params.id, spec.localStatus, extra)
        : { ...existing, status: spec.cloudStatus, ...(extra || {}), updatedAt: new Date().toISOString() };
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const sock = getSock();
    try {
      const resNotify = await sendCustomerStatusOnce({
        sock,
        order,
        kind: spec.kind,
        ...(reason ? { extra: { reason } } : {}),
        localOrders: dukanOrders,
      });
      if (spec.closeChat && resNotify.sent) {
        const targetJid = resolveCustomerWhatsappJid(order);
        if (targetJid) dukanBot.closeConversation(targetJid);
      }
    } catch (e) {
      console.error(`Failed to notify customer (${spec.kind}):`, e.message);
    }

    if (resolved.source === 'local') {
      await mirrorOrderQuietly(order);
    } else {
      await updateCloudOrderStatusService(order.id, spec.cloudStatus, reason, {
        userId: existing.userId || req.auth?.userId || null,
        isOperator: Boolean(req.auth?.isOperator),
        rowId: existing.rowId || null,
      });
    }

    broadcastSSE({ type: 'dukan_order_updated', order });
    res.json({ success: true, order });
  }

  for (const actionKey of Object.keys(ORDER_TRANSITIONS)) {
    app.post(`/api/dukan/orders/:id/${actionKey}`, (req, res) => transitionOrderStatus(req, res, actionKey));
  }
}
