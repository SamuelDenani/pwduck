import {
  CLOSE,
  type ClientFrame,
  decodeClientFrame,
  encode,
  isSupportedVersion,
  type Json,
  type ServerFrame,
} from "@pwduck/protocol";
import { type ApplyOptions, applyCommand } from "./mutate.ts";

/** What a connection is after `hello`. JSON, so it survives hibernation. */
export type Session = { clientId: string; user: Json };

export interface Connection {
  send(data: string): void;
  close(code: number): void;
  load(): Session | undefined;
  save(session: Session): void;
}

/** What the app configures, on any adapter. */
export type AppOptions = Omit<ApplyOptions, "storage"> & {
  /** Version of the app currently deployed. */
  appVersion?: string;
};

export type ServerOptions = AppOptions & {
  storage: ApplyOptions["storage"];
  /** Every open connection of this scope. */
  connections: () => Iterable<Connection>;
};

type Hello = Extract<ClientFrame, { type: "hello" }>;

export function createServer(options: ServerOptions) {
  const { storage } = options;
  const send = (connection: Connection, frame: ServerFrame) => connection.send(encode(frame));

  function greet(connection: Connection, hello: Hello) {
    if (!isSupportedVersion(hello.protocolVersion)) {
      return connection.close(CLOSE.unsupportedVersion);
    }
    connection.save({ clientId: hello.clientId, user: null });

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

      const session = connection.load();
      if (!session) return connection.close(CLOSE.invalidFrame);
      if (frame.type === "ping") return send(connection, { type: "pong" });
      if (frame.type !== "command") return;

      const { ack, changes } = applyCommand(options, frame, session);
      if (changes && ack.status === "applied") {
        const patch = encode({ type: "patch", seq: ack.seq, changes });
        // Before the ack, so the sender sees the effect before the action is settled.
        for (const peer of options.connections()) if (peer.load()) peer.send(patch);
      }
      send(connection, ack);
    },
  };
}
