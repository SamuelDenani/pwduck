import { type AppOptions, type Auth, type Mutator, Rejection } from "@pwduck/server";

/** The app every adapter under test has to run. */
export const mutators: Record<string, Mutator> = {
  add(context, args) {
    // Permission is read from the state at apply time, not from when the command was queued.
    if (context.get(`banned/${context.user}`)) throw new Rejection("forbidden");
    context.put(`item/${args as string}`, context.clientId);
  },
  reject(context) {
    context.put("half", true);
    throw new Rejection("no");
  },
  ban(context, args) {
    context.put(`banned/${args as string}`, true);
  },
  revoke(context, args) {
    context.revoke(args as string);
  },
  crash(context) {
    context.put("half", true);
    throw new Error("bug");
  },
};

/** `scope-n` are the ones the suite uses. Anything else is unknown to the server. */
export const scopes = Array.from({ length: 40 }, (_, i) => `scope-${i + 1}`);

export const appOptions: AppOptions = {
  mutators,
  appVersion: "v2",
  keepChanges: 3,
  // Small, so a handful of items takes several parts.
  snapshotPartSize: 80,
  onError: () => {},
};

/**
 * Test only: the user comes from the query or a header, `session` names the login (one per user
 * when left out) and `ttl` sets its length.
 */
export const auth: Auth = {
  authenticate(request) {
    const url = new URL(request.url);
    const user = url.searchParams.get("user") ?? request.headers.get("authorization");
    const ttl = url.searchParams.get("ttl");
    if (!user) return undefined;
    const session = url.searchParams.get("session") ?? user;
    return { user, session, ...(ttl ? { expiresAt: Date.now() + Number(ttl) } : {}) };
  },
  origins: ["https://app.example"],
};
