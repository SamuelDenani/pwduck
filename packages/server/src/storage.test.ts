import { describe } from "vitest";
import { memoryStorage } from "./index.ts";
import { storageContract } from "./storage.contract.ts";

describe("memory storage", () => storageContract(memoryStorage));
