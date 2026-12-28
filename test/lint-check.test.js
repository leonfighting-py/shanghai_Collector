import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  checkForbiddenPaths,
  checkJsSyntax,
  checkPublicAssets,
  isAllowedJsxFile,
  runLintChecks,
} from "../scripts/lint-check.mjs";

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shanghai-lint-test-"));
  const write = (rel, content) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };
  return Promise.resolve()
    .then(() => fn(dir, write))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

test("isAllowedJsxFile 仅放行 src/app/ 下的 UI .js 文件", () => {
  assert.equal(isAllowedJsxFile("src/app/page.js"), true);
  assert.equal(isAllowedJsxFile("src/app/components/EventBrowser.js"), true);
  assert.equal(isAllowedJsxFile("src/app/e/[slug]/page.js"), true);

  assert.equal(isAllowedJsxFile("src/app/api/events/route.js"), false);
  assert.equal(isAllowedJsxFile("src/app/robots.js"), false);
  assert.equal(isAllowedJsxFile("src/app/sitemap.js"), false);
  assert.equal(isAllowedJsxFile("src/lib/events.js"), false);
  assert.equal(isAllowedJsxFile("scripts/lint-check.mjs"), false);
  assert.equal(isAllowedJsxFile("miniprogram/app.js"), false);
});

test("checkJsSyntax 校验全仓语法、排除构建/依赖目录，并对 src/app JSX 区分放行与真实报错", async () => {
  await withTempDir(async (dir, write) => {
    write("package.json", JSON.stringify({ type: "module" }));
    write("src/lib/ok.js", "export const answer = 42;\n");
    write("scripts/ok.mjs", "export function ping() { return 'pong'; }\n");
    write("miniprogram/app.js", "const app = { ok: true }; module.exports = app;\n");
    write("cloudrun/server.js", "const port = 80; console.log(port);\n");
    write("test/sample.test.js", "export const ok = true;\n");
    // src/app 下的 JSX 页面应被识别为 JSX 并放行
    write("src/app/page.js", "export default function Page() { return <main>ok</main>; }\n");
    // node_modules / .next / .open-next 内的坏文件应被忽略
    write("src/node_modules/broken.js", "const = ;\n");
    write("src/.next/broken.js", "const = ;\n");
    write("src/.open-next/broken.js", "const = ;\n");

    const okResult = await checkJsSyntax(dir);
    assert.deepEqual(okResult.errors, []);
    assert.equal(okResult.checkedCount, 5);
    assert.deepEqual(okResult.skippedJsx, ["src/app/page.js"]);

    // 真实语法错误必须拦住（包括 route.js 里的 '<' 以及 JSX 文件里 JSX 之前的语法错）
    write("src/lib/bad.js", "export const broken = ;\n");
    write("src/app/api/bad/route.js", "export function GET() { return <bad />; }\n");
    write("src/app/layout.js", "const oops = ;\nexport default function L() { return <html />; }\n");

    const badResult = await checkJsSyntax(dir);
    assert.equal(badResult.errors.length, 3);
    assert.ok(badResult.errors.some((e) => e.includes("src/lib/bad.js")));
    assert.ok(badResult.errors.some((e) => e.includes("src/app/api/bad/route.js")));
    assert.ok(badResult.errors.some((e) => e.includes("src/app/layout.js")));
  });
});

test("checkPublicAssets 拦截超过体积上限的静态资源", async () => {
  await withTempDir(async (dir, write) => {
    write("public/images/small.bin", Buffer.alloc(512));
    write("public/media/huge.bin", Buffer.alloc(2048));

    const passResult = checkPublicAssets(dir, { maxBytes: 2048 });
    assert.deepEqual(passResult.errors, []);
    assert.equal(passResult.checkedCount, 2);
    assert.equal(passResult.largestFile?.path, "public/media/huge.bin");

    const failResult = checkPublicAssets(dir, { maxBytes: 1024 });
    assert.equal(failResult.errors.length, 1);
    assert.match(failResult.errors[0], /\[public-size\] public\/media\/huge\.bin/);
  });
});

test("checkForbiddenPaths 拦截 deep-research-reports 等禁止入库目录", async () => {
  await withTempDir(async (dir, write) => {
    const clean = await checkForbiddenPaths(dir, { checkGitTracked: false });
    assert.deepEqual(clean.errors, []);

    write("deep-research-reports/report.md", "# report\n");
    const dirty = await checkForbiddenPaths(dir, { checkGitTracked: false });
    assert.equal(dirty.errors.length, 1);
    assert.match(dirty.errors[0], /\[forbidden-path\].*deep-research-reports/);
  });
});

test("runLintChecks 汇总全部检查项并返回整体状态", async () => {
  await withTempDir(async (dir, write) => {
    write("src/lib/ok.js", "export const v = 1;\n");
    write("public/media/ok.mp4", Buffer.alloc(128));

    const pass = await runLintChecks(dir, {
      publicAssets: { maxBytes: 1024 },
      forbidden: { checkGitTracked: false },
    });
    assert.equal(pass.ok, true);
    assert.deepEqual(pass.errors, []);

    write("deep-research-reports/x.txt", "junk");
    write("public/media/too-big.gif", Buffer.alloc(2048));
    const fail = await runLintChecks(dir, {
      publicAssets: { maxBytes: 1024 },
      forbidden: { checkGitTracked: false },
    });
    assert.equal(fail.ok, false);
    assert.equal(fail.errors.length, 2);
  });
});
