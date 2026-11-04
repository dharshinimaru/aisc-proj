import { afterEach, describe, expect, it, vi } from "vitest";

const execFile = vi.fn();
vi.mock("node:child_process", () => ({ execFile: (...a: unknown[]) => execFile(...a) }));

const { desktopNotify } = await import("../src/daemon/escalate.js");

const realPlatform = process.platform;
const setPlatform = (p: string) => Object.defineProperty(process, "platform", { value: p });
afterEach(() => {
  setPlatform(realPlatform);
  execFile.mockReset();
});

describe("desktopNotify", () => {
  it("passes text as osascript argv, never interpolated into the script", async () => {
    setPlatform("darwin");
    execFile.mockImplementation((_c, _a, _o, cb: () => void) => cb());
    const evil = 'x" & (do shell script "touch /tmp/pwned") & "';
    await desktopNotify("title", evil);
    const [cmd, args] = execFile.mock.calls[0]!;
    expect(cmd).toBe("osascript");
    expect(args.slice(0, 6)).toEqual([
      "-e", "on run argv",
      "-e", "display notification (item 1 of argv) with title (item 2 of argv)",
      "-e", "end run",
    ]);
    expect(args.slice(6)).toEqual([evil, "title"]);
    expect(args.slice(0, 6).join(" ")).not.toContain("pwned");
  });

  it("is a no-op off macOS", async () => {
    setPlatform("linux");
    await desktopNotify("t", "m");
    expect(execFile).not.toHaveBeenCalled();
  });

  it("resolves even if execFile throws or errors", async () => {
    setPlatform("darwin");
    execFile.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    await expect(desktopNotify("t", "m")).resolves.toBeUndefined();
    execFile.mockImplementation((_c, _a, _o, cb: (e: Error) => void) => cb(new Error("failed")));
    await expect(desktopNotify("t", "m")).resolves.toBeUndefined();
  });
});
