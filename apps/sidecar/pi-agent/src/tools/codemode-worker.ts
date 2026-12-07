/**
 * PTC 沙箱 worker 的编译入口。
 *
 * 单文件 `bun build --compile` 需要一个固定的相对 entry key
 * （`./src/tools/codemode-worker.ts`，见 pi-harness 的 codemode-runtime.ts），
 * 因此这里保留入口文件，实际实现放在 pi-harness 包内。
 */
import "pi-harness/codemode-worker";
