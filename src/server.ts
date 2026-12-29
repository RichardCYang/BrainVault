import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createApp } from "./app.js";
import { assertExplicitRuntimeEnvironment, discardDatabaseAdminUrl, env } from "./config/env.js";
import { bootstrapDatabase } from "./lib/db-bootstrap.js";
import { startRateLimitCheckpoints } from "./lib/rate-limit-checkpoints.js";
import { assertDatabaseCrashDurability, closeDb } from "./lib/db.js";
import {
  acquireApplicationInstanceLease,
  type ApplicationInstanceLease
} from "./lib/application-instance-lock.js";
import { cleanupStaleDataTransferTempFiles, recoverInterruptedDataRestores } from "./lib/data-transfer.js";
import { pruneExpiredWorkspaceRecords } from "./lib/retention.js";
import { pruneExpiredAuthSessions } from "./lib/auth-sessions.js";
import { cleanupStaleAttachmentTempFiles } from "./lib/attachments.js";
import { attachPageCollaborationServer } from "./lib/collaboration-server.js";
import { loadPoshAcmeTls } from "./lib/posh-acme-https.js";
import { createExpressTrustProxySetting, describeExpressTrustProxySetting } from "./lib/reverse-proxy.js";
import { assertSupportedNodeRuntime } from "./lib/runtime-security.js";
import { initializePermanentTotpIpEnforcement } from "./lib/totp-ip-block.js";
import { dependencyMonitor, runtimeMonitor } from "./lib/dependency-monitor.js";

assertExplicitRuntimeEnvironment();
assertSupportedNodeRuntime();

// Attachments, restore archives, and other runtime-created files contain private
// account data. Do not rely on the host's inherited umask for their permissions.
if (process.platform !== "win32") process.umask(0o077);

let applicationInstanceLease: ApplicationInstanceLease | null = null;

