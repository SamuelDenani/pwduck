import { memoryStorage } from "@pwduck/server";
import { storageContract } from "@pwduck/server/testing";
import { describe } from "vitest";

describe("the storage contract from the installed package", () => storageContract(memoryStorage));
