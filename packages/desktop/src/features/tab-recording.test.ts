import { chromium } from "playwright";
import { expect, it } from "vitest";
import { chromeShare, startChromeShare } from "./chrome-share.js";

// Real picker, encoder, file stream and playback. Supply deterministic tab pixels
// and a private filesystem destination without touching any personal window.
it.each([false, true])(
  "saves a playable tab video with extension control=%s",
  async (connected) => {
    const browser = await chromium.launch({ headless: true });
    const guest = {};
    try {
      let address = "";
      await startChromeShare(guest, "", true, async (url) => {
        address = url;
      });
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      if (connected)
        await page.addInitScript(() => {
          const host = window as unknown as { chrome?: object };
          host.chrome ??= {};
          Object.assign(host.chrome, {
            runtime: {
              connect() {
                let reply: (message: unknown) => void;
                return {
                  onDisconnect: { addListener() {} },
                  onMessage: {
                    addListener(listener: typeof reply) {
                      reply = listener;
                    },
                  },
                  disconnect() {},
                  postMessage(data: { code?: string; seq?: number }) {
                    if (data.code) {
                      reply({ ready: true, protocol: 2 });
                      reply({ stream: "test", origin: "https://example.org" });
                    } else if (data.seq) {
                      queueMicrotask(() =>
                        reply({
                          seq: data.seq,
                          result: { ok: true, epoch: 1, frameId: crypto.randomUUID() },
                        }),
                      );
                    }
                  },
                };
              },
            },
          });
        });
      await page.goto(address);
      page.setDefaultTimeout(5000);
      if (!connected) {
        await page.locator("#control").click();
        await page.waitForFunction(() => document.querySelector("details")?.open);
        expect(await page.locator("#status").innerText()).toContain("확장");
      } else expect(await page.locator("details").getAttribute("open")).toBeNull();
      expect(await page.locator("#recordRow").isVisible()).toBe(false);
      await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 320;
        canvas.height = 180;
        const ctx = canvas.getContext("2d")!;
        let tick = 0;
        setInterval(() => {
          ctx.fillStyle = tick++ % 2 ? "red" : "green";
          ctx.fillRect(0, 0, 320, 180);
        }, 60);
        const stream = canvas.captureStream(15);
        const track = stream.getVideoTracks()[0]!;
        const settings = track.getSettings.bind(track);
        Object.assign(track, { getSettings: () => ({ ...settings(), displaySurface: "browser" }) });
        const create = window.MediaRecorder;
        Object.assign(window, {
          MediaRecorder: class extends create {
            constructor(input: MediaStream, options?: MediaRecorderOptions) {
              super(input, options);
              const video = input.getVideoTracks()[0]!;
              if (
                video === track ||
                video.getConstraints().width === undefined ||
                video.getConstraints().height === undefined
              )
                throw Error("Recording requires an independent fixed-size track");
            }
          },
        });
        const configured = new WeakSet<object>();
        Object.assign(window, {
          CaptureController: class {
            setFocusBehavior(value: string) {
              if (value !== "no-focus-change") throw Error("Unexpected focus change");
              configured.add(this);
            }
          },
        });
        Object.assign(navigator.mediaDevices, {
          getDisplayMedia: async (options: { controller?: object }) => {
            if (!options.controller || !configured.has(options.controller))
              throw Error("Missing preconfigured focus policy");
            return stream;
          },
          getUserMedia: async () => stream,
        });
        let cancel = true;
        Object.assign(window, {
          showSaveFilePicker: async ({ suggestedName }: { suggestedName: string }) => {
            if (cancel) {
              cancel = false;
              throw new DOMException("Cancelled", "AbortError");
            }
            const dir = await navigator.storage.getDirectory();
            const file = await dir.getFileHandle(suggestedName, { create: true });
            Object.assign(window, { readMovie: () => file.getFile() });
            return file;
          },
        });
      });
      await page.locator(connected ? "#control" : "#view").click();
      const record = page.locator("#recordButton");
      await record.click();
      expect(!!chromeShare(guest)?.control).toBe(connected);
      expect(await record.innerText()).toBe("녹화 시작");
      await record.click();
      await page.getByText("녹화 중지", { exact: true }).waitFor();
      await page.waitForTimeout(1300);
      await record.click();
      await page.getByText(/저장 완료/).waitFor();
      const result = await page.evaluate(async () => {
        const file = await (window as unknown as { readMovie: () => Promise<File> }).readMovie();
        const video = document.createElement("video");
        video.muted = true;
        video.src = URL.createObjectURL(file);
        await video.play();
        return [file.size, video.videoWidth, video.videoHeight];
      });
      expect(result[0]).toBeGreaterThan(0);
      expect(result.slice(1)).toEqual([320, 180]);
      await record.click();
      await page.getByText("녹화 중지", { exact: true }).waitFor();
      await page.waitForTimeout(500);
      await page.locator("#view").click();
      await page.getByText(/저장 완료/).waitFor();
      expect(await record.isDisabled()).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      chromeShare(guest)?.stop();
      await browser.close();
    }
  },
  30000,
);
