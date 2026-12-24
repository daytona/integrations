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
import { ImageBuildFailedError, ImageBuilder, ImageNameTakenError, type Image } from "@daytona/sdk/v2";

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

/** `daytona-claude-toolsets-chromium-<recipe hash>[-<region>]`: one name per recipe and region. */
export const chromiumImageName = (region?: string): string => {
  const digest = createHash("sha256").update(chromiumImage().toDockerfile(), "utf8").digest("hex").slice(0, 12);
  const suffix = region?.trim() ? `-${region.trim().replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "")}` : "";
  return `${IMAGE_PREFIX}${digest}${suffix}`;
};

const getOrBuild = async (daytona: Daytona, name: string, region: string | undefined): Promise<Image> => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await daytona.v2.images.get(name);
    } catch (error: unknown) {
      if (!(error instanceof DaytonaNotFoundError)) throw error;
    }
    try {
      return await daytona.v2.images.build(chromiumImage(), { name, ...(region?.trim() ? { region } : {}) });
    } catch (error: unknown) {
      // Another process named it first: read theirs.
      if (!(error instanceof ImageNameTakenError)) throw error;
    }
  }
  throw new ChromiumImageError(`the Daytona image ${name} could neither be read nor built`);
};

const ready = async (daytona: Daytona, image: Image): Promise<Image | undefined> => {
  try {
    return await daytona.v2.images.get(image.id, { wait: "ready", timeoutSeconds: IMAGE_TIMEOUT });
  } catch (error: unknown) {
    if (error instanceof ImageBuildFailedError) return undefined;
    throw error;
  }
};

const ensure = async (daytona: Daytona, region: string | undefined): Promise<string> => {
  const name = chromiumImageName(region);
  for (const rebuild of [false, true]) {
    const image = await getOrBuild(daytona, name, region);
    const settled = image.status === "ready" ? image : await ready(daytona, image);
    if (settled !== undefined && settled.status === "ready") return settled.id;
    if (rebuild) break;
    debug(`the Daytona image ${name} failed to build; deleting it and building it again`);
    try {
      await daytona.v2.images.delete(image.id);
    } catch (error: unknown) {
      // Another process deleted it first, or it is gone already: the next read tells.
      debug(`could not delete the failed image: ${errorName(error)}`);
    }
  }
  throw new ChromiumImageError(`the Daytona image ${name} failed to build`);
};

/** One build per client and name at a time, so two browsers created together share it. */
const pending = new WeakMap<Daytona, Map<string, Promise<string>>>();

/** The id of the ready Chromium image in `region`, built first if the project lacks it. */
export const ensureChromiumImage = async (daytona: Daytona, region?: string): Promise<string> => {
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
