/**
 * @synapseos/contracts
 *
 * Cross-workspace contracts shared between the API and out-of-process workers.
 *
 * SCOPE NOTE (see IMPLEMENTATION_PLAN.md §2.5): this package is NOT the
 * frontend contract. The frontend is built externally in Google AI Studio and
 * consumes `openapi.json`, generated from the API's validation decorators.
 *
 * What belongs here: BullMQ job payload schemas shared between `apps/api` and
 * `apps/transcription-worker`, and anything else that must stay in lockstep
 * across process boundaries inside this repo.
 */

export * from './jobs';
