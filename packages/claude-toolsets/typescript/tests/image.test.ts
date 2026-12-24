import { createHash } from "node:crypto";

import { Daytona } from "@daytona/sdk";
import { ImageBuildFailedError, ImageNameTakenError, NotFoundError, type Image } from "@daytona/sdk/v2";
import { describe, expect, it, vi } from "vitest";

import {
  BASE_IMAGE,
  ChromiumImageError,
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

  it("builds a missing image under its name and region, and waits for it", async () => {
    const { daytona, images } = client();
    images.get.mockRejectedValueOnce(new NotFoundError("no such image", { statusCode: 404 })).mockResolvedValueOnce(image("img_new", "ready"));
    images.build.mockResolvedValueOnce(image("img_new", "building"));

    expect(await ensureChromiumImage(daytona, "eu")).toBe("img_new");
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

  it("deletes a failed image and builds it once more", async () => {
    const { daytona, images } = client();
    images.get
      .mockResolvedValueOnce(image("img_failed", "building"))
      .mockRejectedValueOnce(new ImageBuildFailedError("failed", { statusCode: 409 }))
      .mockRejectedValueOnce(new NotFoundError("no such image", { statusCode: 404 }))
      .mockResolvedValueOnce(image("img_second", "ready"));
    images.build.mockResolvedValueOnce(image("img_second", "pending"));

    expect(await ensureChromiumImage(daytona)).toBe("img_second");
    expect(images.delete).toHaveBeenCalledWith("img_failed");
  });

  it("gives up after a second failed build", async () => {
    const { daytona, images } = client();
    images.get.mockImplementation(async (id, options) => {
      if (options !== undefined) throw new ImageBuildFailedError("failed", { statusCode: 409 });
      if (id.startsWith("daytona-claude-toolsets-chromium-")) return image("img_failed", "building");
      throw new Error(`unexpected read of ${id}`);
    });

    await expect(ensureChromiumImage(daytona)).rejects.toBeInstanceOf(ChromiumImageError);
    expect(images.delete).toHaveBeenCalledTimes(1);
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
