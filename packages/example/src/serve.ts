// The example as one process on loopback. Put HTTPS in front of it: a service worker needs it.
import { build } from "./build.ts";
import { nodeServer } from "./node.ts";

const path = (relative: string) => new URL(relative, import.meta.url).pathname;
const dist = path("../dist");
const server = nodeServer(dist, path("../data"), await build(dist));
console.log(`http://127.0.0.1:${await server.listen(4848)}`);
