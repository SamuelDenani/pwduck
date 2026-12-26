import { type AppOptions, type Mutator, Rejection } from "@pwduck/server";

/** The app every adapter under test has to run. */
export const mutators: Record<string, Mutator> = {
  add(context, args) {
    context.put(`item/${args as string}`, context.clientId);
  },
  reject(context) {
    context.put("half", true);
    throw new Rejection("no");
  },
  crash(context) {
    context.put("half", true);
    throw new Error("bug");
  },
};

export const appOptions: AppOptions = {
  mutators,
  appVersion: "v2",
  keepChanges: 3,
  onError: () => {},
};
