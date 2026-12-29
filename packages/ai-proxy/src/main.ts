import { loadConfig } from "./config.js";
import { createProxy } from "./server.js";

let config;
try {
  config = loadConfig(process.env);
} catch (err) {
  console.error(`[ai-proxy] ${(err as Error).message}`);
  process.exit(1);
}

createProxy(config).listen(config.port, () => {
  console.log(JSON.stringify({ msg: "ai-proxy listening", port: config.port }));
});
