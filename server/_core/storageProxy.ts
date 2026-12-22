import type { Express } from "express";
import * as db from "../db";
import { ENV } from "./env";
import { sdk } from "./sdk";

function isSafeStorageKey(key: string): boolean {
  if (!key || key.startsWith("/") || key.includes("\0")) return false;
  const segments = key.split("/");
  return segments.every(segment => segment.length > 0 && segment !== "." && segment !== "..");
}

export function registerStorageProxy(app: Express) {
  app.get("/manus-storage/*", async (req, res) => {
    const rawKey = (req.params as Record<string, string>)[0] ?? "";
    const key = rawKey.replace(/^\/+/, "");
    if (!isSafeStorageKey(key)) {
      res.status(400).send("Invalid storage key");
      return;
    }

    let user;
    try {
      user = await sdk.authenticateRequest(req);
    } catch {
      res.status(401).send("Authentication required");
      return;
    }

    try {
      const allowed = await db.canAccessStorageKey({
        key,
        userId: user.id,
        isAdmin: user.role === "admin",
      });
      if (!allowed) {
        res.status(403).send("Forbidden");
        return;
      }
    } catch (err) {
      console.error("[StorageProxy] authorization check failed:", err);
      res.status(500).send("Storage authorization error");
      return;
    }

    if (!ENV.forgeApiUrl || !ENV.forgeApiKey) {
      res.status(500).send("Storage proxy not configured");
      return;
    }

    try {
      const forgeUrl = new URL(
        "v1/storage/presign/get",
        ENV.forgeApiUrl.replace(/\/+$/, "") + "/",
      );
      forgeUrl.searchParams.set("path", key);

      const forgeResp = await fetch(forgeUrl, {
        headers: { Authorization: `Bearer ${ENV.forgeApiKey}` },
      });

      if (!forgeResp.ok) {
        const body = await forgeResp.text().catch(() => "");
        console.error(`[StorageProxy] forge error: ${forgeResp.status} ${body}`);
        res.status(502).send("Storage backend error");
        return;
      }

      const { url } = (await forgeResp.json()) as { url: string };
      if (!url) {
        res.status(502).send("Empty signed URL from backend");
        return;
      }

      res.set("Cache-Control", "no-store");
      res.redirect(307, url);
    } catch (err) {
      console.error("[StorageProxy] failed:", err);
      res.status(502).send("Storage proxy error");
    }
  });
}
