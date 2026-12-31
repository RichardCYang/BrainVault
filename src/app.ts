import { reserveMediaDownload } from "./middleware/workspace-read-limits.js";
import express, { type NextFunction, type Request, type Response } from "express";
import path from "node:path";
import { type ServerResponse } from "node:http";
import { existsSync, readdirSync, statSync } from "node:fs";
import { lstat } from "node:fs/promises";
import helmet from "helmet";
import cors from "cors";
import morgan from "morgan";
import rateLimit from "express-rate-limit";
import { BoundedRateLimitStore } from "./lib/bounded-rate-limit-store.js";
import { corsOrigins, env } from "./config/env.js";
import { corsOptionsDelegate } from "./middleware/cors.js";
import { authRouter } from "./routes/auth.routes.js";
import { pageRouter } from "./routes/page.routes.js";
import { blockRouter } from "./routes/block.routes.js";
import { searchRouter } from "./routes/search.routes.js";
import { dataRouter } from "./routes/data.routes.js";
import { collaborationRouter } from "./routes/collaboration.routes.js";
import { collectionSharingRouter } from "./routes/collection-sharing.routes.js";
import { encryptedCollectionRouter } from "./routes/encrypted-collection.routes.js";
import { customIconRouter } from "./routes/custom-icon.routes.js";
import { snapshotRouter } from "./routes/snapshot.routes.js";
import { errorHandler, notFoundHandler } from "./middleware/error.js";
import { requireAuth } from "./middleware/auth.js";
import { verifyAuthToken } from "./lib/auth.js";
import { readAuthSessionCookie } from "./lib/session-cookie.js";
import { createHttpsEnforcementMiddleware } from "./middleware/https.js";
import { setPrivateNoStoreCacheControl } from "./lib/cache-control.js";
import { createStaticCompressionMiddleware } from "./lib/static-compression.js";
import { createExpressTrustProxySetting, getClientIpAddressFromTrustedProxyRequest } from "./lib/reverse-proxy.js";
import { canUserReadCustomIcon, customIconUploadRoot, getCustomIconFilePath } from "./lib/custom-icons.js";
import { bookmarkFetchGuardHeader, bookmarkFetchGuardValue } from "./lib/bookmark-host-policy.js";
import {
  developmentAccessLogFormat,
  productionAccessLogFormat,
  sanitizeAccessLogValue,
  stripUrlQueryAndFragment
} from "./lib/access-log.js";

const trustProxySetting = env.HTTPS_MODE === "proxy"
  ? createExpressTrustProxySetting(env.TRUST_PROXY_HOPS, env.TRUST_PROXY_ADDRESSES)
  : false;

const configuredWebSocketOrigins = corsOrigins.map((origin) => {
  const parsed = new URL(origin);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  return parsed.origin;
});

morgan.token("safe-url", (req) => {
  const request = req as Request;
  return sanitizeAccessLogValue(stripUrlQueryAndFragment(request.originalUrl ?? request.url, "/"), "/", 2048);
});
morgan.token("safe-referrer", (req) => {
  const referrer = req.headers.referer ?? req.headers.referrer;
  return sanitizeAccessLogValue(stripUrlQueryAndFragment(Array.isArray(referrer) ? referrer[0] : referrer));
});
morgan.token("safe-user-agent", (req) => {
  const userAgent = req.headers["user-agent"];
  return sanitizeAccessLogValue(Array.isArray(userAgent) ? userAgent[0] : userAgent);
});

function collectPublicAssetPaths(rootDir: string) {
  const assetPaths = new Set<string>();
  const visit = (directory: string, urlPrefix: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const urlPath = path.posix.join(urlPrefix, entry.name);
      const filePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(filePath, urlPath);
      } else if (entry.isFile()) {
        assetPaths.add(urlPath);
      }
    }
  };
  visit(rootDir, "/");
  return assetPaths;
}

// Vendor directories come from node_modules; a missing package must keep
// failing only at request time (404), exactly as express.static does.
function collectOptionalAssetPaths(rootDir: string) {
  try {
    return collectPublicAssetPaths(rootDir);
  } catch {
    return new Set<string>();
  }
}

