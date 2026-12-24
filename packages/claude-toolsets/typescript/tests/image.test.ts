import { createHash } from "node:crypto";

import { Daytona } from "@daytona/sdk";
import {
  ConnectionError,
  ForbiddenError,
  ImageNameTakenError,
  LimitExceededError,
  NotFoundError,
  RateLimitError,
  RequestTimeoutError,
  type Image,
} from "@daytona/sdk/v2";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BASE_IMAGE,
  ChromiumImageError,
  IMAGE_CALL_ATTEMPTS,
  IMAGE_TIMEOUT,
  RECIPE,
  chromiumImage,
  chromiumImageName,
  ensureChromiumImage,
} from "../src/image.js";

const image = (id: string, status: string): Image => ({ id, status }) as Image;

/** A real client whose `v2.images` is replaced by fakes of the three calls the driver makes. */
const client = () => {
  const daytona = new Daytona({ apiKey: "dtn_test" });
  const images = {
    get: vi.fn<(id: string, options?: object) => Promise<Image>>(),
    build: vi.fn<(builder: unknown, options?: object) => Promise<Image>>(),
    delete: vi.fn<(id: string) => Promise<void>>(async () => undefined),
  };
  Object.defineProperty(daytona.v2, "images", { value: images });
  return { daytona, images };
};

afterEach(() => {
  vi.useRealTimers();
});

/** Runs `promise` to completion while fake timers skip every retry pause. */
const settled = async <T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> => {
  const outcome = Promise.allSettled([promise]);
  await vi.runAllTimersAsync();
  const [result] = await outcome;
  if (result === undefined) throw new Error("no result");
  return result;
};

