import type { Change, ClientFrame, Entry, Json } from "@pwduck/protocol";
import { revokeDevice } from "./revocation.ts";
import type { Ack, Storage } from "./storage.ts";

export type Command = Extract<ClientFrame, { type: "command" }>;

/** Throw from a mutator to reject a command. The reason reaches the user. */
export class Rejection extends Error {
  override name = "Rejection";
}

export type MutatorContext = {
  clientId: string;
  /** Who is connected, as told by authentication. Null without authentication. */
  user: string | null;
  get(key: string): Json | undefined;
  list(prefix?: string): Entry[];
  put(key: string, value: Json): void;
  delete(key: string): void;
  /** Rejects when the command expects a version other than `current`. */
  checkVersion(current: number): void;
  /**
   * Cuts a device off: the logins that used it are refused from now on, under any `clientId`, and
   * their connections close. Without authentication only the `clientId` is refused.
   */
  revoke(clientId: string): void;
};

/** Validates arguments, permission and business rules against the current state, then writes. */
export type Mutator = (context: MutatorContext, args: Json) => void;

export type ApplyOptions = {
  storage: Storage;
  mutators: Record<string, Mutator>;
  /** Log entries kept for catching up. Older cursors get a snapshot. */
  keepChanges?: number;
  /** How long command ids are remembered. Must exceed the longest expected time offline. */
  keepCommandsMs?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
};

const MONTH = 30 * 24 * 60 * 60 * 1000;

type Revoked = { clients: Set<string>; sessions: Set<string> };
type Applied = { ack: Ack; changes?: Change[]; revoked?: Revoked };

/** Applies a command exactly once. `changes` is set only when this call changed the log. */
export function applyCommand(
  options: ApplyOptions,
  command: Command,
  session: { clientId: string; user: string | null },
): Applied {
  const { storage, mutators, keepChanges = 1000, keepCommandsMs = MONTH, now = Date.now } = options;

  return storage.transaction(() => {
    const known = storage.processed(command.id);
    if (known) return { ack: known };

    // Writes are buffered, so a rejected command cannot leave anything behind.
    const writes = new Map<string, Change>();
    const revoked = new Set<string>();
    const context: MutatorContext = {
      clientId: session.clientId,
      user: session.user,
      get(key) {
        const write = writes.get(key);
        if (!write) return storage.get(key);
        return write.op === "put" ? structuredClone(write.value) : undefined;
      },
      list(prefix = "") {
        const found = new Map(storage.list(prefix).map((e) => [e.key, e.value]));
        for (const [key, write] of writes) {
          if (!key.startsWith(prefix)) continue;
          if (write.op === "put") found.set(key, structuredClone(write.value));
          else found.delete(key);
        }
        return [...found]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, value]) => ({ key, value }));
      },
      put: (key, value) => {
        writes.set(key, { op: "put", key, value: structuredClone(value) });
      },
      delete: (key) => {
        writes.set(key, { op: "del", key });
      },
      revoke: (clientId) => {
        revoked.add(clientId);
      },
      checkVersion(current) {
        if (command.expectedVersion !== undefined && command.expectedVersion !== current) {
          throw new Rejection("version_conflict");
        }
      },
    };

    const reason = run(options, mutators, command, context);
    const at = now();
    let result: Applied;
    if (reason === undefined) {
      const seq = storage.seq() + 1;
      const changes = [...writes.values()];
      for (const change of changes) storage.write(change);
      // Logged even when empty: the client waits for this seq to settle the action.
      storage.append({ seq, changes });
      storage.trim(seq - Math.max(1, keepChanges));
      result = { ack: { type: "ack", id: command.id, status: "applied", seq }, changes };
      if (revoked.size) {
        const sessions = [...revoked].flatMap((id) => revokeDevice(storage, at, id));
        result.revoked = { clients: revoked, sessions: new Set(sessions) };
      }
    } else {
      result = { ack: { type: "ack", id: command.id, status: "rejected", reason } };
    }
    storage.remember(result.ack, session.clientId, at);
    storage.forget(at - keepCommandsMs);
    return result;
  });
}

/** The rejection reason, or nothing when the mutator accepted. */
function run(
  options: ApplyOptions,
  mutators: Record<string, Mutator>,
  command: Command,
  context: MutatorContext,
) {
  const mutator = Object.hasOwn(mutators, command.name) ? mutators[command.name] : undefined;
  if (!mutator) return "unknown_command";
  try {
    mutator(context, command.args);
  } catch (error) {
    if (error instanceof Rejection) return error.message || "rejected";
    // A bug in a mutator must not leave the command blocking the client's queue forever.
    options.onError?.(error);
    return "internal_error";
  }
}
