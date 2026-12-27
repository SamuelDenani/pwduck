import { CLOSE } from "@pwduck/protocol";
import type { Identity } from "./server.ts";
import type { Storage } from "./storage.ts";

/** The logins that used a `clientId`, and the person it belongs to. */
type Device = { user: string; sessions: string[] };

const deviceKey = (clientId: string) => `device:${clientId}`;
const clientKey = (clientId: string) => `revoked:${clientId}`;
const sessionKey = (session: string) => `revoked-session:${session}`;

export function isRevoked(storage: Storage, now: number, clientId: string, identity?: Identity) {
  if (storage.getPrivate(clientKey(clientId), now)) return true;
  return identity !== undefined && !!storage.getPrivate(sessionKey(identity.session), now);
}

/**
 * Ties the `clientId`, which the client declares itself, to who authenticated. Returns the close
 * code that refuses it.
 */
export function bindDevice(storage: Storage, now: number, clientId: string, identity: Identity) {
  return storage.transaction(() => {
    if (isRevoked(storage, now, clientId, identity)) return CLOSE.revoked;
    const { user, session } = identity;
    const device = storage.getPrivate(deviceKey(clientId), now) as Device | undefined;
    if (device && device.user !== user) return CLOSE.unauthorized;
    if (device?.sessions.includes(session)) return;
    const sessions = [...(device?.sessions ?? []), session];
    storage.setPrivate(deviceKey(clientId), { user, sessions });
  });
}

/** Revokes the device and every login that used it, whatever `clientId` it shows up with next. */
export function revokeDevice(storage: Storage, now: number, clientId: string) {
  const device = storage.getPrivate(deviceKey(clientId), now) as Device | undefined;
  const sessions = device?.sessions ?? [];
  storage.setPrivate(clientKey(clientId), true);
  for (const session of sessions) storage.setPrivate(sessionKey(session), true);
  return sessions;
}
