/**
 * @synapseos/contracts
 *
 * Cross-workspace contracts shared between the API and out-of-process workers.
 *
 * SCOPE NOTE (see IMPLEMENTATION_PLAN.md §2.5): this package is NOT the
 * frontend contract. The frontend is built externally in Google AI Studio and
 * consumes `openapi.json`, generated from the API's validation decorators.
 *
 * What belongs here: BullMQ queue names and job payload schemas, and anything
 * else that must stay in lockstep across process boundaries. Today every
 * worker runs inside the API process; keeping the contract here means one can
 * be lifted out without renegotiating its payloads.
 */

export * from './jobs';
