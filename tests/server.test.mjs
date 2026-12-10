// Dieselben Worker-Fälle wie tests/worker.test.mjs, aber gegen den eigenen Node-Server (server/server.mjs)
// mit SQLite statt gegen wrangler dev mit D1. Läuft als eigener Prozess parallel zu den anderen Tests.
//   npm test
process.env.WORKER_RUNTIME = "node";
await import("./worker.test.mjs");
