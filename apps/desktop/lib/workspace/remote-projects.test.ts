import { describe, expect, test } from "bun:test";
import {
  findRemoteProjectConflict,
  isWslRemoteProject,
  normalizeRemotePath,
  type RemoteProject,
} from "./remote-projects";

const base = {
  hostId: "host-1",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const projects: RemoteProject[] = [
  {
    ...base,
    id: "rp-1",
    name: "示例项目",
    hostId: "host-1",
    remotePath: "/home/me/demo",
  },
  {
    ...base,
    id: "rp-2",
    name: "Docs",
    hostId: "host-1",
    remotePath: "/home/me/docs",
  },
  {
    ...base,
    id: "rp-3",
    name: "Same name other host",
    hostId: "host-2",
    remotePath: "/home/me/demo",
  },
];

describe("远程项目冲突检查", () => {
  test("路径规范化只影响比较，不吞掉根目录", () => {
    expect(normalizeRemotePath("/home/me/demo/")).toEqual("/home/me/demo");
    expect(normalizeRemotePath("/")).toEqual("/");
    expect(normalizeRemotePath("  ")).toEqual("/");
  });

  test("同名（忽略大小写）拒绝，编辑自身不冲突", () => {
    expect(
      findRemoteProjectConflict(projects, {
        name: "示例项目",
        hostId: "host-1",
        remotePath: "/elsewhere",
      })?.kind,
    ).toEqual("name");
    expect(
      findRemoteProjectConflict(projects, {
        name: "docs",
        hostId: "host-1",
        remotePath: "/elsewhere",
      })?.kind,
    ).toEqual("name");
    expect(
      findRemoteProjectConflict(projects, {
        id: "rp-2",
        name: "Docs",
        hostId: "host-1",
        remotePath: "/home/me/docs",
      }),
    ).toEqual(null);
  });

  test("同主机同远端路径拒绝（尾斜杠等价），不同主机允许", () => {
    const conflict = findRemoteProjectConflict(projects, {
      name: "另一个名字",
      hostId: "host-1",
      remotePath: "/home/me/demo/",
    });
    expect(conflict?.kind).toEqual("path");
    expect(conflict?.project.id).toEqual("rp-1");
    expect(
      findRemoteProjectConflict(projects, {
        name: "另一个名字",
        hostId: "host-2",
        remotePath: "/home/me/docs",
      }),
    ).toEqual(null);
  });

  test("WSL 项目：同发行版同路径冲突、不同发行版/SSH 同名路径不冲突", () => {
    const withWsl: RemoteProject[] = [
      ...projects,
      {
        id: "rp-wsl",
        name: "WSL Demo",
        kind: "wsl",
        distro: "Ubuntu-24.04",
        remotePath: "/home/me/demo",
        createdAt: base.createdAt,
      },
    ];
    expect(isWslRemoteProject(withWsl[3]!)).toBe(true);
    expect(isWslRemoteProject(withWsl[0]!)).toBe(false);
    const conflict = findRemoteProjectConflict(withWsl, {
      name: "另一个名字",
      kind: "wsl",
      distro: "Ubuntu-24.04",
      remotePath: "/home/me/demo/",
    });
    expect(conflict?.kind).toEqual("path");
    expect(conflict?.project.id).toEqual("rp-wsl");
    expect(
      findRemoteProjectConflict(withWsl, {
        name: "另一个名字",
        kind: "wsl",
        distro: "Debian",
        remotePath: "/home/me/demo",
      }),
    ).toEqual(null);
    // 同一路径在 SSH 主机与 WSL 发行版上是不同目标
    expect(
      findRemoteProjectConflict(withWsl, {
        name: "SSH demo",
        kind: "ssh",
        hostId: "host-1",
        remotePath: "/home/me/demo",
      })?.project.id,
    ).toEqual("rp-1");
    // 编辑自身不冲突
    expect(
      findRemoteProjectConflict(withWsl, {
        id: "rp-wsl",
        name: "WSL Demo",
        kind: "wsl",
        distro: "Ubuntu-24.04",
        remotePath: "/home/me/demo",
      }),
    ).toEqual(null);
  });
});
