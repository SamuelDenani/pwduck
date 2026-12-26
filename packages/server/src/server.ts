import {
  CLOSE,
  type ClientFrame,
  decodeClientFrame,
  encode,
  isSupportedVersion,
  type Json,
  type ServerFrame,
} from "@pwduck/protocol";
import { type ApplyOptions, applyCommand, revokedKey } from "./mutate.ts";

/** Who authentication says is there. Without `expiresAt` the session does not expire. */
export type Identity = { user: Json; expiresAt?: number };

/** What the server knows about a connection. JSON, so it survives hibernation. */
export type ConnectionState = {
  identity?: Identity;
  /** Set by `hello`. */
  clientId?: string;
  /** Whether `reauth` was already sent for the current expiry. */
  asked?: boolean;
};

export interface Connection {
  send(data: string): void;
  close(code: number): void;
  load(): ConnectionState | undefined;
  save(state: ConnectionState): void;
}

/** What the app configures, on any adapter. */
export type AppOptions = Omit<ApplyOptions, "storage"> & {
  /** Version of the app currently deployed. */
  appVersion?: string;
  /** How long before expiry the client is asked to renew. */
  reauthLeadMs?: number;
  ticketTtlMs?: number;
};

export type ServerOptions = AppOptions & {
  storage: ApplyOptions["storage"];
  /** Every open connection of this scope. */
  connections: () => Iterable<Connection>;
  /** Refuse connections with no identity. */
  requireIdentity?: boolean;
};

type Hello = Extract<ClientFrame, { type: "hello" }>;

export function createServer(options: ServerOptions) {
  const { storage, now = Date.now, reauthLeadMs = 60_000, ticketTtlMs = 45_000 } = options;
  const send = (connection: Connection, frame: ServerFrame) => connection.send(encode(frame));
  const expired = (identity?: Identity) =>
    identity?.expiresAt !== undefined && identity.expiresAt <= now();

  /** A ticket works once, and only for a short while. */
  function redeem(ticket: string) {
    return storage.transaction(() => {
      const key = `ticket:${ticket}`;
      const identity = storage.getPrivate(key, now()) as Identity | undefined;
      storage.deletePrivate(key);
      return identity;
    });
  }

  function greet(connection: Connection, hello: Hello) {
    if (!isSupportedVersion(hello.protocolVersion)) {
      return connection.close(CLOSE.unsupportedVersion);
    }
    if (storage.getPrivate(revokedKey(hello.clientId), now())) {
      return connection.close(CLOSE.revoked);
    }
    const identity =
      hello.ticket === undefined ? connection.load()?.identity : redeem(hello.ticket);
    if (!identity && (hello.ticket !== undefined || options.requireIdentity)) {
      return connection.close(CLOSE.unauthorized);
    }
    if (expired(identity)) return connection.close(CLOSE.sessionExpired);
    connection.save({ clientId: hello.clientId, ...(identity ? { identity } : {}) });

    const seq = storage.seq();
    const { cursor } = hello;
    const missed = cursor > 0 && cursor < seq ? storage.since(cursor) : [];
    // A new, too old or unknown cursor gets the whole state.
    const resumes = cursor > 0 && (cursor === seq || missed[0]?.seq === cursor + 1);
    send(connection, { type: "welcome", mode: resumes ? "resume" : "snapshot" });
    if (resumes) {
      for (const entry of missed) send(connection, { type: "patch", ...entry });
    } else {
      // shortcut: one frame for the whole scope, paginate when a scope outgrows it.
      send(connection, { type: "snapshot", seq, entries: storage.list("") });
    }
    if (options.appVersion !== undefined && options.appVersion !== hello.appVersion) {
      send(connection, { type: "appUpdate", appVersion: options.appVersion });
    }
  }

  return {
    receive(connection: Connection, data: string) {
      let frame: ClientFrame;
      try {
        frame = decodeClientFrame(data);
      } catch (error) {
        options.onError?.(error);
        return connection.close(CLOSE.invalidFrame);
      }
      if (frame.type === "hello") return greet(connection, frame);

      const state = connection.load();
      const clientId = state?.clientId;
      if (clientId === undefined) return connection.close(CLOSE.invalidFrame);
      if (expired(state?.identity)) return connection.close(CLOSE.sessionExpired);
      if (frame.type === "ping") return send(connection, { type: "pong" });
      if (frame.type === "auth") {
        const identity = redeem(frame.ticket);
        if (!identity) return connection.close(CLOSE.unauthorized);
        return connection.save({ clientId, identity });
      }
      if (frame.type !== "command") return;

      const user = state?.identity?.user ?? null;
      const { ack, changes, revoked } = applyCommand(options, frame, { clientId, user });
      if (changes && ack.status === "applied") {
        const patch = encode({ type: "patch", seq: ack.seq, changes });
        // Before the ack, so the sender sees the effect before the action is settled.
        for (const peer of options.connections()) {
          const peerState = peer.load();
          if (peerState?.clientId !== undefined && !expired(peerState.identity)) peer.send(patch);
        }
      }
      send(connection, ack);
      if (revoked?.size) {
        for (const peer of options.connections()) {
          const id = peer.load()?.clientId;
          if (id !== undefined && revoked.has(id)) peer.close(CLOSE.revoked);
        }
      }
    },

    /**
     * Asks for renewal and closes what expired. Returns when it next needs to run, for the
     * adapter to schedule.
     */
    tick(): number | undefined {
      let next: number | undefined;
      for (const connection of options.connections()) {
        const state = connection.load();
        const expiresAt = state?.identity?.expiresAt;
        if (!state || expiresAt === undefined) continue;
        if (expiresAt <= now()) {
          connection.close(CLOSE.sessionExpired);
          continue;
        }
        let { asked } = state;
        if (!asked && state.clientId !== undefined && now() >= expiresAt - reauthLeadMs) {
          send(connection, { type: "reauth", expiresAt });
          asked = true;
          connection.save({ ...state, asked });
        }
        const due = asked || state.clientId === undefined ? expiresAt : expiresAt - reauthLeadMs;
        next = Math.min(next ?? due, due);
      }
      return next;
    },

    issueTicket(identity: Identity) {
      const ticket = crypto.randomUUID();
      const expiresAt = now() + ticketTtlMs;
      storage.transaction(() => {
        storage.purgePrivate(now());
        storage.setPrivate(`ticket:${ticket}`, identity, expiresAt);
      });
      return { ticket, expiresAt };
    },
  };
}

export type Server = ReturnType<typeof createServer>;
