/**
 * Shared kernel — primitives every module may depend on.
 *
 * Rule: nothing here may import from a feature module (enforced by the
 * `boundaries/element-types` rule in eslint.config.mjs). If something in here
 * needs to know about tasks or meetings, it does not belong in the kernel.
 *
 * `WorkspaceScope` and `AccessPolicy` live here rather than in the identity
 * module because every module's `domain/` layer needs them, and `shared/kernel`
 * is the only thing `domain/` may import. The ports they depend on
 * (`AuditTrail`, `SubjectDirectory`) are declared alongside them; their
 * implementations live in the audit and identity modules.
 */

export * from './result';
export * from './identifiers';
export * from './domain-event';
export * from './clock';
export * from './file-storage';
export * from './embedding';
export * from './id-generator';
export * from './errors';
export * from './authority';
export * from './access-token';
export * from './workspace-scope';
