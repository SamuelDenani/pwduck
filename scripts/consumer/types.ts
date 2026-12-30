import { type ClientStore, openStore } from "@pwduck/client";
import { pwduckScope, routeSync, type ScopeClass } from "@pwduck/cloudflare";
import { createHttp, type Http, type QueryState } from "@pwduck/http";
import { idempotent, type SqlDatabase, sqlIdempotency } from "@pwduck/http/server";
import { createNodeServer, type NodeOptions, openDatabase } from "@pwduck/node";
import type { ClientFrame } from "@pwduck/protocol";
import { type Mutator, memoryStorage, type Storage } from "@pwduck/server";
import { storageContract } from "@pwduck/server/testing";
import { registerApp } from "@pwduck/sw";
import { buildServiceWorker } from "@pwduck/sw/build";

const http: Promise<Http> = createHttp({ name: "types", user: null });
http.then((client) => {
  const query = client.query({
    key: ["n"],
    request: () => new Request("https://api.test"),
    parse: async (response) => (await response.json()) as number,
    maxAgeMs: 1,
  });
  query.subscribe((state: QueryState<number>) => state.data?.toFixed());
  // @ts-expect-error a mutation has to say it is idempotent
  client.mutation({ name: "x", request: () => new Request("https://api.test") });
});

// The database of the Node adapter is one the idempotent wrapper takes.
const db: SqlDatabase = openDatabase(":memory:");
idempotent(() => ({}), sqlIdempotency(db), { user: "none" });

export type All = [ClientStore, ScopeClass, NodeOptions, ClientFrame, Mutator, Storage];
export const used = [
  openStore,
  pwduckScope,
  routeSync,
  createNodeServer,
  memoryStorage,
  storageContract,
  registerApp,
  buildServiceWorker,
];
