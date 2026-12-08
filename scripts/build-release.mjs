import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execSync } from "node:child_process";

// Assemble the bundle and pack it. There is exactly one artifact:
//
//   release/dsh-acp-broker.tgz
//
// The build fills a private staging directory, runs `npm pack` in it, checks
// what the tarball actually contains, then removes the staging directory —
// success or failure. Nothing outside the .tgz is written.
//
// Runtime data (tasks, logs, broker.config.json) lives in the platform's user
// data directory (lib/data-dir.mjs), so nothing in the package belongs to the
// user and a rebuild needs no clearing or merging: a rebuild is just another
// pack, overwriting the tarball of the same version.
//
// The artifact is relocatable: index.js locates its own directory at runtime and
// cordis.patch.yml is a fixed file copied from the repo root. Nothing written
// here may contain an absolute path.

const ROOT = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const NAME = pkg.name;
const VERSION = pkg.version;

const OUT = path.join(ROOT, "release");
// The artifact name carries no version, so the install command and any script
// around it stay the same across releases. npm still packs under name-version,
// hence PACKED: the build renames that to TGZ. The version keeps travelling
// inside package.json, which is what the plugin reports at runtime.
const PACKED = `${NAME}-${VERSION}.tgz`;
const TGZ = `${NAME}.tgz`;

// The pre-tgz build wrote a fixed directory here, and a profile may still be
// linked to it (junction). This script never deletes or modifies it: removing
// it would break the plugin that is currently in use. It only mentions it.
const LEGACY_DIR = path.join(OUT, NAME);

// Entries the bundle cannot work without. Kept here as well as in the repo's
// `files` so neither list can drift away from the other unnoticed.
const REQUIRED = ["index.js", "cordis.patch.yml"];

// Build inputs and local scratch space: never copied, whatever `files` says.
const FORBIDDEN = new Set(["state", "broker.config.json", "release", "dev", "docs"]);

const BUNDLE_TITLE = "dsh-acp-broker";
const BUNDLE_DESCRIPTION =
  "把任务委派给本机 Agent CLI 执行，broker 负责 ACP 连接、任务队列与状态，调用方的上下文窗口不参与执行过程。";

const toPosix = (p) => p.split(path.sep).join("/");
const rel = (p) => toPosix(path.relative(ROOT, p));

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

// Files under a directory, relative to it, posix-style.
function walk(dir, base = "") {
  const out = [];
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = base ? `${base}/${item.name}` : item.name;
    if (item.isDirectory()) out.push(...walk(path.join(dir, item.name), name));
    else out.push(name);
  }
  return out;
}

