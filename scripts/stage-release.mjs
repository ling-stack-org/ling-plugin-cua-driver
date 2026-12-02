import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { cuaDriverArtifactPlatformForRuntime } from "./cua-driver-artifact-layout.mjs";
import { CUA_DRIVER_PACKAGE_REVISION, preSignProviderFiles } from "./cua-driver-package-staging-contract.mjs";
import { listTreeInventory, readBoundedFileSnapshot } from "./cua-driver-package-staging-files.mjs";
import { assertExactDirectoryInventory, assertExactFileInventory } from "./cua-driver-package-staging-validation.mjs";
import {
  inspectCatalogSourceProviderSeal,
  inspectSignedProviderSeal,
  releaseProviderLayout,
  verifyReleaseAuthenticode,
} from "./cua-driver-release-seal.mjs";
import { verifyWindowsReleaseCatalog } from "./verify-windows-release-catalog.mjs";

const repo = resolve(import.meta.dirname, "..");
const { platform, arch } = process;
const args = process.argv.slice(2);
const catalogSource = args[0] === "--catalog-source";
if (catalogSource) args.shift();
const [providerArgument, outputArgument, minLingVersion] = args;
if (!providerArgument || !outputArgument || !minLingVersion || args.length !== 3) {
  throw new Error(catalogSource
    ? "Use package:catalog <pre-sign-provider-revision-directory> <output-directory> <minimum-Ling-version>."
    : "Use package:release <signed-provider-revision-directory> <output-directory> <minimum-Ling-version>.");
}
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(minLingVersion)) {
  throw new Error("Minimum Ling version must be a version number.");
}
const layout = releaseProviderLayout();
const git = (args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
if (git(["status", "--porcelain", "--untracked-files=no"])) throw new Error("Release source must be clean.");
const sourceSha = git(["rev-parse", "HEAD"]);
const generatedAt = new Date(git(["show", "-s", "--format=%cI", sourceSha])).toISOString();
const { version } = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new Error("A stable plugin version is required.");
const runtime = await realpath(resolve(providerArgument));
const packagePlatform = cuaDriverArtifactPlatformForRuntime(platform);
const windowsCatalogPath = "win32-x64/provider-integrity.cat";
const files = preSignProviderFiles(packagePlatform);
if (catalogSource) {
  const inventory = await listTreeInventory(runtime);
  assertExactFileInventory(inventory.files, files, runtime);
  assertExactDirectoryInventory(inventory.directories, packagePlatform, runtime);
} else {
  files.push(layout.providerSealRelativePath);
  if (platform === "win32") files.push(windowsCatalogPath);
}
const stage = await mkdtemp(join(tmpdir(), "ling-cua-driver-release-"));
try {
  const destination = join(stage, "runtime", "providers", "cua-driver", CUA_DRIVER_PACKAGE_REVISION);
  for (const file of [".ling-plugin/plugin.json", "mcp-server.json"]) {
    const path = join(stage, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, await readFile(join(repo, file)), { flag: "wx" });
  }
  for (const file of files) {
    const source = join(runtime, file);
    if (await realpath(source) !== source || !(await lstat(source)).isFile()) {
      throw new Error(`Invalid provider member ${file}.`);
    }
    const snapshot = await readBoundedFileSnapshot(source, 128 * 1024 * 1024, "release_member");
    const path = join(destination, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, snapshot.bytes, { flag: "wx", mode: snapshot.mode & 0o777 });
  }
  const executable = join(destination, layout.packagedExecutableRelativePath);
  const sealPath = join(destination, layout.providerSealRelativePath);
  if (catalogSource) {
    const seal = await inspectCatalogSourceProviderSeal(destination);
    await writeFile(sealPath, JSON.stringify(seal, null, 2) + "\n", { flag: "wx" });
  } else {
    const seal = JSON.parse(await readFile(sealPath, "utf8"));
    const observedSeal = await inspectSignedProviderSeal(destination);
    if (!isDeepStrictEqual(seal, observedSeal)) {
      throw new Error("The provider seal differs from the staged executable and promoted lock.");
    }
  }
  if (!catalogSource && platform === "win32") {
    const catalog = join(destination, windowsCatalogPath);
    verifyReleaseAuthenticode(catalog, process.env.LING_CUA_CATALOG_SIGNER_SHA256);
    execFileSync("signtool.exe", ["verify", "/pa", "/c", catalog, executable], { stdio: "inherit", timeout: 30_000 });
    verifyWindowsReleaseCatalog(catalog, dirname(executable));
  }
  execFileSync(process.execPath, [
    join(repo, "scripts", "package-plugin.mjs"), "--root", stage, "--output", resolve(outputArgument),
    "--version", version, "--platform", platform, "--arch", arch, "--channel", "stable",
    "--repository", "ling-stack-org/ling-plugin-cua-driver", "--releaseTag", `v${version}`,
    "--sourceSha", sourceSha, "--generatedAt", generatedAt, "--minLingVersion", minLingVersion,
  ], { stdio: "inherit" });
} finally {
  await rm(stage, { recursive: true, force: true });
}
