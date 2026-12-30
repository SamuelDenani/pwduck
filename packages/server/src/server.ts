import {
  CLOSE,
  type ClientFrame,
  decodeClientFrame,
  type Entry,
  encode,
  isSupportedVersion,
  type ServerFrame,
} from "@pwduck/protocol";
import { type ApplyOptions, applyCommand } from "./mutate.ts";
import { bindDevice, isRevoked } from "./revocation.ts";

/** Who authentication says is there. Without `expiresAt` the session does not expire. */
export type Identity = {
  /** Stable id of the person. A device stays theirs. */
  user: string;
  /**
   * Id of this login, the same across renewals and different on every device: revoking a device
   * revokes it. An id, never the credential itself.
   */
  session: string;
  expiresAt?: number;
};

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
  /**
   * About how many characters of JSON go in one part of a snapshot, 256 Ki by default. An entry
   * larger than this is a part on its own.
   */
  snapshotPartSize?: number;
};

export type ServerOptions = AppOptions & {
  storage: ApplyOptions["storage"];
  /** Every open connection of this scope. */
  connections: () => Iterable<Connection>;
  /** Refuse connections with no identity. */
  requireIdentity?: boolean;
};

type Hello = Extract<ClientFrame, { type: "hello" }>;

/** Consecutive runs of at most `size` characters of JSON each. At least one, even when empty. */
function partsOf(entries: Entry[], size: number) {
  let part: Entry[] = [];
  const parts = [part];
  let length = 0;
  for (const entry of entries) {
    const added = JSON.stringify(entry).length + 1;
    if (part.length > 0 && length + added > size) {
      part = [];
      parts.push(part);
      length = 0;
    }
    part.push(entry);
    length += added;
  }
  return parts;
}

export function createServer(options: ServerOptions) {
  const { storage, now = Date.now, reauthLeadMs = 60_000, ticketTtlMs = 45_000 } = options;
  const { snapshotPartSize = 256 * 1024 } = options;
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
    if (isRevoked(storage, now(), hello.clientId)) return connection.close(CLOSE.revoked);
    const identity =
      hello.ticket === undefined ? connection.load()?.identity : redeem(hello.ticket);
    if (!identity && (hello.ticket !== undefined || options.requireIdentity)) {
      return connection.close(CLOSE.unauthorized);
    }
    if (expired(identity)) return connection.close(CLOSE.sessionExpired);
    const refused = identity && bindDevice(storage, now(), hello.clientId, identity);
    if (refused) return connection.close(refused);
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
      const entries = storage.list("");
      // All sent before anything else can change the scope, so every part is of the same `seq`.
      const parts = hello.parts ? partsOf(entries, snapshotPartSize) : [entries];
      for (const [index, part] of parts.entries()) {
        const more = index < parts.length - 1 ? { more: true } : {};
        send(connection, { type: "snapshot", seq, entries: part, ...more });
      }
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
      // A closing socket can still deliver frames.
      if (isRevoked(storage, now(), clientId, state?.identity)) {
        return connection.close(CLOSE.revoked);
      }
      if (frame.type === "ping") return send(connection, { type: "pong" });
      if (frame.type === "auth") {
        const identity = redeem(frame.ticket);
        if (!identity) return connection.close(CLOSE.unauthorized);
        const refused = bindDevice(storage, now(), clientId, identity);
        if (refused) return connection.close(refused);
        return connection.save({ clientId, identity });
      }
      if (frame.type !== "command") return;

      const user = state?.identity?.user ?? null;
      const { ack, changes, revoked } = applyCommand(options, frame, { clientId, user });
      // Cut off before the fan out, so a revoked device does not get this patch.
      const peers = [...options.connections()];
      const cut = new Set<Connection>();
      if (revoked) {
        for (const peer of peers) {
          const peerState = peer.load();
          const id = peerState?.clientId;
          const login = peerState?.identity?.session;
          if (
            (id !== undefined && revoked.clients.has(id)) ||
            (login !== undefined && revoked.sessions.has(login))
          ) {
            cut.add(peer);
          }
        }
      }
      if (changes && ack.status === "applied") {
        const patch = encode({ type: "patch", seq: ack.seq, changes });
        // Before the ack, so the sender sees the effect before the action is settled.
        for (const peer of peers) {
          const peerState = peer.load();
          // The sender still hears how its own command ended.
          if (cut.has(peer) && peerState?.clientId !== clientId) continue;
          if (peerState?.clientId !== undefined && !expired(peerState.identity)) peer.send(patch);
        }
      }
      send(connection, ack);
      for (const peer of cut) peer.close(CLOSE.revoked);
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