function copy(entry, target) {
  const src = path.join(ROOT, entry);
  if (!fs.existsSync(src)) throw new Error(`package.json 的 files 里列了不存在的文件：${entry}`);
  if (fs.statSync(src).isDirectory()) {
    fs.cpSync(src, target, { recursive: true });
    return walk(src).map((name) => `${entry}/${name}`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(src, target);
  return [entry];
}

const entries = [...new Set([...pkg.files, "README.md", ...REQUIRED])].filter((entry) => {
  const top = toPosix(entry).split("/")[0];
  if (FORBIDDEN.has(top)) {
    console.warn(`跳过 ${entry}：不在发布范围内`);
    return false;
  }
  return true;
});

function build(stage) {
  const shipped = [];
  for (const entry of entries) shipped.push(...copy(entry, path.join(stage, entry)));

  const example = "broker.config.example.json";
  if (fs.existsSync(path.join(ROOT, example)) && !shipped.includes(example)) {
    fs.copyFileSync(path.join(ROOT, example), path.join(stage, example));
    shipped.push(example);
  }

  // The artifact's own manifest. `files` is what `npm pack` uses, so it has to
  // match the staged directory exactly.
  const files = [...new Set([...shipped, "package.json", "build-info.json"])].sort();
  const manifest = {
    name: NAME,
    version: VERSION,
    description: pkg.description,
    type: "module",
    main: "index.js",
    // The Host reads a bundle's icon from the manifest's own `icon` field, so the
    // generated manifest must carry it; the target is a relative path inside the package.
    icon: pkg.icon,
    license: pkg.license,
    engines: pkg.engines,
    os: pkg.os,
    keywords: pkg.keywords,
    meta: { title: BUNDLE_TITLE, description: BUNDLE_DESCRIPTION },
    // `exports` and `dsh.client` are what make the browser half loadable: the
    // Web plugin table resolves the package's "./client" export, and the shell
    // reads dsh.client to know there is one. Rebuilding the manifest without
    // them produces an artifact that installs fine and shows no settings page.
    exports: pkg.exports,
    dsh: { ...pkg.dsh, bundle: { patch: "./cordis.patch.yml" } },
    // Dependencies are carried over verbatim when the repo declares any; an
    // empty field is left out so the artifact does not claim one.
    ...(pkg.dependencies ? { dependencies: pkg.dependencies } : {}),
    files,
  };
  fs.writeFileSync(path.join(stage, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  // Hashes cover the payload only. build-info.json is the record itself, so it
  // cannot hash itself.
  const buildInfo = {
    name: NAME,
    version: VERSION,
    built_at: new Date().toISOString(),
    node: pkg.engines?.node ?? null,
    os: pkg.os ?? null,
    files: Object.fromEntries(
      files
        .filter((file) => file !== "build-info.json")
        .map((file) => [file, sha256(path.join(stage, file))]),
    ),
  };
  fs.writeFileSync(path.join(stage, "build-info.json"), `${JSON.stringify(buildInfo, null, 2)}\n`, "utf8");

  return { files };
}

// Count the files inside a .tgz without shelling out to tar: on Windows the tar
// on PATH may be GNU tar, which reads a drive letter in the path as a remote
// host name. A gzipped tar is a flat sequence of 512-byte headers, so a short
// walk is both portable and dependency-free.
function tarballFiles(file) {
  const buf = zlib.gunzipSync(fs.readFileSync(file));
  const names = [];
  const text = (header, from, to) => header.subarray(from, to).toString("utf8").replace(/\0.*$/s, "");
  for (let off = 0; off + 512 <= buf.length; ) {
    const header = buf.subarray(off, off + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = parseInt(header.subarray(124, 136).toString("ascii").replace(/\0.*$/s, "").trim(), 8) || 0;
    const type = String.fromCharCode(header[156] || 48);
    if (type === "0" || type === "\0" || type === "7") {
      const prefix = text(header, 345, 500);
      const name = text(header, 0, 100);
      names.push(prefix ? `${prefix}/${name}` : name);
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

// The tarball is the artifact, so its contents are checked against the staged
// file list: every entry under package/, no duplicates, nothing missing, nothing
// extra.
function verify(file, files) {
  const names = tarballFiles(file);
  const outside = names.filter((name) => !name.startsWith("package/"));
  if (outside.length > 0) throw new Error(`tgz 里有不在 package/ 下的条目：${outside.join(", ")}`);

  const expected = new Set(files);
  const actual = new Set(names.map((name) => name.slice("package/".length)));
  const missing = [...expected].filter((name) => !actual.has(name));
  const extra = [...actual].filter((name) => !expected.has(name));
  if (missing.length > 0 || extra.length > 0 || names.length !== expected.size) {
    const detail = [
      missing.length > 0 ? `缺少 ${missing.join(", ")}` : "",
      extra.length > 0 ? `多出 ${extra.join(", ")}` : "",
      names.length !== expected.size ? `条目数 ${names.length} != ${expected.size}` : "",
    ]
      .filter(Boolean)
      .join("；");
    throw new Error(`tgz 条目与预期不符：${detail}`);
  }
  return names.length;
}

function pack(stage, files) {
  // `npm` is a .cmd shim on Windows, which execFileSync cannot launch directly;
  // going through the shell is the only portable way to reach it.
  execSync("npm pack --silent", { cwd: stage, stdio: ["ignore", "ignore", "inherit"] });

  // npm always names the tarball after name and version, and has no option to
  // choose it, so the publish name is a rename. The staging tarball is the source.
  const target = path.join(OUT, TGZ);
  fs.rmSync(target, { force: true });
  fs.renameSync(path.join(stage, PACKED), target);

  const count = verify(target, files);
  return { file: target, bytes: fs.statSync(target).size, count, digest: sha256(target) };
}

let stage = null;
let packed = null;
let failure = null;

try {
  fs.mkdirSync(OUT, { recursive: true });
  stage = fs.mkdtempSync(path.join(OUT, ".stage-"));
  const built = build(stage);
  packed = pack(stage, built.files);
} catch (err) {
  failure = err;
} finally {
  if (stage) {
    try {
      fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (err) {
      console.warn(`暂存目录未能删除：${rel(stage)}（${err.message}）`);
    }
  }
}

if (failure) {
  console.error(`构建失败：${failure.message}`);
  process.exit(1);
}

const tgzRel = rel(packed.file);
console.log(`构建完成：${tgzRel}`);
console.log(`  条目   : ${packed.count} 个`);
console.log(`  体积   : ${(packed.bytes / 1024).toFixed(1)} KB`);
console.log(`  sha256 : ${packed.digest}`);
console.log(`  安装   : dsh plugin --profile <name> add ./${tgzRel}`);
if (fs.existsSync(LEGACY_DIR)) {
  console.log(`  提示   : 旧的目录产物 ${rel(LEGACY_DIR)}/ 仍在，切换到 tgz 安装后可手动删除`);
}
