import { AsyncLocalStorage } from 'node:async_hooks';
import { StoreError } from '@neusym/sdk';
import type { CompositionPlan, RuntimeContext, TenantBinding } from '@neusym/sdk';
import type { ContextIssuer } from './context-binding.js';
import { currentGuardPhase } from './guard-phase.js';

/** A call to a kit's port being handled: the kit whose port was called, and the kit that called it. */
interface PortCallFrame {
  readonly provider: string;
  readonly caller: string;
}

/**
 * The kit-port call being handled on this async chain. Only a kit port facade enters it, around the
 * provider's method, naming the consumer the facade was made for. It is module-private: neither a kit
 * nor a host can enter it with a caller of its choosing.
 */
const portCall = new AsyncLocalStorage<PortCallFrame>();

/**
 * `handles.callerKitId` of kit `providerKitId`: the kit whose call to one of its ports is being
 * handled on this async chain. A frame for a call to another kit's port answers `undefined`, so a
 * third kit's callback that a provider runs while handling a call does not read that call's caller.
 */
export function currentPortCaller(providerKitId: string): string | undefined {
  const frame = portCall.getStore();
  return frame !== undefined && frame.provider === providerKitId ? frame.caller : undefined;
}

/** Host-managed driver lifecycle methods: never exposed on kit facades. */
const DRIVER_LIFECYCLE_METHODS: ReadonlySet<PropertyKey> = new Set(['close', 'flush', 'start', 'stop']);

/** Binds `tenantId` into `args` as `binding` says, or refuses a call naming another tenant (review #2). */
function bindTenant(port: string, member: string, binding: TenantBinding, args: unknown[], tenantId: string): void {
  if (binding === 'none' || binding === 'platform' || 'ctx' in binding) return;
  const refuse = (named: unknown): StoreError =>
    new StoreError(
      'CONTEXT_TENANT_MISMATCH',
      `${port} ${member}() named tenant ${JSON.stringify(named)} for a context of tenant "${tenantId}".`,
      { port, member, tenantId, named }
    );
  if (binding.field === undefined) {
    if (args[binding.arg] !== tenantId) throw refuse(args[binding.arg]);
    return;
  }
  const field = binding.field;
  const bound = (value: unknown): Record<string, unknown> => {
    if (value === undefined || value === null) return { [field]: tenantId };
    if (typeof value !== 'object' || Array.isArray(value)) throw refuse(undefined);
    // contract review #6: the driver always gets a copy, read once (a getter or proxy answers once,
    // into a plain data property), with the tenant set on the copy. Handing on the caller's own
    // object let a getter show the check one tenant and the driver another.
    const copy: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    const named = copy[field];
    if (named !== undefined && named !== tenantId) throw refuse(named);
    copy[field] = tenantId;
    return copy;
  };
  if (binding.each === true) {
    const list = args[binding.arg];
    if (!Array.isArray(list)) throw refuse(undefined);
    // The driver gets a new plain array, each index read once, never the caller's: an own or
    // subclass `map` could hand back unbound items, a proxy could show the check one element and
    // the driver another, and `map` keeps holes the driver would read as missing items.
    const length = list.length;
    const copies: Record<string, unknown>[] = [];
    for (let i = 0; i < length; i++) {
      const item: unknown = list[i];
      // An element of a batch is a record; a hole or a missing one is refused, not invented.
      if (item === undefined || item === null) throw refuse(undefined);
      copies[i] = bound(item);
    }
    args[binding.arg] = copies;
    return;
  }
  args[binding.arg] = bound(args[binding.arg]);
}

/** Refuses a call to `port`'s `member` while a guard's Phase 1 runs (it may call only `readMembers`). */
function assertNotInGuardPhase(port: string, member: PropertyKey): void {
  const frame = currentGuardPhase();
  if (frame) {
    throw Object.assign(
      new Error(
        `${port} ${String(member)}() called while guard "${frame.kitId}:${frame.stage}" on "${frame.point}" is being evaluated. Guard Phase 1 is read-only; only the port's readMembers may be called.`
      ),
      { code: 'PHASE1_WRITE_FORBIDDEN', port, member: String(member), ...frame }
    );
  }
}

