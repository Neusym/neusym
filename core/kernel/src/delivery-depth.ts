import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * review #6: the event depth of the delivery being handled, across awaits, per async call chain.
 * A commit made while handling an event sits at least this deep, whatever context it goes through,
 * so a handler cannot restart its chain's count by committing through an older, shallower context
 * (a root context it cached, or a helper's).
 */
const deliveryDepth = new AsyncLocalStorage<number>();

/**
 * Runs `fn` as part of handling a delivery at `depth`. The kernel enters it for every listener; a host
 * re-enters it for work the async chain lost track of (an isolated kit's call back to the host), so
 * what that work commits still sits at least this deep.
 */
export function runInDelivery<T>(depth: number, fn: () => T): T {
  return deliveryDepth.run(depth, fn);
}

/** The depth of the delivery being handled on this async chain, or 0 outside any delivery. */
export function currentDeliveryDepth(): number {
  return deliveryDepth.getStore() ?? 0;
}
