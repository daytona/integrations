/**
 * The image `DaytonaBrowser` boots when the caller names none: Daytona's default image with Chromium
 * added, built once per project (and region) on first use and reused after that.
 *
 * The default image has no browser, and the desktop add-on brings Firefox only, which the CDP
 * connection cannot drive. The image is named after a hash of its recipe, so a changed recipe gets an
 * image of its own and nothing is rebuilt otherwise. The Python package builds the same recipe under
 * the same name, so the two share one image.
 */
import { createHash } from "node:crypto";

import { DaytonaNotFoundError, type Daytona } from "@daytona/sdk";
import {
  ClientTimeoutError,
  ConnectionError,
  ImageBuilder,
  ImageNameTakenError,
  InternalServerError,
  RateLimitError,
  RequestTimeoutError,
  ServiceUnavailableError,
  type Image,
} from "@daytona/sdk/v2";

import { debug, errorName } from "./logging.js";

/** Daytona's default Linux image (Debian 13, root), pinned so the image name stays stable. */
export const BASE_IMAGE =
  "docker.io/daytonaio/sandbox@sha256:e468231b6d2dff3375910e1d8f0b62f88a8af94ab7079fe230c85eff79852621";
export const RECIPE =
  "apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends" +
  " chromium fonts-liberation fonts-noto-color-emoji ca-certificates curl procps" +
  " && rm -rf /var/lib/apt/lists/*";
export const IMAGE_PREFIX = "daytona-claude-toolsets-chromium-";
/** How long to wait for the image to build, in seconds. */
export const IMAGE_TIMEOUT = 900;

export class ChromiumImageError extends Error {
  readonly name = "ChromiumImageError";
}

export const chromiumImage = (): ImageBuilder =>
  ImageBuilder.fromRegistry(BASE_IMAGE).user("root").runCommands(RECIPE);

/** The region as the image is named and built in: trimmed, and `undefined` when blank. */
export const normalizeRegion = (region: string | undefined): string | undefined => {
  const trimmed = region?.trim();
  return trimmed ? trimmed : undefined;
};

/** `daytona-claude-toolsets-chromium-<recipe hash>[-<region>]`: one name per recipe and region. */
export const chromiumImageName = (region?: string): string => {
  const digest = createHash("sha256").update(chromiumImage().toDockerfile(), "utf8").digest("hex").slice(0, 12);
  const normal = normalizeRegion(region);
  const suffix = normal === undefined ? "" : `-${normal.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "")}`;
  return `${IMAGE_PREFIX}${digest}${suffix}`;
};

/** Attempts at each image lookup, build or delete when the API is busy or briefly unreachable. */
export const IMAGE_CALL_ATTEMPTS = 4;
/** The longest pause between those attempts, in seconds, whatever the server asks for. */
export const MAX_RETRY_PAUSE = 10;

const sleep = (seconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, seconds * 1000);
  });

/**
 * How long to wait before trying an image call again, or `undefined` when its failure is not
 * worth another try. A rate limit is retried after the pause the server asks for (an exhausted
 * quota, `LIMIT_EXCEEDED`, is not); a lost connection or a server error after a growing back-off.
 */
const retryPause = (error: unknown, attempt: number): number | undefined => {
  const backOff = Math.min(MAX_RETRY_PAUSE, 2 ** attempt);
  if (error instanceof RateLimitError) {
    if (error.code === "LIMIT_EXCEEDED") return undefined;
    const asked = error.retryAfterMs !== undefined ? error.retryAfterMs / 1000 : error.retryAfterSeconds;
    return Math.min(MAX_RETRY_PAUSE, asked ?? backOff);
  }
  if (error instanceof ConnectionError || error instanceof ClientTimeoutError || error instanceof ServiceUnavailableError) return backOff;
  if (error instanceof InternalServerError && error.statusCode !== 501) return backOff;
  return undefined;
};

const retried = async <T>(call: () => Promise<T>): Promise<T> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call();
    } catch (error: unknown) {
      const pause = attempt + 1 < IMAGE_CALL_ATTEMPTS ? retryPause(error, attempt) : undefined;
      if (pause === undefined) throw error;
      debug(`a Daytona image call failed (${errorName(error)}); trying again in ${pause}s`);
      await sleep(pause);
    }
  }
};

const getOrBuild = async (daytona: Daytona, name: string, region: string | undefined): Promise<Image> => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await retried(() => daytona.v2.images.get(name));
    } catch (error: unknown) {
      if (!(error instanceof DaytonaNotFoundError)) throw error;
    }
    try {
      return await retried(() => daytona.v2.images.build(chromiumImage(), { name, ...(region === undefined ? {} : { region }) }));
    } catch (error: unknown) {
      // Another process named it first: read theirs.
      if (!(error instanceof ImageNameTakenError)) throw error;
    }
  }
  throw new ChromiumImageError(`the Daytona image ${name} could neither be read nor built`);
};

/**
 * The image once it has settled: `ready`, or `failed`/`error` (the SDK returns a settled image
 * rather than throwing for a failed build). Its own wait retries a busy or briefly unreachable API.
 */
const settle = async (daytona: Daytona, image: Image, name: string): Promise<Image> => {
  if (image.status === "ready") return image;
  try {
    return await daytona.v2.images.get(image.id, { wait: "ready", timeoutSeconds: IMAGE_TIMEOUT });
  } catch (error: unknown) {
    if (error instanceof RequestTimeoutError) {
      throw new ChromiumImageError(`the Daytona image ${name} was not ready after ${IMAGE_TIMEOUT}s`, { cause: error });
    }
    throw error;
  }
};

const ensure = async (daytona: Daytona, region: string | undefined): Promise<string> => {
  const name = chromiumImageName(region);
  for (const rebuild of [false, true]) {
    const image = await getOrBuild(daytona, name, region);
    const settled = await settle(daytona, image, name);
    if (settled.status === "ready") return settled.id;
    if (rebuild) break;
    debug(`the Daytona image ${name} failed to build; deleting it and building it again`);
    try {
      await retried(() => daytona.v2.images.delete(image.id));
    } catch (error: unknown) {
      // Another process deleted it first: the next read tells. Any other failure leaves the failed
      // image in place under the name, so it is reported rather than built over.
      if (!(error instanceof DaytonaNotFoundError)) throw error;
    }
  }
  throw new ChromiumImageError(`the Daytona image ${name} failed to build`);
};

/** One build per client and name at a time, so two browsers created together share it. */
const pending = new WeakMap<Daytona, Map<string, Promise<string>>>();

/** The id of the ready Chromium image in `region`, built first if the project lacks it. */
export const ensureChromiumImage = async (daytona: Daytona, region?: string): Promise<string> => {
  region = normalizeRegion(region);
  const name = chromiumImageName(region);
  let builds = pending.get(daytona);
  if (builds === undefined) {
    builds = new Map();
    pending.set(daytona, builds);
  }
  const running = builds.get(name);
  if (running !== undefined) return running;
  const build = ensure(daytona, region).finally(() => builds.delete(name));
  builds.set(name, build);
  return build;
};