/**
 * A frozen facade over a driver for kits: only the members its port contract declares
 * (`allowedMembers`), never host lifecycle methods (`close`/`flush`/`start`/`stop`), object fields
 * (raw stores, options), or undeclared own function fields (such as `fetchFn`). There is no
 * fallback without a members list: a TS-`private` method or field is a plain property at runtime,
 * so only an explicit allowlist can keep driver internals (tokens, helpers) away from kits.
 */
function methodFacade(
  port: string,
  instance: unknown,
  allowedMembers: readonly string[],
  readMembers: readonly string[] = [],
  /**
   * review #2: for a tenant-bound port, what each member becomes on the kit's facade (`undefined`
   * leaves it off); called with the guard-checked method.
   */
  bindMember?: (member: string, method: (...args: unknown[]) => unknown) => ((...args: unknown[]) => unknown) | undefined
): object {
  if (instance === null || typeof instance !== 'object') return Object.freeze({});
  const allow = new Set<PropertyKey>(allowedMembers);
  const reads = new Set<PropertyKey>(readMembers);
  const facade: Record<PropertyKey, unknown> = {};
  const seen = new Set<PropertyKey>();
  for (let level: object | null = instance; level && level !== Object.prototype; level = Object.getPrototypeOf(level)) {
    for (const key of Reflect.ownKeys(level)) {
      if (key === 'constructor' || seen.has(key) || DRIVER_LIFECYCLE_METHODS.has(key)) continue;
      if (!allow.has(key)) continue;
      seen.add(key);
      // Read through the instance (not the descriptor), so a proxy or getter answers as it would to a caller.
      const value: unknown = Reflect.get(instance, key, instance);
      if (typeof value === 'function') {
        const method = (value as (...args: unknown[]) => unknown).bind(instance);
        // review #5: a guard's Phase 1 is read-only through drivers too, not only through the store.
        const checkedMethod = reads.has(key)
          ? method
          : (...args: unknown[]) => {
              assertNotInGuardPhase(port, key);
              return method(...args);
            };
        if (bindMember === undefined) {
          facade[key] = checkedMethod;
        } else {
          const bound = bindMember(String(key), checkedMethod);
          if (bound !== undefined) facade[key] = bound;
        }
      } else if (value === null || ['string', 'number', 'boolean', 'bigint', 'undefined'].includes(typeof value)) {
        facade[key] = value;
      } else if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
        facade[key] = Object.freeze([...value]);
      }
    }
  }
  return Object.freeze(facade);
}

/**
 * What a facade hands on for a member that is not a method: a primitive, or a frozen copy of a list of
 * strings (as `methodFacade` does). Anything else (the provider's config object, a map it keeps) would
 * let a consumer change what every other kit shares, so it reads as `undefined`.
 */
function inertMemberValue(value: unknown): unknown {
  if (value === null || ['string', 'number', 'boolean', 'bigint', 'undefined', 'symbol'].includes(typeof value)) {
    return value;
  }
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return Object.freeze([...value]);
  return undefined;
}

/**
 * What a kit gets for another kit's port (review #1): a frozen object whose methods are the provider's,
 * bound to it, and whose other members read through to it. A consumer cannot replace a method (an
 * authorization check, say) on its facade or on the provider every kit shares, nor reach a mutable
 * object of the provider's through a member: those read through as `inertMemberValue` allows, checked
 * on every read since a member may change. Each call's first argument goes through `latch` (review #4):
 * a context the caller narrowed reaches the provider bound to that narrowing, so the provider cannot
 * widen it back. The provider's method then runs in the `call` frame, which names the consumer the
 * facade was made for to the provider (`handles.callerKitId`).
 */
