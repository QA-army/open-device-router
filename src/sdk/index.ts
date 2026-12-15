// Public SDK. `import { allocate } from "@qa-army/opendevicerouter"`.
export { allocate, withSession, sweep, sweepReservation, OdrSession, RouteRefusedError, SessionError } from "../session/session.js";
export type { AllocateOptions, SweepResult } from "../session/session.js";
export type { Receipt, Outcome } from "../session/receipt.js";
export { RECEIPT_SCHEMA } from "../session/receipt.js";
export type { BuildSource, DeviceIdentity, Screenshot, Point, ClosureResult, LocalAgentDeviceBinding } from "../session/types.js";
export { route, resolveSurface, matchProfile, osMatches, TYPE_ORDER } from "../core/router.js";
export type { RouteRequest, Decision, Candidate, SkipReason, SpendPolicy } from "../core/router.js";
export type { Provider, DeviceProfile, Control, Input, Key, BuildFormat, Platform, DeviceKind } from "../core/types.js";
export { loadRegistry } from "../registry/load.js";
export { reconcile } from "../session/reconcile.js";
export { VERSION } from "../version.js";
export { attach } from "./attach.js";
export type { SessionLike, SessionFile } from "./attach.js";
export { midsceneInterface } from "./midscene.js";
export { serveSession } from "../session/serve.js";
export { decodePng, isUsableFrame, frameProblem, frameDifference } from "../session/png.js";

export { createHyperbrowserDriver } from "../session/drivers/hyperbrowser.js";
export type { HyperbrowserAttempt, HyperbrowserSessions } from "../session/drivers/hyperbrowser.js";
export { browserStackTransport, createBrowserStackDriver } from "../session/drivers/browserstack.js";
export type { BrowserStackAttempt, BrowserStackTransport } from "../session/drivers/browserstack.js";

export { openLocalChromium, recoverLocalChromium } from "./local-chromium.js";
export type { LocalChromiumAttempt } from "./local-chromium.js";

export {
  createCloudBrowserDriver,
  cdpScreenshot,
  hyperbrowserCloud,
  kernelCloud,
  browserbaseCloud,
  steelCloud,
} from "../session/drivers/cloud-browser.js";
export type { BrowserCloud, CloudBrowserSession, CloudBrowserCreate, CloudBrowserOptions } from "../session/drivers/cloud-browser.js";
export { odrBrowserProvider, odrMultiCloudBrowserProvider } from "./e2e.js";
export type {
  OdrBrowserProviderOptions,
  OdrCloudPoolEntry,
  OdrMultiCloudBrowserProviderOptions,
  E2eBrowserLease,
  E2eBrowserRequest,
} from "./e2e.js";
export { PoolRouter, PoolExhaustedError } from "../core/pool-router.js";
export type {
  PoolTargetConfig,
  PoolRouterOptions,
  PoolSnapshot,
  PoolRouterStats,
  AcquiredPoolSlot,
  CircuitBreakerConfig,
} from "../core/pool-router.js";
