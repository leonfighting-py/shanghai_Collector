// 零依赖静态检查脚本（npm run lint）：
// 1. 全仓 .js/.mjs 语法校验（node --check）；src/app/ 下的 Next.js JSX 文件无法被原生
//    Node 语法解析器解析，仅当报 `Unexpected token '<'` 时按 JSX 放行（交由 next build 校验）。
// 2. public/ 静态资源单文件体积守卫（默认上限 5 MB），防止大文件混入 Workers Assets。
// 3. 禁止目录与误提交路径守卫（例如 deep-research-reports/ 等无关大目录）。
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

export const DEFAULT_SCAN_DIRS = ["src", "scripts", "miniprogram", "cloudrun", "test"];
export const IGNORED_DIRS = new Set([
  "node_modules",
  ".next",
  ".open-next",
  ".git",
  ".wrangler",
  ".worktrees",
  "out",
  "coverage",
]);
export const DEFAULT_MAX_PUBLIC_ASSET_BYTES = 5 * 1024 * 1024; // 5 MB
export const FORBIDDEN_DIRS = ["deep-research-reports"];
export const FORBIDDEN_TRACKED_PREFIXES = [
  "deep-research-reports/",
  ".backup/",
  ".workbuddy/",
  ".worktrees/",
  "out/",
  "supabase/.temp/",
];

const PURE_JS_APP_FILENAMES = new Set(["route.js", "robots.js", "sitemap.js", "middleware.js"]);

function toPosix(relPath) {
  return relPath.split(path.sep).join("/");
}

export function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 仅允许 src/app/ 下非 route/robots/sitemap/middleware 的 .js 文件包含 JSX。
 * src/lib/、scripts/、miniprogram/、cloudrun/、test/ 以及 *.mjs 均不允许跳过。
 */
export function isAllowedJsxFile(relPath) {
  const normalized = toPosix(relPath);
  if (!normalized.startsWith("src/app/") || !normalized.endsWith(".js")) {
    return false;
  }
  const base = path.posix.basename(normalized);
  return !PURE_JS_APP_FILENAMES.has(base);
}

/**
 * 收集需要做语法校验的 .js / .mjs 文件（返回相对路径，按字典序排序）。
 */
export function collectJsFiles(
  rootDir,
  { scanDirs = DEFAULT_SCAN_DIRS, includeRootFiles = true } = {},
) {
  const files = [];

  if (includeRootFiles && fs.existsSync(rootDir)) {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (entry.isFile() && (entry.name.endsWith(".js") || entry.name.endsWith(".mjs"))) {
        files.push(entry.name);
      }
    }
  }

  function walk(absDir, relDir) {
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const nextAbs = path.join(absDir, entry.name);
      const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(nextAbs, nextRel);
      } else if (entry.isFile() && (entry.name.endsWith(".js") || entry.name.endsWith(".mjs"))) {
        files.push(nextRel);
      }
    }
  }

  for (const dir of scanDirs) {
    const absDir = path.join(rootDir, dir);
    if (fs.existsSync(absDir) && fs.statSync(absDir).isDirectory()) {
      walk(absDir, toPosix(dir));
    }
  }

  files.sort();
  return files;
}

function summarizeSyntaxError(stderr = "") {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean);
  const syntaxLine = lines.find((line) => line.includes("SyntaxError:"));
  const locationLine = lines[0] || "";
  if (syntaxLine && locationLine && syntaxLine !== locationLine) {
    return `${locationLine} — ${syntaxLine}`;
  }
  return syntaxLine || locationLine || "未知语法错误";
}

/**
 * 1) 全仓 .js / .mjs `node --check` 语法校验。
 */
export async function checkJsSyntax(
  rootDir,
  {
    scanDirs = DEFAULT_SCAN_DIRS,
    includeRootFiles = true,
    concurrency = Math.min(8, Math.max(2, os.availableParallelism?.() ?? 4)),
  } = {},
) {
  const files = collectJsFiles(rootDir, { scanDirs, includeRootFiles });
  const errors = [];
  const skippedJsx = [];
  let checkedCount = 0;

  let cursor = 0;
  async function worker() {
    while (cursor < files.length) {
      const idx = cursor;
      cursor += 1;
      const relPath = files[idx];
      const absPath = path.join(rootDir, relPath);
      try {
        await execFile(process.execPath, ["--check", absPath], {
          windowsHide: true,
          maxBuffer: 1024 * 1024,
        });
        checkedCount += 1;
      } catch (err) {
        const stderr = String(err?.stderr || err?.message || "");
        if (isAllowedJsxFile(relPath) && stderr.includes("SyntaxError: Unexpected token '<'")) {
          skippedJsx.push(relPath);
          continue;
        }
        errors.push(`[syntax] ${relPath}: ${summarizeSyntaxError(stderr)}`);
      }
    }
  }

  const workerCount = Math.min(concurrency, Math.max(1, files.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  skippedJsx.sort();
  errors.sort();

  return {
    totalFiles: files.length,
    checkedCount,
    skippedJsx,
    errors,
  };
}

/**
 * 2) public/ 静态资源单文件体积守卫。
 */
export function checkPublicAssets(
  rootDir,
  { maxBytes = DEFAULT_MAX_PUBLIC_ASSET_BYTES } = {},
) {
  const publicDir = path.join(rootDir, "public");
  const errors = [];
  let checkedCount = 0;
  let largestFile = null;

  function walk(absDir, relDir) {
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const nextAbs = path.join(absDir, entry.name);
      const nextRel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(nextAbs, nextRel);
      } else if (entry.isFile()) {
        const { size } = fs.statSync(nextAbs);
        checkedCount += 1;
        if (!largestFile || size > largestFile.size) {
          largestFile = { path: nextRel, size };
        }
        if (size > maxBytes) {
          errors.push(
            `[public-size] ${nextRel} 体积为 ${formatMB(size)}，超过单文件上限 ${formatMB(maxBytes)}（请压缩或外置，避免超大静态资源混入 Workers Assets）`,
          );
        }
      }
    }
  }

  walk(publicDir, "public");
  errors.sort();

  return {
    checkedCount,
    maxBytes,
    largestFile,
    errors,
  };
}