function kitPortFacade(
  port: string,
  instance: unknown,
  latch: (arg: unknown) => unknown,
  call: PortCallFrame,
  /** contract review #20: the contract's `hostMembers`, which kits never get. */
  hostOnly: ReadonlySet<PropertyKey> = new Set(),
  /**
   * The contract's `readMembers`, when it lists them: while a guard's Phase 1 runs, only these may be
   * called (review #5, as on driver ports). A contract without the list leaves every member callable;
   * the provider's own store view still refuses its writes there.
   */
  reads?: ReadonlySet<PropertyKey>
): unknown {
  if (instance === null || typeof instance !== 'object') return instance;
  const facade: Record<PropertyKey, unknown> = {};
  const seen = new Set<PropertyKey>();
  for (let level: object | null = instance; level && level !== Object.prototype; level = Object.getPrototypeOf(level)) {
    for (const key of Reflect.ownKeys(level)) {
      if (key === 'constructor' || seen.has(key) || hostOnly.has(key)) continue;
      seen.add(key);
      const value: unknown = Reflect.get(instance, key, instance);
      if (typeof value === 'function') {
        const method = (value as (...args: unknown[]) => unknown).bind(instance);
        const readOnlyChecked = reads !== undefined && !reads.has(key);
        Object.defineProperty(facade, key, {
          value: (...args: unknown[]) => {
            if (readOnlyChecked) assertNotInGuardPhase(port, key);
            if (args.length === 0) return portCall.run(call, () => method());
            // The latch runs outside the frame: it is the kernel's check, not the provider's work.
            const first = latch(args[0]);
            const rest = args.slice(1);
            return portCall.run(call, () => method(first, ...rest));
          },
          enumerable: true,
          writable: false,
          configurable: false,
        });
      } else {
        Object.defineProperty(facade, key, {
          get: () => inertMemberValue(Reflect.get(instance, key, instance)),
          enumerable: true,
          configurable: false,
        });
      }
    }
  }
  return Object.freeze(facade);
}

/**
 * The ports a kernel serves (drivers bound to theirs, kits' provided ports) and the facades kits get
 * for them. One per kernel; the host reads the ports themselves through `Kernel.getPort`.
 */
export class PortRegistry {
  private readonly ports = new Map<string, unknown>();
  /**
   * Ports bound to drivers (as opposed to provided by kits), and the facades kits get for them: one
   * per port and kit, since a facade checks contexts in the name of the kit it was made for.
   */
  private readonly driverPorts = new Set<string>();
  private readonly driverFacades = new Map<string, object>();
  /**
   * The frozen facades kits get for kit-provided ports (review #1): one per port and consumer kit,
   * since each names its consumer to the provider (`handles.callerKitId`).
   */
  private readonly kitFacades = new Map<string, unknown>();
  /** The kit that provides each kit-provided port. */
  private readonly providers = new Map<string, string>();
  /** The read-only views made for consumers that are not kits, one per port and consumer. */
  private readonly readOnlyViews = new Map<string, object>();

  constructor(
    private readonly plan: CompositionPlan,
    private readonly contexts: ContextIssuer
  ) {}

  /** Binds a driver's instance to its port. */
  bindDriver(port: string, instance: unknown): void {
    this.ports.set(port, instance);
    this.driverPorts.add(port);
  }

  /** Registers a port kit `providerKitId` provides. */
  provide(port: string, value: unknown, providerKitId: string): void {
    this.ports.set(port, value);
    this.providers.set(port, providerKitId);
  }

  /**
   * `Kernel.readOnlyPortView`: the facade a kit would get, made for `consumerId`, cut down to the
   * contract's `readMembers`. Only for a port a kit provides: a driver port (a vault, a model) stays
   * with the host. `undefined` when nothing provides the port or its contract lists no read members.
   */
  readOnlyView<T>(port: string, consumerId: string): T | undefined {
    if (this.driverPorts.has(port) || !this.ports.has(port)) return undefined;
    const reads = this.plan.portContracts.get(port)?.readMembers;
    if (reads === undefined || reads.length === 0) return undefined;
    const key = `${port}\u0000${consumerId}`;
    let view = this.readOnlyViews.get(key);
    if (view === undefined) {
      const facade = this.kitPort<Record<string, unknown>>(port, consumerId)!;
      const members: Record<string, unknown> = {};
      for (const member of reads) {
        const value = facade[member];
        if (typeof value === 'function') members[member] = value;
      }
      view = Object.freeze(members);
      this.readOnlyViews.set(key, view);
    }
    return view as T;
  }

