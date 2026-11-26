/**
 * In-memory order and idempotency repository used by checkout service and tests.
 */
export class InMemoryOrderStore {
  constructor() {
    this.ordersById = new Map();
    this.orderIdByIdempotencyKey = new Map();
    this.seq = 0;
  }

  nextOrderId() {
    this.seq += 1;
    return `ord_${String(this.seq).padStart(4, '0')}`;
  }

  getById(id) {
    return this.ordersById.get(id);
  }

  getByIdempotencyKey(key) {
    const id = this.orderIdByIdempotencyKey.get(key);
    return id ? this.ordersById.get(id) : undefined;
  }

  save(order, idempotencyKey) {
    this.ordersById.set(order.id, order);
    if (idempotencyKey) {
      this.orderIdByIdempotencyKey.set(idempotencyKey, order.id);
    }
    return order;
  }

  count() {
    return this.ordersById.size;
  }
}
