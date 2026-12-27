import { type Mutator, Rejection } from "@pwduck/server";

export type Parcel = { unit: string; delivered: boolean };

export const scopes = ["gate"];

export const mutators: Record<string, Mutator> = {
  add(context, args) {
    const { id, unit } = args as { id?: unknown; unit?: unknown };
    if (typeof id !== "string" || typeof unit !== "string" || !/^\d{2,4}[a-z]?$/.test(unit)) {
      throw new Rejection("unidade inválida");
    }
    context.put(`parcel/${id}`, { unit, delivered: false });
  },
  deliver(context, id) {
    const key = `parcel/${String(id)}`;
    const parcel = context.get(key) as Parcel | undefined;
    if (!parcel) throw new Rejection("encomenda não existe");
    if (parcel.delivered) throw new Rejection("encomenda já foi entregue");
    context.put(key, { ...parcel, delivered: true });
  },
};