function addLib0ModulePaths(paths: Set<string>, lib0Dir: string) {
  for (const file of collectOptionalAssetPaths(lib0Dir)) {
    if (!file.endsWith(".js")) continue;
    paths.add("/vendor/yjs/lib0" + file);
    // express.static tries extensions only for a missing, extensionless path.
    // Some modules (e.g. diff.js) also have a directory with the same stem.
    const stem = file.slice(0, -3);
    if (!path.posix.extname(stem) && !existsSync(path.join(lib0Dir, stem))) {
      paths.add("/vendor/yjs/lib0" + stem);
    }
  }
}

export function createApp() {
  const app = express();
  const publicDir = path.resolve(process.cwd(), "public");
  const docsDir = path.resolve(process.cwd(), "docs");
  const browserModuleRoot = path.resolve(process.cwd(), "node_modules");
  const publicAssetPaths = collectPublicAssetPaths(publicDir);
  const katexDistDir = path.join(browserModuleRoot, "katex", "dist");
  const katexAssetPaths = collectOptionalAssetPaths(katexDistDir);
  const katexMount = "/vendor/katex/0.18.2";
  const yjsModule = path.join(browserModuleRoot, "yjs", "dist", "yjs.mjs");
  const isomorphicModule = path.join(browserModuleRoot, "isomorphic.js", "browser.mjs");
  const lib0Dir = path.join(browserModuleRoot, "lib0");

  // Keep vendor URLs out of the compression middleware's public/ file set.
  const exemptPaths = new Set(publicAssetPaths);
  if (publicAssetPaths.has("/index.html")) exemptPaths.add("/");
  if (statSync(yjsModule, { throwIfNoEntry: false })?.isFile()) exemptPaths.add("/vendor/yjs/yjs.mjs");
  if (statSync(isomorphicModule, { throwIfNoEntry: false })?.isFile()) exemptPaths.add("/vendor/yjs/isomorphic/browser.mjs");
  for (const file of katexAssetPaths) exemptPaths.add(katexMount + file);
  addLib0ModulePaths(exemptPaths, lib0Dir);

  app.disable("x-powered-by");
  app.set("trust proxy", trustProxySetting);
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          // Images may come from BrainVault itself, validated inline data URLs,
          // local object URLs used while processing user-selected image files, or
          // the version-pinned Twemoji SVG directory used by emoji-renderer.js.
          // Arbitrary remote origins remain excluded so shared content cannot make
          // a viewer's browser contact an attacker-controlled host.
          imgSrc: [
            "'self'",
            "data:",
            "blob:",
            "https://cdn.jsdelivr.net/gh/jdecked/twemoji@17.0.3/assets/svg/"
          ],
          scriptSrc: [
            "'self'",
            "'sha256-AQrGHmNf2ToDPODxkNyXldxWl9tWr2pnwbahY0pFneE='"
          ],
          styleSrc: ["'self'"],
          styleSrcElem: ["'self'"],
          // Editor sizing, colors and KaTeX use style attributes. Style elements
          // remain restricted to local stylesheets, independently of attributes.
          styleSrcAttr: ["'unsafe-inline'"],
          fontSrc: ["'self'", "data:"],
          connectSrc: ["'self'", ...configuredWebSocketOrigins],
          // Mermaid's strictest browser isolation mode returns a data-URL
          // iframe. User-authored Markdown still cannot persist data iframes:
          // the server sanitizer only permits the approved video hostnames below.
          frameSrc: ["data:", "https://www.youtube-nocookie.com", "https://www.youtube.com"]
        }
      }
    })
  );
  app.use((req, res, next) => {
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (req.get(bookmarkFetchGuardHeader) === bookmarkFetchGuardValue) {
      res.status(403).json({
        error: {
          code: "BOOKMARK_SELF_FETCH_BLOCKED",
          message: "Server-originated bookmark preview requests cannot target BrainVault"
        }
      });
      return;
    }
    next();
  });
  app.use(
    createHttpsEnforcementMiddleware({
      enabled: env.HTTPS_MODE !== "off",
      publicOrigin: env.PUBLIC_ORIGIN,
      redirect: env.HTTPS_REDIRECT,
      healthcheckBypass: env.HTTPS_HEALTHCHECK_BYPASS,
      trustedProxyAddresses: env.HTTPS_MODE === "proxy" ? env.TRUST_PROXY_ADDRESSES : []
    })
  );
  app.use(cors(corsOptionsDelegate));
  // Validate the same proxy chain used by WebSocket upgrades before any IP-keyed
  // rate limiter or country policy can consume Express's derived req.ip.
  app.use((req, res, next) => {
    if (env.HTTPS_HEALTHCHECK_BYPASS && req.path === "/health") {
      next();
      return;
    }
    if (env.HTTPS_MODE === "proxy") {
      const clientIp = getClientIpAddressFromTrustedProxyRequest(
        req, env.TRUST_PROXY_ADDRESSES, env.TRUST_PROXY_ALLOW_PRIVATE_CLIENTS
      );
      if (clientIp === "unknown") {
        res.status(400).json({ error: { code: "INVALID_CLIENT_IP", message: "A valid client network address is required" } });
        return;
      }
      // Shadow Express's prototype getter for this request, including the
      // default express-rate-limit key generator and all authentication paths.
      Object.defineProperty(req, "ip", { value: clientIp });
    }
    next();
  });
  app.use(morgan(env.NODE_ENV === "production" ? productionAccessLogFormat : developmentAccessLogFormat));
  app.use(
    rateLimit({
      store: new BoundedRateLimitStore(),
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      limit: env.RATE_LIMIT_MAX,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      message: { error: { code: "GLOBAL_RATE_LIMITED", message: "Too many requests. Try again later." } },
      // Public application assets are bounded by the static file set and do not
      // consume the shared per-IP API budget. Authenticated/private routes still do.
      skip: (req) => (req.method === "GET" || req.method === "HEAD") && exemptPaths.has(req.path)
    })
  );
  // Login, registration and WebAuthn only need small, uncompressed JSON.
  // Larger profile and navigation requests go through the credential check below.
  const smallAuthJsonParser = express.json({ limit: "64kb", inflate: false });
  app.use("/api/auth", (req, res, next) => {
    if (/^\/(?:profile|navigation-preferences|navigation-order)(?:\/|$)/i.test(req.path)) return next();
    smallAuthJsonParser(req, res, next);
  });
  const applicationJsonParser = express.json({ limit: "5mb" });
  const applicationUrlencodedParser = express.urlencoded({ extended: false });
  function hasPlausibleAuthenticationCredential(req: Request) {
    if (req.user) return true;
    const cookieToken = readAuthSessionCookie(req);
    if (cookieToken) {
      try {
        verifyAuthToken(cookieToken);
        return true;
      } catch {
        return false;
      }
    }
    const authorization = req.header("authorization");
    if (!authorization || !env.AUTH_ALLOW_BEARER_TOKENS) return false;
    const [scheme, token, ...extra] = authorization.trim().split(/\s+/);
    if (scheme?.toLowerCase() !== "bearer" || !token || extra.length) return false;
    try {
      verifyAuthToken(token);
      return true;
    } catch {
      return false;
    }
  }
  app.use((req, res, next) => {
    // These routes admit authenticated callers before buffering their bodies.
    if (/^\/api\/(?:recovery\/|encrypted-collections(?:\/|$))/i.test(req.path)) return next();
    if (!hasPlausibleAuthenticationCredential(req)) return next();
    applicationJsonParser(req, res, (error) => {
      if (error) return next(error);
      applicationUrlencodedParser(req, res, next);
    });
  });

  // These module URLs are stable across deployments, so they must revalidate.
  // Long-lived immutable caching is safe only when the URL itself is versioned.
  const browserModuleCacheControl = "public, max-age=0, must-revalidate";

  function setBrowserModuleHeaders(res: ServerResponse) {
    res.setHeader("Cache-Control", browserModuleCacheControl);
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
  }

  function sendBrowserModule(res: Response, next: NextFunction, filePath: string) {
    setBrowserModuleHeaders(res);
    res.sendFile(filePath, { cacheControl: false }, (error) => {
      if (error) next(error);
    });
  }

  app.get("/vendor/yjs/yjs.mjs", createStaticCompressionMiddleware({
    rootDir: path.dirname(yjsModule),
    assetPaths: new Set(),
    aliases: { "/vendor/yjs/yjs.mjs": "/yjs.mjs" },
    setHeaders: setBrowserModuleHeaders
  }), (_req, res, next) => {
    sendBrowserModule(res, next, yjsModule);
  });
  // npm's lockfile pins and verifies the patched KaTeX release, including all
  // font files referenced by its stylesheet, without runtime CDN requests.
  app.use(katexMount, createStaticCompressionMiddleware({
    rootDir: katexDistDir,
    assetPaths: katexAssetPaths
  }), express.static(katexDistDir, {
    dotfiles: "deny", index: false, redirect: false
  }));
  app.get("/vendor/yjs/isomorphic/browser.mjs", (_req, res, next) => {
    sendBrowserModule(res, next, isomorphicModule);
  });
  app.use(
    "/vendor/yjs/lib0",
    (req, res, next) => {
      const extension = path.posix.extname(req.path);
      if (extension && extension !== ".js") {
        res.sendStatus(404);
        return;
      }
      next();
    },
    express.static(lib0Dir, {
      cacheControl: false,
      dotfiles: "deny",
      extensions: ["js"],
      index: false,
      redirect: false,
      setHeaders: setBrowserModuleHeaders
    })
  );
  app.use(
    "/upload/icons",
    requireAuth,
    async (req, res, next) => {
      try {
        const userId = req.user?.id;
        const publicPath = `${req.baseUrl}${req.path}`;
        if (!userId || !(await canUserReadCustomIcon(userId, publicPath))) {
          res.sendStatus(404);
          return;
        }
        const filePath = getCustomIconFilePath(publicPath);
        if (!filePath) {
          res.sendStatus(404);
          return;
        }
        const fileInfo = await lstat(filePath).catch(() => null);
        if (!fileInfo?.isFile()) {
          res.sendStatus(404);
          return;
        }
        if (req.method === "GET") await reserveMediaDownload(userId, fileInfo.size, res);
        next();
      } catch (error) {
        next(error);
      }
    },
    express.static(customIconUploadRoot, {
      cacheControl: false,
      dotfiles: "deny",
      index: false,
      redirect: false,
      setHeaders(res) {
        setPrivateNoStoreCacheControl(res);
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
        res.setHeader("X-Content-Type-Options", "nosniff");
      }
    })
  );
  app.get("/runtime-config.js", (_req, res) => {
    setPrivateNoStoreCacheControl(res);
    res.type("text/javascript").send(
      `export const AI_CHAT_ANSWER_MAX_LENGTH = ${env.AI_CHAT_ANSWER_MAX_LENGTH};\n`
    );
  });
  app.use(createStaticCompressionMiddleware({
    rootDir: publicDir,
    assetPaths: publicAssetPaths,
    aliases: { "/": "/index.html" }
  }));
  app.use(express.static(publicDir, { index: false }));
  if (env.SERVE_INTERNAL_DOCS) {
    app.use(
      "/docs",
      requireAuth,
      express.static(docsDir, {
        cacheControl: false,
        etag: false,
        index: false,
        lastModified: false,
        setHeaders: setPrivateNoStoreCacheControl
      })
    );
  }

  app.get("/", (_req, res) => {
    res.sendFile(path.join(publicDir, "index.html"));
  });

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.use("/api/auth", authRouter);
  app.use("/api/encrypted-collections", encryptedCollectionRouter);
  app.use("/api", collaborationRouter);
  app.use("/api", collectionSharingRouter);
  app.use("/api/pages", pageRouter);
  app.use("/api", blockRouter);
  app.use("/api/search", searchRouter);
  app.use("/api/data", dataRouter);
  app.use("/api/snapshots", snapshotRouter);
  app.use("/api/custom-icons", customIconRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
