import { sqlStorage } from "@pwduck/server";
import { storageContract } from "@pwduck/server/storage.contract";
import { describe } from "vitest";
import { openDatabase } from "./sqlite.ts";

describe("sql storage on node:sqlite", () =>
  storageContract(() => sqlStorage(openDatabase(":memory:"))));
