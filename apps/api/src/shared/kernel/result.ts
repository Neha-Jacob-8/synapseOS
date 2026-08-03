/**
 * Result<T, E> — explicit success/failure without exceptions.
 *
 * Use cases return `Result` rather than throwing, so that expected failures
 * (not found, forbidden, validation) are part of the type signature and the
 * caller cannot forget to handle them. Exceptions stay for genuinely
 * exceptional conditions (a dropped DB connection), which the global error
 * filter converts into a 500.
 */

export type Result<T, E = Error> = Ok<T, E> | Err<T, E>;

export class Ok<T, E> {
  readonly _tag = 'Ok' as const;

  constructor(readonly value: T) {}

  isOk(): this is Ok<T, E> {
    return true;
  }

  isErr(): this is Err<T, E> {
    return false;
  }

  map<U>(fn: (value: T) => U): Result<U, E> {
    return new Ok(fn(this.value));
  }

  mapErr<F>(_fn: (error: E) => F): Result<T, F> {
    return new Ok<T, F>(this.value);
  }

  andThen<U>(fn: (value: T) => Result<U, E>): Result<U, E> {
    return fn(this.value);
  }

  unwrapOr(_fallback: T): T {
    return this.value;
  }

  /** Throws if called on an Err. Only for call sites that have already narrowed. */
  unwrap(): T {
    return this.value;
  }

  unwrapErr(): E {
    throw new Error(`Called unwrapErr() on an Ok: ${JSON.stringify(this.value)}`);
  }
}

export class Err<T, E> {
  readonly _tag = 'Err' as const;

  constructor(readonly error: E) {}

  isOk(): this is Ok<T, E> {
    return false;
  }

  isErr(): this is Err<T, E> {
    return true;
  }

  map<U>(_fn: (value: T) => U): Result<U, E> {
    return new Err<U, E>(this.error);
  }

  mapErr<F>(fn: (error: E) => F): Result<T, F> {
    return new Err<T, F>(fn(this.error));
  }

  andThen<U>(_fn: (value: T) => Result<U, E>): Result<U, E> {
    return new Err<U, E>(this.error);
  }

  unwrapOr(fallback: T): T {
    return fallback;
  }

  unwrap(): T {
    throw this.error instanceof Error
      ? this.error
      : new Error(`Called unwrap() on an Err: ${JSON.stringify(this.error)}`);
  }

  /**
   * The mirror of `unwrap()`. Without it, asserting on a failure means either
   * an `if (result.isErr())` dance in every test or reaching for `.error` on a
   * union that has not been narrowed.
   */
  unwrapErr(): E {
    return this.error;
  }
}

export const ok = <T, E = never>(value: T): Result<T, E> => new Ok(value);
export const err = <E, T = never>(error: E): Result<T, E> => new Err(error);

/** Collects an array of Results into a Result of an array, failing on the first Err. */
export const collect = <T, E>(results: readonly Result<T, E>[]): Result<T[], E> => {
  const values: T[] = [];
  for (const result of results) {
    if (result.isErr()) return err(result.error);
    values.push(result.value);
  }
  return ok(values);
};
