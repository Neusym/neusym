import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * review #6: the event depth of the delivery being handled, across awaits, per async call chain.
 * A commit made while handling an event sits at least this deep, whatever context it goes through,
 * so a handler cannot restart its chain's count by committing through an older, shallower context
 * (a root context it cached, or a helper's).
 */
const deliveryDepth = new AsyncLocalStorage<number>();

export function runInDelivery<T>(depth: number, fn: () => T): T {
  return deliveryDepth.run(depth, fn);
}

export function currentDeliveryDepth(): number {
  return deliveryDepth.getStore() ?? 0;
}
