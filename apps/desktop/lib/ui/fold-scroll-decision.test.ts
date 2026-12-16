import { describe, expect, it } from "bun:test";

import { decideFoldRepin } from "./fold-scroll-decision";

const base = {
  pinnedTop: 483,
  maxTop: 630,
  scrollTop: 483,
  userInterrupted: false,
  positionLost: false,
};

describe("折叠回钉决策", () => {
  it("位置没动：什么都不做", () => {
    expect(decideFoldRepin(base)).toBe("none");
  });

  it("位置被夹走、但钉位仍可达：钉回去", () => {
    expect(
      decideFoldRepin({ ...base, scrollTop: 457.5, maxTop: 630 }),
    ).toBe("pin");
  });

  it("钉位不可达（内容比钉位还矮）：判定为位置已丢", () => {
    expect(
      decideFoldRepin({ ...base, scrollTop: 457.5, maxTop: 457 }),
    ).toBe("lost");
  });

  it("已放手后不再回钉（避免内容长回来时猛地跳一截）", () => {
    expect(
      decideFoldRepin({
        ...base,
        scrollTop: 457.5,
        maxTop: 630,
        positionLost: true,
      }),
    ).toBe("none");
  });

  it("用户自己滚过：让位", () => {
    expect(
      decideFoldRepin({
        ...base,
        scrollTop: 300,
        maxTop: 630,
        userInterrupted: true,
      }),
    ).toBe("none");
  });
});
