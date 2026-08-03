/**
 * Token lifetimes, as a port.
 *
 * The values come from validated env, but `AppConfig` lives in
 * `shared/infrastructure` and the application layer is not allowed to import
 * it (see eslint.config.mjs). That restriction is doing real work here: use
 * cases end up depending on "how long a refresh token lives", which is a
 * policy, instead of on "there is a process environment", which is a runtime
 * detail. The module root does the binding.
 */
export abstract class AuthTokenPolicy {
  abstract readonly accessTokenTtlSeconds: number;
  abstract readonly refreshTokenTtlDays: number;
  abstract readonly temporaryPasswordTtlHours: number;
}