describe("Chromium image", () => {
  it("adds Chromium to Daytona's pinned default image, as root", () => {
    expect(chromiumImage().toDockerfile()).toBe(`FROM ${BASE_IMAGE}\nUSER root\nRUN ${RECIPE}\n`);
    expect(RECIPE).toContain("chromium");
  });

  it("is named after its recipe, so the Python package's image of the same recipe is the same one", () => {
    const digest = createHash("sha256").update(chromiumImage().toDockerfile()).digest("hex").slice(0, 12);
    expect(chromiumImageName()).toBe(`daytona-claude-toolsets-chromium-${digest}`);
    // The name the Python package computes for the same recipe (checked against `to_dockerfile()`).
    expect(chromiumImageName()).toBe("daytona-claude-toolsets-chromium-81aaa9c133df");
    expect(chromiumImageName("  ")).toBe(chromiumImageName());
    expect(chromiumImageName(" us east/1 ")).toBe(`daytona-claude-toolsets-chromium-${digest}-us-east-1`);
  });

  it("uses the image the project already has", async () => {
    const { daytona, images } = client();
    images.get.mockResolvedValueOnce(image("img_ready", "ready"));

    expect(await ensureChromiumImage(daytona)).toBe("img_ready");
    expect(images.get).toHaveBeenCalledWith(chromiumImageName());
    expect(images.build).not.toHaveBeenCalled();
  });

  it("builds a missing image under its name and its trimmed region, and waits for it", async () => {
    const { daytona, images } = client();
    images.get.mockRejectedValueOnce(new NotFoundError("no such image", { statusCode: 404 })).mockResolvedValueOnce(image("img_new", "ready"));
    images.build.mockResolvedValueOnce(image("img_new", "building"));

    expect(await ensureChromiumImage(daytona, " eu ")).toBe("img_new");
    expect(images.get).toHaveBeenCalledWith(chromiumImageName("eu"));
    expect(images.build).toHaveBeenCalledWith(expect.anything(), { name: chromiumImageName("eu"), region: "eu" });
    expect(images.get).toHaveBeenLastCalledWith("img_new", { wait: "ready", timeoutSeconds: IMAGE_TIMEOUT });
  });

  it("reads the image another process named first", async () => {
    const { daytona, images } = client();
    images.get
      .mockRejectedValueOnce(new NotFoundError("no such image", { statusCode: 404 }))
      .mockResolvedValueOnce(image("img_theirs", "ready"));
    images.build.mockRejectedValueOnce(new ImageNameTakenError("taken", { statusCode: 409 }));

    expect(await ensureChromiumImage(daytona)).toBe("img_theirs");
  });

  it("builds a blank region as no region", async () => {
    const { daytona, images } = client();
    images.get.mockRejectedValueOnce(new NotFoundError("no such image", { statusCode: 404 }));
    images.build.mockResolvedValueOnce(image("img_new", "ready"));

    await ensureChromiumImage(daytona, "  ");
    expect(images.build).toHaveBeenCalledWith(expect.anything(), { name: chromiumImageName() });
  });

  it("deletes a failed image and builds it once more", async () => {
    // The SDK's wait returns a build that settled as failed; it does not throw.
    const { daytona, images } = client();
    images.get
      .mockResolvedValueOnce(image("img_failed", "building"))
      .mockResolvedValueOnce(image("img_failed", "failed"))
      .mockRejectedValueOnce(new NotFoundError("no such image", { statusCode: 404 }))
      .mockResolvedValueOnce(image("img_second", "ready"));
    images.build.mockResolvedValueOnce(image("img_second", "pending"));

    expect(await ensureChromiumImage(daytona)).toBe("img_second");
    expect(images.delete).toHaveBeenCalledWith("img_failed");
  });

  it("gives up after a second failed build", async () => {
    const { daytona, images } = client();
    images.get.mockImplementation(async (id, options) => {
      if (options !== undefined) return image("img_failed", "error");
      if (id.startsWith("daytona-claude-toolsets-chromium-")) return image("img_failed", "building");
      throw new Error(`unexpected read of ${id}`);
    });

    await expect(ensureChromiumImage(daytona)).rejects.toBeInstanceOf(ChromiumImageError);
    expect(images.delete).toHaveBeenCalledTimes(1);
  });

  it("names the image and its deadline when the build is not ready in time", async () => {
    const { daytona, images } = client();
    const timeout = new RequestTimeoutError("image did not settle", { statusCode: 408 });
    images.get.mockResolvedValueOnce(image("img_slow", "building")).mockRejectedValueOnce(timeout);

    const error = await ensureChromiumImage(daytona).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ChromiumImageError);
    expect((error as Error).message).toBe(`the Daytona image ${chromiumImageName()} was not ready after ${IMAGE_TIMEOUT}s`);
    expect((error as Error).cause).toBe(timeout);
  });

  it("goes on when the failed image is already gone, and reports any other delete failure", async () => {
    const gone = client();
    gone.images.get
      .mockResolvedValueOnce(image("img_failed", "building"))
      .mockResolvedValueOnce(image("img_failed", "failed"))
      .mockResolvedValueOnce(image("img_second", "ready"));
    gone.images.delete.mockRejectedValueOnce(new NotFoundError("gone", { statusCode: 404 }));
    expect(await ensureChromiumImage(gone.daytona)).toBe("img_second");

    const refused = client();
    const forbidden = new ForbiddenError("no delete permission", { statusCode: 403 });
    refused.images.get.mockResolvedValueOnce(image("img_failed", "building")).mockResolvedValueOnce(image("img_failed", "failed"));
    refused.images.delete.mockRejectedValueOnce(forbidden);
    await expect(ensureChromiumImage(refused.daytona)).rejects.toBe(forbidden);
    expect(refused.images.build).not.toHaveBeenCalled();
  });

  it("waits out a rate limit for as long as the server asks, at most 10 seconds", async () => {
    vi.useFakeTimers();
    const { daytona, images } = client();
    images.get
      .mockRejectedValueOnce(new RateLimitError("slow down", { statusCode: 429, retryAfterSeconds: 3 }))
      .mockRejectedValueOnce(new RateLimitError("slow down", { statusCode: 429, retryAfterSeconds: 60 }))
      .mockResolvedValueOnce(image("img_ready", "ready"));
    const sleeps: number[] = [];
    const timeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number) => { sleeps.push(ms ?? 0); return timeout(handler, ms); }) as typeof setTimeout);

    const result = await settled(ensureChromiumImage(daytona));

    expect(result).toEqual({ status: "fulfilled", value: "img_ready" });
    expect(sleeps).toEqual([3000, 10_000]);
  });

  it("retries a lost connection with back-off, up to the attempt limit", async () => {
    vi.useFakeTimers();
    const { daytona, images } = client();
    const lost = new ConnectionError("socket hang up");
    images.get.mockRejectedValue(lost);

    const result = await settled(ensureChromiumImage(daytona));

    expect(result).toEqual({ status: "rejected", reason: lost });
    expect(images.get).toHaveBeenCalledTimes(IMAGE_CALL_ATTEMPTS);
  });

  it("does not retry an exhausted quota", async () => {
    const { daytona, images } = client();
    const exhausted = new LimitExceededError("quota", { statusCode: 429 });
    images.build.mockRejectedValueOnce(exhausted);
    images.get.mockRejectedValueOnce(new NotFoundError("no such image", { statusCode: 404 }));

    await expect(ensureChromiumImage(daytona)).rejects.toBe(exhausted);
    expect(images.build).toHaveBeenCalledOnce();
  });

  it("shares one build between browsers created together", async () => {
    const { daytona, images } = client();
    let finish: (value: Image) => void = () => undefined;
    images.get.mockImplementationOnce(() => new Promise<Image>((resolve) => { finish = resolve; }));

    const first = ensureChromiumImage(daytona);
    const second = ensureChromiumImage(daytona);
    finish(image("img_shared", "ready"));

    expect(await Promise.all([first, second])).toEqual(["img_shared", "img_shared"]);
    expect(images.get).toHaveBeenCalledOnce();
  });
});
