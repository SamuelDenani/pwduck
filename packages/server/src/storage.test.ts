import { describe } from "vitest";
import { memoryStorage } from "./index.ts";
import { storageContract } from "./testing.ts";

describe("memory storage", () => storageContract(memoryStorage));
