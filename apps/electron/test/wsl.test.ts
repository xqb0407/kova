import { expect, test } from "bun:test";
import { decodeWslOutput, interactiveWslSpawn } from "../main/wsl";

test("decodeWslOutput 解码 UTF-16LE（BOM/NUL 分布）与 UTF-8", () => {
  const withBom = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from("Ubuntu-24.04\r\n", "utf16le"),
  ]);
  expect(decodeWslOutput(withBom)).toBe("Ubuntu-24.04\r\n");
  const noBom = Buffer.from("Ubuntu\r\n", "utf16le");
  expect(decodeWslOutput(noBom)).toBe("Ubuntu\r\n");
  expect(decodeWslOutput(Buffer.from("plain utf8", "utf8"))).toBe("plain utf8");
});

test("interactiveWslSpawn 复用发行版并带 --cd（仅绝对 POSIX 路径）", () => {
  const prev = process.env.PI_WSL_BIN;
  process.env.PI_WSL_BIN = "/tmp/fake-wsl";
  try {
    expect(interactiveWslSpawn("Ubuntu", "/home/me/demo")).toEqual({
      file: "/tmp/fake-wsl",
      args: ["-d", "Ubuntu", "--cd", "/home/me/demo"],
    });
    expect(interactiveWslSpawn("Ubuntu", "C:\\Users\\me")).toEqual({
      file: "/tmp/fake-wsl",
      args: ["-d", "Ubuntu"],
    });
    expect(interactiveWslSpawn("-bad", "/home/me")).toBeNull();
    expect(interactiveWslSpawn("", "/home/me")).toBeNull();
  } finally {
    if (prev === undefined) delete process.env.PI_WSL_BIN;
    else process.env.PI_WSL_BIN = prev;
  }
});
