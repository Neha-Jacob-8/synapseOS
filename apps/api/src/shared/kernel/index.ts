/**
 * Shared kernel — primitives every module may depend on.
 *
 * Rule: nothing here may import from a feature module (enforced by the
 * `boundaries/element-types` rule in eslint.config.mjs). If something in here
 * needs to know about tasks or meetings, it does not belong in the kernel.
 *
 * NOT here yet: `WorkspaceScope`. It is deliberately deferred to Phase 1, where
 * it lands together with `AccessPolicy` and the audit log. A stubbed version of
 * a security primitive is worse than none — it invites call sites to depend on
 * a shape that has no enforcement behind it. See IMPLEMENTATION_PLAN.md §3.1.
 */

export * from './result';
export * from './identifiers';
export * from './domain-event';
export * from './clock';
export * from './errors';
