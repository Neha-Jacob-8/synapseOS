/**
 * HTTP authentication and authorization plumbing.
 *
 * Lives in `shared/` because every module's `interface/` layer needs the
 * decorators and every request goes through the guards — putting them in the
 * identity module would force every other module's controllers to import
 * identity's internals, which the boundary rules (correctly) forbid.
 *
 * The IMPLEMENTATIONS these depend on — `AccessTokenVerifier`, `AuditTrail`,
 * `SubjectDirectory` — are ports declared in `shared/kernel` and bound by the
 * identity and audit modules. Nothing here knows how a token is signed or
 * where an audit entry goes.
 */

export * from './auth.decorators';
export * from './workspace-scoped-query.dto';
export * from './authenticated.guard';
export * from './capability.guard';
export * from './password-rotation.guard';
export * from './workspace-scope.guard';