async function start() {
  const poshAcmeTls = env.HTTPS_MODE === "posh-acme"
    ? await loadPoshAcmeTls(env.POSH_ACME_CERT_PATH!, env.PUBLIC_ORIGIN, env.POSH_ACME_KEY_PATH)
    : null;

  if (env.AUTO_BOOTSTRAP_DATABASE) {
    const result = await bootstrapDatabase();
    const applied = result.schema.applied.length ? result.schema.applied.join(", ") : "none";
    console.log(
      `MariaDB ready: database=${result.database}, baselineReconciled=${result.schema.baselineReconciled}, migrationsApplied=${applied}`
    );
  } else {
    console.log("AUTO_BOOTSTRAP_DATABASE=false. Skipping database/schema bootstrap.");
  }

  discardDatabaseAdminUrl();

  // BrainVault's collaboration fan-out, request throttles, and admission gates
  // are intentionally process-local. Fail closed rather than silently multiplying
  // those controls when a second application process points at the same database.
  let requestGracefulShutdown: ((signal: string) => void) | null = null;
  let pendingLeaseLossShutdown = false;
  applicationInstanceLease = await acquireApplicationInstanceLease({
    onLeaseLost(error) {
      console.error("BrainVault application-instance lease was lost; shutting down.", error);
      // Invoke graceful shutdown directly instead of process.kill(pid, "SIGTERM"):
      // on Windows, SIGTERM calls TerminateProcess and bypasses shutdown handlers.
      if (requestGracefulShutdown) {
        requestGracefulShutdown("LEASE_LOST");
      } else {
        pendingLeaseLossShutdown = true;
      }
    }
  });

  // Refuse to accept user writes if MariaDB can acknowledge commits that are
  // not guaranteed to survive a server/OS crash. InnoDB-based binary logging
  // makes sync_binlog irrelevant; traditional binary logging requires 1.
  await assertDatabaseCrashDurability();

  await recoverInterruptedDataRestores();
  await cleanupStaleDataTransferTempFiles();
  await cleanupStaleAttachmentTempFiles();
  let dataTransferCleanupInFlight: Promise<unknown> | null = null;
  const dataTransferCleanupTimer = setInterval(() => {
    // Best-effort periodic cleanup supplements per-request deletion without
    // creating a separate audit/logging surface for routine housekeeping.
    // Do not start a second filesystem scan while the previous one is still
    // running; slow or stalled storage must not multiply background I/O.
    if (dataTransferCleanupInFlight) return;
    dataTransferCleanupInFlight = cleanupStaleDataTransferTempFiles()
      .catch(() => undefined)
      .then(() => cleanupStaleAttachmentTempFiles())
      .catch(() => undefined)
      .finally(() => { dataTransferCleanupInFlight = null; });
  }, Math.min(env.ATTACHMENT_TEMP_MAX_AGE_MS, 10 * 60_000));
  dataTransferCleanupTimer.unref?.();
  await initializePermanentTotpIpEnforcement();
  const stopRateLimitCheckpoints = await startRateLimitCheckpoints(applicationInstanceLease.checkpointClient);

  await pruneExpiredAuthSessions();
  let sessionPruneInFlight: Promise<unknown> | null = null;
  const sessionPruneTimer = setInterval(() => {
    if (sessionPruneInFlight) return;
    sessionPruneInFlight = pruneExpiredAuthSessions()
      .then(pruneExpiredWorkspaceRecords)
      // Retry on the next tick after a transient database failure.
      .catch(() => undefined)
      .finally(() => { sessionPruneInFlight = null; });
  }, 60_000);
  sessionPruneTimer.unref();

  const app = createApp();
  const displayHost = env.HOST === "0.0.0.0" || env.HOST === "::" ? "localhost" : env.HOST;
  const displayUrlHost = displayHost.includes(":") ? `[${displayHost}]` : displayHost;
  const listenerProtocol = poshAcmeTls ? "https" : "http";
  const listenerUrl = `${listenerProtocol}://${displayUrlHost}:${env.PORT}`;
  const browserUrl = poshAcmeTls ? env.PUBLIC_ORIGIN : listenerUrl;
  const trustProxySetting = env.HTTPS_MODE === "proxy"
    ? createExpressTrustProxySetting(env.TRUST_PROXY_HOPS, env.TRUST_PROXY_ADDRESSES)
    : false;
  const server = poshAcmeTls
    ? createHttpsServer(poshAcmeTls.options, app)
    : createHttpServer(app);
  const collaborationHub = attachPageCollaborationServer(server);
  server.headersTimeout = 30_000;
  server.requestTimeout = 300_000;
  server.listen(env.PORT, env.HOST, () => {
    dependencyMonitor.start();
    runtimeMonitor.start();
    console.log(`BrainVault API listening on ${listenerUrl}`);
    if (env.HTTPS_MODE === "proxy") {
      console.log(
        `HTTPS reverse-proxy mode enabled: public=${env.PUBLIC_ORIGIN}, trustProxy=${describeExpressTrustProxySetting(trustProxySetting)}, redirect=${env.HTTPS_REDIRECT}`
      );
    } else if (poshAcmeTls) {
      console.log(
        `Posh-ACME HTTPS mode enabled: public=${env.PUBLIC_ORIGIN}, certificate=${poshAcmeTls.files.certificateFile}, subject=${poshAcmeTls.certificateSubject}, expires=${poshAcmeTls.certificateValidTo.toISOString()}`
      );
    }

    if (env.AUTO_BOOTSTRAP_DATABASE && process.env.BRAINVAULT_DEV_BROWSER_READY_SIGNAL === "1") {
      console.log(`BRAINVAULT_DEV_BROWSER_READY=${browserUrl}`);
    }
  });

  let isShuttingDown = false;
  async function shutdown(signal: string) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    dependencyMonitor.stop();
    runtimeMonitor.stop();
    clearInterval(dataTransferCleanupTimer);
    clearInterval(sessionPruneTimer);
    await Promise.all([
      sessionPruneInFlight,
      dataTransferCleanupInFlight
    ]);
    console.log(`${signal} received. Closing BrainVault API...`);

    await collaborationHub.close().catch((error) => {
      console.error("Failed to close collaboration server", error);
    });
    if (signal === "LEASE_LOST") {
      server.closeIdleConnections?.();
    }
    await new Promise<void>((resolve) => {
      const closeDeadline = signal === "LEASE_LOST"
        ? setTimeout(() => {
          server.closeAllConnections?.();
          resolve();
        }, 10_000)
        : null;
      closeDeadline?.unref?.();
      server.close((error) => {
        if (closeDeadline) clearTimeout(closeDeadline);
        if (error) console.error("Failed to close BrainVault network server", error);
        resolve();
      });
    });
    await stopRateLimitCheckpoints(signal === "LEASE_LOST");
    await applicationInstanceLease?.release().catch((error) => {
      console.error("Failed to release the BrainVault application-instance lease", error);
    });
    applicationInstanceLease = null;
    await closeDb().catch((error) => console.error("Failed to close MariaDB pool", error));
    process.exit(signal === "LEASE_LOST" ? 1 : 0);
  }

  requestGracefulShutdown = (signal: string) => {
    void shutdown(signal);
  };
  if (pendingLeaseLossShutdown) {
    void shutdown("LEASE_LOST");
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

start().catch(async (error) => {
  console.error("Failed to start BrainVault API.");
  console.error(error);
  await applicationInstanceLease?.release().catch(() => undefined);
  applicationInstanceLease = null;
  await closeDb().catch(() => undefined);
  process.exitCode = 1;
});
