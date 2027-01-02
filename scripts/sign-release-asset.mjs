#!/usr/bin/env node
// Zero-dependency Ed25519 release asset metadata signer/verifier.
// Canonical message (UTF-8, exactly 6 LF-separated lines):
//   hearthlens-update-v1
//   {tag}
//   {platform}
//   {filename}
//   {size}
//   {sha256}

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
} from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASE_PUBLIC_KEY_BASE64 = "fI4B6kRNR5hccmsmRnat9ruaN9XKa93MmEh907E0+Qk=";
export const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
export const RELEASE_PLATFORMS = ["windows-x86_64", "macos-universal"];

const TAG_PATTERN = /^v\d+\.\d+\.\d+$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export function assertValidTag(tag) {
  if (typeof tag !== "string" || !TAG_PATTERN.test(tag)) {
    throw new Error("无效的版本标签（应为 vX.Y.Z）");
  }
}

export function assertValidPlatform(platform) {
  if (!RELEASE_PLATFORMS.includes(platform)) {
    throw new Error(`不支持的平台标识: ${platform}`);
  }
}

export function buildCanonicalMessage({ tag, platform, filename, size, sha256 }) {
  assertValidTag(tag);
  assertValidPlatform(platform);
  if (typeof filename !== "string" || !filename || filename !== basename(filename)) {
    throw new Error("无效的文件名");
  }
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error("无效的文件大小");
  }
  if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) {
    throw new Error("无效的 SHA-256");
  }
  return [
    "hearthlens-update-v1",
    tag,
    platform,
    filename,
    String(size),
    sha256,
  ].join("\n");
}

export function computeFileDigest(filePath) {
  const data = readFileSync(filePath);
  return {
    size: data.length,
    sha256: createHash("sha256").update(data).digest("hex"),
  };
}

export function decodePrivateKey(privateKeyBase64) {
  const raw = Buffer.from(String(privateKeyBase64 ?? "").trim(), "base64");
  if (!raw || raw.length === 0) {
    throw new Error("缺少签名私钥（HEARTHLENS_SIGNING_PRIVATE_KEY）");
  }
  try {
    return createPrivateKey({ key: raw, format: "der", type: "pkcs8" });
  } catch {
    throw new Error("签名私钥无效");
  }
}

export function decodePublicKey(publicKeyBase64 = RELEASE_PUBLIC_KEY_BASE64) {
  const raw = Buffer.from(String(publicKeyBase64 ?? "").trim(), "base64");
  if (raw.length !== 32) {
    throw new Error("Ed25519 公钥必须为 32 字节原始公钥");
  }
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

export function verifySignature({
  tag,
  platform,
  filename,
  size,
  sha256,
  signature,
  pubkeyBase64 = RELEASE_PUBLIC_KEY_BASE64,
}) {
  try {
    const message = buildCanonicalMessage({ tag, platform, filename, size, sha256 });
    if (typeof signature !== "string") return false;
    const sig = Buffer.from(signature, "base64");
    if (sig.length !== 64) return false;
    return verify(null, Buffer.from(message, "utf8"), decodePublicKey(pubkeyBase64), sig);
  } catch {
    return false;
  }
}

export function signFileMetadata({ filePath, tag, platform, privateKeyBase64 }) {
  const filename = basename(filePath);
  const { size, sha256 } = computeFileDigest(filePath);
  const message = buildCanonicalMessage({ tag, platform, filename, size, sha256 });
  const key = decodePrivateKey(privateKeyBase64);
  const signature = sign(null, Buffer.from(message, "utf8"), key).toString("base64");
  return {
    schemaVersion: 1,
    tag,
    platform,
    filename,
    size,
    sha256,
    signature,
  };
}

export function verifyFileMetadata({ metadata, filePath, pubkeyBase64 }) {
  if (!metadata || typeof metadata !== "object") return false;
  if (metadata.schemaVersion !== 1) return false;
  if (filePath && metadata.filename !== basename(filePath)) return false;
  if (typeof metadata.size !== "number" || !Number.isInteger(metadata.size) || metadata.size < 0) {
    return false;
  }
  const digest = computeFileDigest(filePath);
  if (digest.size !== metadata.size || digest.sha256 !== metadata.sha256) return false;
  return verifySignature({ ...metadata, pubkeyBase64 });
}

function parseCliArgs(argv) {
  const parsed = { verify: false, values: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--verify") {
      parsed.verify = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`参数 ${arg} 缺少值`);
      }
      parsed.values[key] = value;
      i += 1;
      continue;
    }
    throw new Error(`未知参数: ${arg}`);
  }
  return parsed;
}

export function runCli(argv) {
  const { verify: verifyMode, values } = parseCliArgs(argv);
  if (verifyMode) {
    const sigPath = values.sig;
    const filePath = values.file;
    if (!sigPath || !filePath) {
      throw new Error("用法: --verify --sig <path.sig.json> --file <path> [--pubkey <base64>]");
    }
    const metadata = JSON.parse(readFileSync(sigPath, "utf8"));
    const ok = verifyFileMetadata({
      metadata,
      filePath,
      pubkeyBase64: values.pubkey || RELEASE_PUBLIC_KEY_BASE64,
    });
    if (!ok) {
      throw new Error("签名校验失败");
    }
    return metadata;
  }

  const filePath = values.file;
  const tag = values.tag;
  const platform = values.platform;
  const outPath = values.out;
  if (!filePath || !tag || !platform || !outPath) {
    throw new Error(
      "用法: --file <path> --tag <vX.Y.Z> --platform <windows-x86_64|macos-universal> --out <path.sig.json>"
    );
  }
  const privateKey = process.env.HEARTHLENS_SIGNING_PRIVATE_KEY;
  if (!privateKey || !privateKey.trim()) {
    throw new Error("缺少签名私钥（HEARTHLENS_SIGNING_PRIVATE_KEY）");
  }
  const metadata = signFileMetadata({
    filePath,
    tag,
    platform,
    privateKeyBase64: privateKey,
  });
  writeFileSync(outPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  return metadata;
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : "签名脚本执行失败");
    process.exit(1);
  }
}
