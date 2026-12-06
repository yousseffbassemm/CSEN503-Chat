/**
 * schema.js (server) — re-exports the shared message schema.
 *
 * Layer: Application. The real definitions live in /shared/protocol/schema.js so that the
 * browser client imports the *same file* — client and server can never disagree on the format.
 */
export * from '../../shared/protocol/schema.js';
export * from '../../shared/protocol/errors.js';
