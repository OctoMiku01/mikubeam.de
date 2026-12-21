// Minimal Node test loader hook providing stubs for Cloudflare Workers runtime extensions
// ("cloudflare:workers", bundler-style JSON imports, and crypto.subtle.timingSafeEqual), so Worker
// source files can be unit-tested directly with `node --import ./tests/cf-mock.mjs --test`.
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

if (typeof globalThis.crypto?.subtle?.timingSafeEqual !== "function") {
  globalThis.crypto.subtle.timingSafeEqual = (a, b) => {
    const x = ArrayBuffer.isView(a) ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength) : new Uint8Array(a);
    const y = ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b);
    return x.byteLength === y.byteLength && timingSafeEqual(x, y);
  };
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }" };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file://") && url.endsWith(".json")) {
      const json = readFileSync(fileURLToPath(url), "utf8");
      return { shortCircuit: true, format: "module", source: `export default ${json};` };
    }
    return nextLoad(url, context);
  },
});
