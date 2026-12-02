import { execFileSync, spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { cuaDriverArtifactLayoutFor, cuaDriverArtifactPlatformForRuntime } from "./cua-driver-artifact-layout.mjs";
import { inspectArm64MachO, inspectWindowsPe } from "./cua-driver-binary-identity.mjs";
import { CUA_DRIVER_COMMITTED_LOCK_SHA256 } from "./cua-driver-package-staging-contract.mjs";
import { assertSafeTree, readBoundedFileSnapshot, readBoundedJsonSnapshot } from "./cua-driver-package-staging-files.mjs";
import { validateCuaDriverProviderLockContract } from "./cua-driver-provider-lock-contract.mjs";
import { canonicalJson, sha256Bytes, sha256File } from "./cua-driver-signing/signing-contract.mjs";
import { assertPreSignDigest, validateProviderIdentity } from "./cua-driver-package-staging-validation.mjs";

const DARWIN_PROVIDER_IDENTIFIER = "com.lingstack.desktop.cua-driver";
const DARWIN_PRE_SIGN_IDENTIFIER = "ling-cua-driver-presign";
const COMMAND_OPTIONS = { encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024 };

export function releaseProviderLayout() {
  if (!["darwin/arm64", "win32/x64"].includes(`${process.platform}/${process.arch}`)) {
    throw new Error("Run on the native release target (macOS arm64 or Windows x64).");
  }
  return cuaDriverArtifactLayoutFor(cuaDriverArtifactPlatformForRuntime(process.platform));
}

export async function inspectSignedProviderSeal(revisionRoot) {
  const { platform } = process;
  const layout = releaseProviderLayout();
  const { executable, binary, distribution, lockSha256, platformLock } =
    await readReleaseInputs(revisionRoot, platform, layout);
  const identity = platform === "darwin"
    ? verifyDarwinProvider(executable, binary, platformLock)
    : verifyWindowsProvider(executable, binary, platformLock);
  await assertUnchangedBinary(executable, binary.sha256);
  return createSignedProviderSeal({ platform, distribution, lockSha256, providerSha256: binary.sha256, identity });
}

export async function inspectCatalogSourceProviderSeal(revisionRoot) {
  const { platform } = process;
  const layout = releaseProviderLayout();
  const { executable, binary, distribution, lockSha256, platformLock } =
    await readReleaseInputs(revisionRoot, platform, layout);
  const packagePlatform = cuaDriverArtifactPlatformForRuntime(platform);
  assertPreSignDigest(platformLock, packagePlatform, binary.sha256, executable);
  validateProviderIdentity({
    platform: packagePlatform, platformLock, providerBytes: binary.bytes, providerPath: executable,
  });
  const identity = platform === "darwin"
    ? inspectDarwinCatalogSourceIdentity(executable, binary)
    : inspectWindowsCatalogSourceIdentity(executable);
  await assertUnchangedBinary(executable, binary.sha256);
  return createCatalogSourceProviderSeal({
    platform, distribution, lockSha256, providerSha256: binary.sha256, identity,
  });
}

async function readReleaseInputs(revisionRoot, platform, layout) {
  await assertSafeTree(revisionRoot, revisionRoot);
  const executable = join(revisionRoot, layout.packagedExecutableRelativePath);
  const [lock, binary, licenseSha256] = await Promise.all([
    readBoundedJsonSnapshot(join(revisionRoot, "provider-lock.json"), 256 * 1024, "provider_lock"),
    readBoundedFileSnapshot(executable, 128 * 1024 * 1024, "provider_binary"),
    sha256File(join(revisionRoot, "LICENSE.md")),
  ]);
  if (lock.sha256 !== CUA_DRIVER_COMMITTED_LOCK_SHA256) {
    throw new Error("Provider lock must match the promoted repository lock.");
  }
  const distribution = validateCuaDriverProviderLockContract(lock.value, {
    platform, architecture: layout.architecture, requireReleaseEvidence: true,
  });
  if (licenseSha256 !== distribution.upstream.licenseSha256) {
    throw new Error("Provider license does not match the promoted lock.");
  }
  const platformLock = platform === "darwin" ? distribution.platforms.darwin : distribution.platforms.win32X64;
  return { executable, binary, distribution, lockSha256: lock.sha256, platformLock };
}

async function assertUnchangedBinary(executable, sha256) {
  if (await sha256File(executable) !== sha256) {
    throw new Error("Provider executable changed during signature verification.");
  }
}

function providerSealIdentity(platform, distribution, lockSha256, platformLock) {
  return {
    platform,
    componentId: platformLock.componentId,
    lockSha256,
    distributionRevision: distribution.distributionRevision,
    providerVersion: distribution.upstream.version,
    serverInitializeProtocolVersion: platformLock.compatibility.serverInitializeProtocolVersion,
    healthSchemaVersion: platformLock.compatibility.healthSchemaVersion,
    toolsListCanonicalSha256: platformLock.compatibility.toolsListSha256,
    stateSchemaVersion: platformLock.runtime.stateSchemaVersion,
  };
}

export function createSignedProviderSeal({ platform, distribution, lockSha256, providerSha256, identity }) {
  const platformLock = platform === "darwin" ? distribution.platforms.darwin : distribution.platforms.win32X64;
  const common = {
    ...providerSealIdentity(platform, distribution, lockSha256, platformLock),
    signingTier: "production_signed",
    distributionChannel: "production",
    productionEligible: true,
  };
  if (platform === "darwin") {
    return {
      schemaVersion: 1,
      ...common,
      executableRelativePath: cuaDriverArtifactLayoutFor("darwin").packagedExecutableName,
      executableSha256: providerSha256,
      architectures: platformLock.binary.architectures,
      cdhashes: { arm64: identity.cdhash },
      codeIdentifier: identity.codeIdentifier,
      teamId: identity.teamId,
      designatedRequirement: identity.designatedRequirement,
      designatedRequirementSha256: sha256Bytes(identity.designatedRequirement),
      hardenedRuntime: true,
      entitlementsCanonicalSha256: platformLock.binary.requiredEntitlementsCanonicalSha256,
    };
  }
  return {
    schemaVersion: 2,
    ...common,
    limitations: platformLock.runtime.limitations,
    main: {
      relativePath: platformLock.binary.mainRelativePath,
      sha256: providerSha256,
      architecture: platformLock.binary.architecture,
      peManifestCanonicalSha256: platformLock.binary.mainManifestCanonicalSha256,
      authenticodeStatus: "Valid",
      signerSubject: identity.signerSubject,
      certificateSha256: identity.certificateSha256,
      timestampPolicy: "rfc3161-required",
      timestampStatus: "Valid",
    },
    integrityCatalogRelativePath: platformLock.binary.integrityCatalogRelativePathBySigningTier.production_signed,
  };
}

function createCatalogSourceProviderSeal({ platform, distribution, lockSha256, providerSha256, identity }) {
  const platformLock = platform === "darwin" ? distribution.platforms.darwin : distribution.platforms.win32X64;
  const common = {
    ...providerSealIdentity(platform, distribution, lockSha256, platformLock),
    signingTier: "unsigned_dev",
    distributionChannel: "development",
    productionEligible: false,
  };
  if (platform === "darwin") {
    return {
      schemaVersion: 1,
      ...common,
      executableRelativePath: cuaDriverArtifactLayoutFor("darwin").packagedExecutableName,
      executableSha256: providerSha256,
      architectures: platformLock.binary.architectures,
      cdhashes: { arm64: identity.cdhash },
      codeIdentifier: identity.codeIdentifier,
      teamId: identity.teamId,
      designatedRequirement: identity.designatedRequirement,
      designatedRequirementSha256: sha256Bytes(identity.designatedRequirement),
      hardenedRuntime: false,
      entitlementsCanonicalSha256: sha256Bytes("{}"),
    };
  }
  return {
    schemaVersion: 2,
    ...common,
    limitations: platformLock.runtime.limitations,
    main: {
      relativePath: platformLock.binary.mainRelativePath,
      sha256: providerSha256,
      architecture: platformLock.binary.architecture,
      peManifestCanonicalSha256: platformLock.binary.mainManifestCanonicalSha256,
      authenticodeStatus: identity.authenticodeStatus,
    },
    integrityCatalogRelativePath: null,
  };
}

function inspectDarwinCatalogSourceIdentity(path, snapshot) {
  if (!(snapshot.mode & 0o100)) throw new Error("The macOS release provider must be executable.");
  codesign(["--verify", "--strict", "--all-architectures", path]);
  const details = codesign(["--display", "--verbose=4", "--arch", "arm64", path]);
  const requirements = codesign(["--display", "--requirements", "-", "--arch", "arm64", path]);
  const entitlements = codesign(["--display", "--entitlements", "-", "--xml", "--arch", "arm64", path]);
  return parseDarwinCatalogSourceIdentity(details, requirements, entitlements);
}

export function parseDarwinCatalogSourceIdentity(details, requirements, entitlements) {
  const codeIdentifier = codesignField(details, "Identifier");
  const teamId = codesignField(details, "TeamIdentifier");
  const cdhash = codesignField(details, "CDHash");
  const designatedRequirement = /^\s*(?:#\s*)?designated\s*=>\s*(.+)$/mu.exec(requirements)?.[1].trim();
  if (codeIdentifier !== DARWIN_PRE_SIGN_IDENTIFIER || teamId !== "not set"
    || codesignField(details, "Signature") !== "adhoc"
    || !/^CodeDirectory .*flags=0x2\(adhoc\)(?:\s|$)/mu.test(details)
    || !/^[a-f0-9]{40}$/u.test(cdhash ?? "") || designatedRequirement !== `cdhash H"${cdhash}"`
    || /<\?xml|<plist|\bbplist/u.test(entitlements)) {
    throw new Error("codesign did not report the locked ad-hoc signature without entitlements.");
  }
  return { codeIdentifier, teamId, cdhash, designatedRequirement };
}

function verifyDarwinProvider(path, snapshot, lock) {
  if (!(snapshot.mode & 0o100)) throw new Error("The macOS release provider must be executable.");
  const executable = inspectArm64MachO(snapshot.bytes);
  if (executable.minimumOSVersion !== lock.binary.minimumMacOS) {
    throw new Error("macOS provider binary does not match the locked deployment target.");
  }
  const team = process.env.LING_CUA_DARWIN_EXPECTED_TEAM_ID;
  if (!/^[A-Z0-9]{10}$/u.test(team ?? "")) throw new Error("A reviewed release Team ID is required.");
  codesign(["--verify", "--strict", "--all-architectures",
    `-R=anchor apple generic and identifier "${DARWIN_PROVIDER_IDENTIFIER}" and certificate leaf[subject.OU] = "${team}" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists`, path]);
  const details = codesign(["--display", "--verbose=4", "--arch", "arm64", path]);
  const requirements = codesign(["--display", "--requirements", "-", "--arch", "arm64", path]);
  const identity = parseDarwinReleaseIdentity(details, requirements, team);
  const entitlements = codesign(["--display", "--entitlements", "-", "--xml", "--arch", "arm64", path]);
  const plist = /<\?xml[\s\S]+<\/plist>/u.exec(entitlements)?.[0];
  if (!plist) throw new Error("codesign did not report the provider entitlements.");
  const asJson = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", "-"], { ...COMMAND_OPTIONS, input: plist });
  const parsed = JSON.parse(asJson);
  if (!isDeepStrictEqual(parsed, lock.binary.requiredEntitlements)
    || sha256Bytes(canonicalJson(parsed)) !== lock.binary.requiredEntitlementsCanonicalSha256) {
    throw new Error("macOS provider entitlements do not match the promoted lock.");
  }
  return identity;
}

export function parseDarwinReleaseIdentity(details, requirements, team) {
  const codeIdentifier = codesignField(details, "Identifier");
  const teamId = codesignField(details, "TeamIdentifier");
  const cdhash = codesignField(details, "CDHash");
  const designatedRequirement = /^\s*designated\s*=>\s*(.+)$/mu.exec(requirements)?.[1].trim();
  if (codeIdentifier !== DARWIN_PROVIDER_IDENTIFIER || teamId !== team || !/^[a-f0-9]{40}$/u.test(cdhash ?? "")
    || !/^CodeDirectory .*flags=.*[,(]runtime[,)]/mu.test(details) || !designatedRequirement) {
    throw new Error("codesign did not report the expected hardened provider identity.");
  }
  return { codeIdentifier, teamId, cdhash, designatedRequirement };
}

function codesignField(details, name) {
  return new RegExp(`^${name}=([^\\r\\n]+)`, "mu").exec(details)?.[1].trim();
}

function codesign(args) {
  const result = spawnSync("/usr/bin/codesign", args, COMMAND_OPTIONS);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`codesign failed: ${result.stderr.trim()}`);
  return `${result.stdout}\n${result.stderr}`;
}

function verifyWindowsProvider(path, snapshot, lock) {
  const executable = inspectWindowsPe(snapshot.bytes);
  if (!executable.embeddedCertificateTablePresent || executable.manifest.uiAccess
    || executable.manifest.sha256 !== lock.binary.mainManifestCanonicalSha256) {
    throw new Error("Windows provider must be signed and match the locked standard PE manifest.");
  }
  return verifyReleaseAuthenticode(path, process.env.LING_CUA_PROVIDER_SIGNER_SHA256);
}

function inspectWindowsCatalogSourceIdentity(path) {
  const status = runWindowsSignatureCheck(path, [
    "$signature = Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $env:LING_CUA_RELEASE_VERIFY_PATH",
    "if ($signature.Status -ne 'NotSigned' -or $signature.SignerCertificate -or $signature.TimeStamperCertificate) { exit 1 }",
    "$signature.Status.ToString()",
  ]).trim();
  if (status !== "NotSigned") throw new Error("Windows catalog source provider must be unsigned.");
  return { authenticodeStatus: status };
}

export function verifyReleaseAuthenticode(path, expectedSha256) {
  if (!/^[a-f0-9]{64}$/u.test(expectedSha256 ?? "")) {
    throw new Error("A reviewed SHA-256 signing certificate fingerprint is required.");
  }
  const result = runWindowsSignatureCheck(path, [
    "$signature = Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $env:LING_CUA_RELEASE_VERIFY_PATH",
    "if ($signature.Status -ne 'Valid' -or !$signature.SignerCertificate -or !$signature.TimeStamperCertificate) { exit 1 }",
    "$digest = [System.Security.Cryptography.SHA256]::Create().ComputeHash($signature.SignerCertificate.RawData)",
    "@{ signerSubject = $signature.SignerCertificate.Subject; certificateSha256 = [BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant() } | Microsoft.PowerShell.Utility\\ConvertTo-Json -Compress",
  ]);
  const identity = JSON.parse(result);
  if (identity.certificateSha256 !== expectedSha256 || typeof identity.signerSubject !== "string"
    || !identity.signerSubject || identity.signerSubject.trim() !== identity.signerSubject) {
    throw new Error("The production signature identity does not match the reviewed certificate.");
  }
  return identity;
}

function runWindowsSignatureCheck(path, commands) {
  const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    ...commands,
  ].join("\n")], { ...COMMAND_OPTIONS, env: { ...process.env, LING_CUA_RELEASE_VERIFY_PATH: path } });
}
