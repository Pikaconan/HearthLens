import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ED25519_SPKI_PREFIX,
  RELEASE_PUBLIC_KEY_BASE64,
  buildCanonicalMessage,
  verifyFileMetadata,
  verifySignature,
} from "../scripts/sign-release-asset.mjs";

function makeKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privateDer = privateKey.export({ format: "der", type: "pkcs8" });
  const publicDer = publicKey.export({ format: "der", type: "spki" });
  assert.deepEqual(publicDer.subarray(0, ED25519_SPKI_PREFIX.length), ED25519_SPKI_PREFIX);
  return {
    privateBase64: privateDer.toString("base64"),
    publicBase64: publicDer.subarray(publicDer.length - 32).toString("base64"),
  };
}

function makeTempFile(contents) {
  const dir = mkdtempSync(join(tmpdir(), "hearthlens-sign-test-"));
  const file = join(dir, "HearthLens-v0.9.2.exe");
  writeFileSync(file, contents);
  return { dir, file };
}

test("canonical signing message is exactly six LF lines", () => {
  const sha = "a".repeat(64);
  const msg = buildCanonicalMessage({
    tag: "v0.9.2",
    platform: "windows-x86_64",
    filename: "HearthLens-v0.9.2.exe",
    size: 24899584,
    sha256: sha,
  });
  assert.equal(
    msg,
    `hearthlens-update-v1\nv0.9.2\nwindows-x86_64\nHearthLens-v0.9.2.exe\n24899584\n${sha}`
  );
  assert.equal(msg.split("\n").length, 6);
  assert.equal(msg.endsWith("\n"), false);
});

test("formal public key is a valid 32-byte raw key and matches Rust constant", () => {
  const raw = Buffer.from(RELEASE_PUBLIC_KEY_BASE64, "base64");
  assert.equal(raw.length, 32);
  const rust = readFileSync("src-tauri/src/updater.rs", "utf8");
  assert.match(
    rust,
    new RegExp(`UPDATE_PUBLIC_KEY_B64: &str = "${RELEASE_PUBLIC_KEY_BASE64.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`)
  );
});

test("Ed25519 sign/verify accepts authentic metadata and rejects tampering", () => {
  const keys = makeKeyPair();
  const { dir, file } = makeTempFile("HearthLens binary payload v0.9.2");
  try {
    const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
    const base = {
      tag: "v0.9.2",
      platform: "windows-x86_64",
      filename: "HearthLens-v0.9.2.exe",
      size: 33,
      sha256: sha,
    };
    const message = buildCanonicalMessage(base);
    const signature = sign(
      null,
      Buffer.from(message, "utf8"),
      privateKeyFromPkcs8(keys.privateBase64)
    ).toString("base64");
    assert.equal(
      verifySignature({ ...base, signature, pubkeyBase64: keys.publicBase64 }),
      true
    );
    assert.equal(
      verifySignature({
        ...base,
        size: base.size + 1,
        signature,
        pubkeyBase64: keys.publicBase64,
      }),
      false
    );
    for (const tampered of [
      { ...base, tag: "v0.9.1", signature },
      { ...base, platform: "macos-universal", signature },
      { ...base, filename: "HearthLens.exe", signature },
      { ...base, sha256: "b".repeat(64), signature },
      { ...base, signature: Buffer.from("x".repeat(64)).toString("base64") },
    ]) {
      assert.equal(
        verifySignature({ ...tampered, pubkeyBase64: keys.publicBase64 }),
        false
      );
    }
    // Formal embedded key must not accept a signature from an ephemeral key.
    assert.equal(verifySignature({ ...base, signature }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function privateKeyFromPkcs8(base64) {
  return createPrivateKey({
    key: Buffer.from(base64, "base64"),
    format: "der",
    type: "pkcs8",
  });
}

test("CLI sign and verify work end to end and reject missing/invalid private key", () => {
  const keys = makeKeyPair();
  const { dir, file } = makeTempFile("HearthLens CLI artifact bytes");
  const sigPath = join(dir, "asset.sig.json");
  try {
    const env = {
      ...process.env,
      HEARTHLENS_SIGNING_PRIVATE_KEY: keys.privateBase64,
    };
    execFileSync(
      process.execPath,
      [
        "scripts/sign-release-asset.mjs",
        "--file",
        file,
        "--tag",
        "v0.9.2",
        "--platform",
        "windows-x86_64",
        "--out",
        sigPath,
      ],
      { env, stdio: "pipe" }
    );
    const metadata = JSON.parse(readFileSync(sigPath, "utf8"));
    assert.equal(metadata.schemaVersion, 1);
    assert.equal(metadata.tag, "v0.9.2");
    assert.equal(metadata.platform, "windows-x86_64");
    assert.equal(metadata.filename, "HearthLens-v0.9.2.exe");
    assert.equal(metadata.size, Buffer.byteLength("HearthLens CLI artifact bytes"));
    assert.equal(verifyFileMetadata({ metadata, filePath: file, pubkeyBase64: keys.publicBase64 }), true);

    execFileSync(
      process.execPath,
      [
        "scripts/sign-release-asset.mjs",
        "--verify",
        "--sig",
        sigPath,
        "--file",
        file,
        "--pubkey",
        keys.publicBase64,
      ],
      { env, stdio: "pipe" }
    );

    // Tampered file fails verification CLI with non-zero exit.
    writeFileSync(file, "tampered payload");
    const badVerify = spawnSync(
      process.execPath,
      [
        "scripts/sign-release-asset.mjs",
        "--verify",
        "--sig",
        sigPath,
        "--file",
        file,
        "--pubkey",
        keys.publicBase64,
      ],
      { env, encoding: "utf8" }
    );
    assert.notEqual(badVerify.status, 0);

    // Missing private key exits non-zero and never prints a key value.
    const missing = spawnSync(
      process.execPath,
      [
        "scripts/sign-release-asset.mjs",
        "--file",
        file,
        "--tag",
        "v0.9.2",
        "--platform",
        "windows-x86_64",
        "--out",
        sigPath,
      ],
      { env: { ...process.env, HEARTHLENS_SIGNING_PRIVATE_KEY: "" }, encoding: "utf8" }
    );
    assert.notEqual(missing.status, 0);
    assert.ok(!missing.stderr.includes(keys.privateBase64));

    // Invalid private key exits non-zero.
    const invalid = spawnSync(
      process.execPath,
      [
        "scripts/sign-release-asset.mjs",
        "--file",
        file,
        "--tag",
        "v0.9.2",
        "--platform",
        "windows-x86_64",
        "--out",
        sigPath,
      ],
      { env: { ...process.env, HEARTHLENS_SIGNING_PRIVATE_KEY: "not-a-valid-key" }, encoding: "utf8" }
    );
    assert.notEqual(invalid.status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