/**
 * 3) 误提交目录 / 禁止路径检查。
 */
export async function checkForbiddenPaths(
  rootDir,
  {
    forbiddenDirs = FORBIDDEN_DIRS,
    forbiddenTrackedPrefixes = FORBIDDEN_TRACKED_PREFIXES,
    checkGitTracked = true,
  } = {},
) {
  const errors = [];
  const reportedPrefixes = new Set();

  for (const relPath of forbiddenDirs) {
    const absPath = path.join(rootDir, relPath);
    if (fs.existsSync(absPath)) {
      reportedPrefixes.add(`${toPosix(relPath).replace(/\/+$/, "")}/`);
      errors.push(
        `[forbidden-path] 检测到禁止入库的路径：${relPath}（与业务无关或体积过大，请删除并确保已加入 .gitignore）`,
      );
    }
  }

  if (checkGitTracked && fs.existsSync(path.join(rootDir, ".git"))) {
    try {
      const { stdout } = await execFile("git", ["ls-files", "-z"], {
        cwd: rootDir,
        maxBuffer: 10 * 1024 * 1024,
      });
      const trackedFiles = stdout.split("\0").filter(Boolean);
      const trackedHits = new Set();
      for (const file of trackedFiles) {
        const normalized = toPosix(file);
        if (!fs.existsSync(path.join(rootDir, file))) continue;
        const matchedPrefix = forbiddenTrackedPrefixes.find((prefix) =>
          normalized.startsWith(prefix),
        );
        if (matchedPrefix) {
          if (!reportedPrefixes.has(matchedPrefix)) {
            trackedHits.add(matchedPrefix);
          }
          continue;
        }
        if (normalized.endsWith(".dump")) {
          trackedHits.add(normalized);
        }
      }
      for (const hit of Array.from(trackedHits).sort()) {
        errors.push(
          `[forbidden-path] 检测到被 Git 跟踪的误提交产物：${hit}（请从仓库移除并保持在 .gitignore 中）`,
        );
      }
    } catch {
      // 非 Git 环境或 git 不可用时跳过 index 检查，仅保留文件系统检查
    }
  }

  errors.sort();
  return { errors };
}

export async function runLintChecks(rootDir, options = {}) {
  const [syntax, forbidden] = await Promise.all([
    checkJsSyntax(rootDir, options.syntax),
    checkForbiddenPaths(rootDir, options.forbidden),
  ]);
  const publicAssets = checkPublicAssets(rootDir, options.publicAssets);
  const errors = [...syntax.errors, ...publicAssets.errors, ...forbidden.errors];

  return {
    ok: errors.length === 0,
    syntax,
    publicAssets,
    forbidden,
    errors,
  };
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectExecution()) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const startedAt = Date.now();
  const result = await runLintChecks(rootDir);
  const elapsedMs = Date.now() - startedAt;

  console.log(
    `[lint] 语法校验：通过 ${result.syntax.checkedCount} 个文件` +
      (result.syntax.skippedJsx.length > 0
        ? `（跳过 ${result.syntax.skippedJsx.length} 个 src/app/ JSX 文件，由 next build 校验）`
        : ""),
  );

  const largestSummary = result.publicAssets.largestFile
    ? `，最大单文件 ${result.publicAssets.largestFile.path}（${formatMB(result.publicAssets.largestFile.size)}）`
    : "";
  console.log(
    `[lint] public/ 体积守卫：检查 ${result.publicAssets.checkedCount} 个文件，上限 ${formatMB(result.publicAssets.maxBytes)}${largestSummary}`,
  );
  console.log(`[lint] 禁止路径检查：${result.forbidden.errors.length === 0 ? "通过" : "存在异常"}`);

  if (!result.ok) {
    console.error(`\n[lint] 失败，共 ${result.errors.length} 项问题：`);
    for (const message of result.errors) {
      console.error(`  - ${message}`);
    }
    process.exit(1);
  }

  console.log(`[lint] 全部通过（${elapsedMs} ms）`);
}
