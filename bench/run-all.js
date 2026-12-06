#!/usr/bin/env node
/**
 * run-all.js — `npm run bench`: runs every benchmark and writes docs/results/* and docs/figures/*.
 * Select some with: npm run bench -- latency protocols
 */
import * as latency from './latency.js';
import * as protocols from './protocols.js';
import * as scalability from './scalability.js';
import * as encryption from './encryption.js';
import * as network from './network-conditions.js';
import * as udpTcp from './udp-vs-tcp.js';

const ALL = { latency, protocols, scalability, encryption, network, 'udp-tcp': udpTcp };
const pick = process.argv.slice(2).filter((a) => ALL[a]);
const names = pick.length ? pick : Object.keys(ALL);
const t0 = Date.now();
for (const n of names) await ALL[n].run();
console.log(
  `\nAll benchmarks done in ${Math.round((Date.now() - t0) / 1000)} s. Results: docs/results/, charts: docs/figures/`,
);
