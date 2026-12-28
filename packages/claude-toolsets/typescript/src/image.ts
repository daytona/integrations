/**
 * Daytona's default image with Chromium added, built once per project (and region) on first use and
 * reused after that. `DaytonaBrowser` boots it when the caller names no image, and `chromiumImage`
 * hands it to anyone else who needs a browser in a sandbox, such as a `DaytonaComputer` desktop.
 *
 * The default image has no browser, and the desktop add-on brings Firefox only, which the CDP
 * connection cannot drive. The recipe starts `FROM` whatever Daytona's default image is when the
 * image is asked for, and the image is named after a hash of the recipe, so a new default (or a
 * changed recipe) gets an image of its own and nothing is rebuilt otherwise. The Python package
 * builds the same recipe under the same name, so the two share one image.
 */
import { createHash } from "node:crypto";

import { DaytonaError, DaytonaNotFoundError, type Daytona } from "@daytona/sdk";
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

import { debug, errorName, warn } from "./logging.js";

/**
 * Daytona's default Linux image (`daytona-base`: Debian 13, root) as of this release: the base when
 * the current default cannot be found (see {@link defaultBaseImage}).
 */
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

/** The recipe: `base` with Chromium, fonts for the pages it renders, and the tools the driver uses. */
export const chromiumRecipe = (base: string = BASE_IMAGE): ImageBuilder =>
  ImageBuilder.fromRegistry(base).user("root").runCommands(RECIPE);

/** The region as the image is named and built in: trimmed, and `undefined` when blank. */
export const normalizeRegion = (region: string | undefined): string | undefined => {
  const trimmed = region?.trim();
  return trimmed ? trimmed : undefined;
};

/** `text` without leading and trailing dashes (a loop, not a regular expression, so no input can make it slow). */
const trimDashes = (text: string): string => {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === "-") start += 1;
  while (end > start && text[end - 1] === "-") end -= 1;
  return text.slice(start, end);
};

/** `daytona-claude-toolsets-chromium-<recipe hash>[-<region>]`: one name per recipe (base included) and region. */
export const chromiumImageName = (region?: string, base: string = BASE_IMAGE): string => {
  const digest = createHash("sha256").update(chromiumRecipe(base).toDockerfile(), "utf8").digest("hex").slice(0, 12);
  const normal = normalizeRegion(region);
  const suffix = normal === undefined ? "" : `-${trimDashes(normal.replace(/[^A-Za-z0-9._-]+/gu, "-"))}`;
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

/**
 * A registry reference that can stand on a `FROM` line: not blank, and no whitespace or control
 * characters, so it can never add lines of its own to the recipe.
 */
const isRegistryRef = (ref: unknown): ref is string =>
  typeof ref === "string" && ref !== "" && !/[\s\p{Cc}]/u.test(ref);

/** The registry reference of a platform default image, or `undefined` when it has none to build on. */
const registryRef = (image: Image): string | undefined => {
  const source = image.source;
  return source?.type === "registry" && isRegistryRef(source.ref) ? source.ref : undefined;
};

/**
 * The registry reference of Daytona's default image right now: the base of the Chromium recipe.
 *
 * Read from the platform images (`images.iter({ platform: "true" })`), keeping the ones marked
 * default that come from a registry. With a region, the default of that region (its `region`, or
 * one of its `availableIn`). Without one, the reference every default shares, or, when regions
 * differ, the newest default's (ties: the smallest region name). When no default qualifies, or the
 * platform images cannot be read, {@link BASE_IMAGE}, the default as of this release.
 */
export const defaultBaseImage = async (daytona: Daytona, region?: string): Promise<string> => {
  region = normalizeRegion(region);
  let defaults: { readonly ref: string; readonly image: Image }[];
  try {
    defaults = await retried(async () => {
      const found: { readonly ref: string; readonly image: Image }[] = [];
      for await (const image of daytona.v2.images.iter({ platform: "true" })) {
        const ref = image.default ? registryRef(image) : undefined;
        if (ref !== undefined) found.push({ ref, image });
      }
      return found;
    });
  } catch (error: unknown) {
    if (!(error instanceof DaytonaError)) throw error;
    warn(`could not read Daytona's default image (${errorName(error)}); building Chromium on ${BASE_IMAGE}`);
    return BASE_IMAGE;
  }
  const candidates = region === undefined
    ? defaults
    : defaults.filter(({ image }) => image.region === region || image.availableIn.includes(region));
  const refs = new Set(candidates.map(({ ref }) => ref));
  const [only] = refs;
  if (refs.size === 1 && only !== undefined) return only;
  const newest = [...candidates].sort((left, right) =>
    (right.image.createdAt ?? "").localeCompare(left.image.createdAt ?? "") || (left.image.region ?? "").localeCompare(right.image.region ?? ""),
  )[0];
  if (newest !== undefined) return newest.ref;
  debug(`no Daytona default image${region === undefined ? "" : ` in ${region}`} to build on; building Chromium on ${BASE_IMAGE}`);
  return BASE_IMAGE;
};

const getOrBuild = async (daytona: Daytona, name: string, region: string | undefined, base: string): Promise<Image> => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await retried(() => daytona.v2.images.get(name));
    } catch (error: unknown) {
      if (!(error instanceof DaytonaNotFoundError)) throw error;
    }
    try {
      return await retried(() => daytona.v2.images.build(chromiumRecipe(base), { name, ...(region === undefined ? {} : { region }) }));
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

const ensure = async (daytona: Daytona, name: string, region: string | undefined, base: string): Promise<string> => {
  for (const rebuild of [false, true]) {
    const image = await getOrBuild(daytona, name, region, base);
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

export type ChromiumImageOptions = {
  /**
   * The region to build the image in and to read Daytona's default image for; the same value as
   * `createParams.region` of the sandboxes that will boot it. Omitted: the project's default region.
   */
  readonly region?: string;
};

/**
 * The id of a ready Chromium image in your project: Daytona's current default image plus Chromium,
 * fonts, `curl` and `procps`. It is built the first time a project (and region) asks for it, which
 * takes about half a minute, and reused after that; a new Daytona default gets a new image. Pass the
 * id as `createParams.image` to `DaytonaComputer` (or `DaytonaBrowser`, which uses it by default).
 *
 * Throws `ChromiumImageError` when the image fails to build twice or is not ready within 15 minutes.
 */
export const chromiumImage = async (daytona: Daytona, options: ChromiumImageOptions = {}): Promise<string> => {
  const region = normalizeRegion(options.region);
  const base = await defaultBaseImage(daytona, region);
  const name = chromiumImageName(region, base);
  let builds = pending.get(daytona);
  if (builds === undefined) {
    builds = new Map();
    pending.set(daytona, builds);
  }
  const running = builds.get(name);
  if (running !== undefined) return running;
  const build = ensure(daytona, name, region, base).finally(() => builds.delete(name));
  builds.set(name, build);
  return build;
};