  /** The port itself (a driver or a kit's port object), for the host. */
  get(port: string): unknown {
    return this.ports.get(port);
  }

  /** The port itself, or a throw when nothing provides it (`Kernel.requirePort`, a kit's `requirePort`). */
  require(port: string): unknown {
    if (!this.ports.has(port)) {
      throw new Error(`Required port "${port}" is not available in this kernel.`);
    }
    return this.ports.get(port);
  }

  /** What kits get for `port`: a kit's port as a frozen facade, a driver as a method-only facade. */
  kitPort<T>(port: string, kitId: string): T | undefined {
    const value = this.ports.get(port);
    if (value === undefined) return undefined;
    if (!this.driverPorts.has(port)) {
      const kitKey = `${port}\u0000${kitId}`;
      let facade = this.kitFacades.get(kitKey);
      if (facade === undefined) {
        const contract = this.plan.portContracts.get(port);
        // Every port that is not a driver's was registered with its provider (`provide`).
        const provider = this.providers.get(port) as string;
        facade = kitPortFacade(
          port,
          value,
          (arg) => this.contexts.latchedContext(arg, port),
          { provider, caller: kitId },
          new Set<PropertyKey>(contract?.hostMembers ?? []),
          contract?.readMembers !== undefined ? new Set<PropertyKey>(contract.readMembers) : undefined
        );
        this.kitFacades.set(kitKey, facade);
      }
      return facade as T;
    }
    const contract = this.plan.portContracts.get(port);
    const binding = contract?.tenantBinding;
    // A tenant-bound port's facade differs by whether the kit may use its platform members, and names
    // the kit in the errors its context checks throw, so each kit gets its own.
    const platform = binding !== undefined && this.plan.contextIssuerGrants?.has(kitId) === true;
    const facadeKey = binding === undefined ? port : `${port}\u0000${kitId}`;
    let facade = this.driverFacades.get(facadeKey);
    if (!facade) {
      // review #2, phase 3: a driver reaches kits only tenant-bound and context-first.
      if (binding === undefined) {
        throw new StoreError(
          'PORT_TENANT_BINDING_UNDECLARED',
          `Driver port "${port}" declares no "tenantBinding" in its contract, so kits cannot be handed it: say for each member how it binds the caller's tenant (see docs/design/driver-tenant-facades.md).`,
          { port }
        );
      }
      const members = contract?.members;
      if (members === undefined) {
        throw new StoreError(
          'PORT_MEMBERS_UNDECLARED',
          `Driver port "${port}" declares no "members" in its contract, so kits cannot be handed it: list the methods and fields kits may use in the contract's "members".`,
          { port }
        );
      }
      facade = methodFacade(
        port,
        value,
        members,
        contract?.readMembers,
        binding === undefined
          ? undefined
          : (member, method) => {
              const b = Object.hasOwn(binding, member) ? binding[member] : undefined;
              if (b === undefined || (b === 'platform' && !platform)) return undefined;
              if (typeof b === 'object' && 'ctx' in b) {
                // The member takes the caller's context itself: checked in place, shape unchanged.
                return (...args: unknown[]) => {
                  args[b.ctx] = this.contexts.checkedContext(args[b.ctx] as RuntimeContext, kitId);
                  return method(...args);
                };
              }
              // review #2: context-first; the context is checked like storeFor's, then its tenant bound.
              return (ctx: unknown, ...args: unknown[]) => {
                const checked = this.contexts.checkedContext(ctx as RuntimeContext, kitId);
                bindTenant(port, member, b, args, checked.tenantId);
                return method(...args);
              };
            }
      );
      this.driverFacades.set(facadeKey, facade);
    }
    return facade as T;
  }
}
