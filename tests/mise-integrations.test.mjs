import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtureProjectId = "12345678-1234-4234-8234-123456789abc";

function run(script, env) {
  return spawnSync("bash", [script], { cwd: root, encoding: "utf8", env });
}

function privateTempDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "video-studio-mise-test-"));
}

test("Infisical tasks use the caller's current profile and explicit overrides", () => {
  const directory = privateTempDirectory();
  try {
    const bin = path.join(directory, "bin");
    fs.mkdirSync(bin);
    const infisical = path.join(bin, "infisical");
    fs.writeFileSync(
      infisical,
      `#!/bin/sh\nprintf '%s\\n' 'Project: ${fixtureProjectId}' 'Environment: staging' 'Secret path: /video-studio/'\n`,
      { mode: 0o700 },
    );
    const command = [
      `source '${path.join(root, "mise/scripts/infisical-profile-context.sh")}'`,
      "infisical_load_profile_context",
      "printf '%s\\n%s\\n%s\\n' \"$INFISICAL_PROJECT_ID\" \"$INFISICAL_ENVIRONMENT\" \"$INFISICAL_SECRET_PATH\"",
    ].join("; ");
    const baseEnv = {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    };
    const profile = spawnSync("bash", ["-c", command], {
      cwd: root,
      encoding: "utf8",
      env: baseEnv,
    });
    assert.equal(profile.status, 0, profile.stderr);
    assert.equal(profile.stdout, `${fixtureProjectId}\nstaging\n/video-studio\n`);

    const override = spawnSync("bash", ["-c", command], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...baseEnv,
        INFISICAL_PROJECT_ID: "abcdefab-cdef-4abc-8def-abcdefabcdef",
        INFISICAL_ENVIRONMENT: "production",
        INFISICAL_SECRET_PATH: "/custom/path/",
      },
    });
    assert.equal(override.status, 0, override.stderr);
    assert.equal(
      override.stdout,
      "abcdefab-cdef-4abc-8def-abcdefabcdef\nproduction\n/custom/path\n",
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Infisical secret helper passes the caller's key only through the child environment", () => {
  const directory = privateTempDirectory();
  try {
    const bin = path.join(directory, "bin");
    fs.mkdirSync(bin);
    const infisical = path.join(bin, "infisical");
    fs.writeFileSync(
      infisical,
      `#!/usr/bin/env bash\nif [[ "$1" == --silent ]]; then printf '%s\\n' 'Project: ${fixtureProjectId}' 'Environment: staging' 'Secret path: /video-studio'; elif [[ "$1" == secrets-manager ]]; then printf '%s\\n' '[{"secretKey":"ELEVENLABS_API_KEY","secretValue":"fixture-api-key"}]'; else exit 2; fi\n`,
      { mode: 0o700 },
    );
    const child = path.join(bin, "capture-key");
    const capturedKey = path.join(directory, "captured-key");
    fs.writeFileSync(child, `#!/bin/sh\nprintf '%s' "$ELEVENLABS_API_KEY" > "$CAPTURED_KEY_FILE"\n`, {
      mode: 0o700,
    });

    const result = spawnSync(
      "bash",
      [path.join(root, "mise/scripts/elevenlabs-infisical-run.sh"), child],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          CAPTURED_KEY_FILE: capturedKey,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(fs.readFileSync(capturedKey, "utf8"), "fixture-api-key");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("ElevenLabs conversion accepts a caller voice ID and writes to user data", () => {
  const directory = privateTempDirectory();
  try {
    const bin = path.join(directory, "bin");
    fs.mkdirSync(bin);
    const argsFile = path.join(directory, "args.txt");
    const pnpm = path.join(bin, "pnpm");
    fs.writeFileSync(
      pnpm,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "$FAKE_PNPM_ARGS_FILE"\nwhile (($#)); do if [[ "$1" == --output ]]; then mkdir -p "$(dirname "$2")"; printf fixture > "$2"; exit 0; fi; shift; done\nexit 3\n`,
      { mode: 0o700 },
    );

    const dataRoot = path.join(fs.realpathSync(directory), "private-data");
    const result = run("mise/tasks/elevenlabs.sh", {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      VIDEO_STUDIO_TEST_ROOT: dataRoot,
      FAKE_PNPM_ARGS_FILE: argsFile,
      usage_subcommand: "convert-test",
      usage_voice: "callerVoice123",
    });

    assert.equal(result.status, 0, result.stderr);
    const args = fs.readFileSync(argsFile, "utf8");
    assert.match(args, /--voice-id\ncallerVoice123\n/);
    const audioDirectory = path.join(dataRoot, "assets", "audio");
    const audioFiles = fs.readdirSync(audioDirectory);
    assert.equal(audioFiles.length, 1);
    assert.match(audioFiles[0], /^elevenlabs-test-[0-9a-f-]+\.mp3$/);
    const audio = path.join(audioDirectory, audioFiles[0]);
    assert.equal(fs.readFileSync(audio, "utf8"), "fixture");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(dataRoot).mode & 0o077, 0);
      assert.equal(fs.statSync(audio).mode & 0o077, 0);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("ElevenLabs conversion refuses to invent a voice ID in non-interactive use", () => {
  const directory = privateTempDirectory();
  try {
    const bin = path.join(directory, "bin");
    fs.mkdirSync(bin);
    const callMarker = path.join(directory, "pnpm-called");
    const pnpm = path.join(bin, "pnpm");
    fs.writeFileSync(pnpm, `#!/bin/sh\ntouch "$FAKE_PNPM_CALLED"\n`, { mode: 0o700 });

    const result = run("mise/tasks/elevenlabs.sh", {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      VIDEO_STUDIO_TEST_ROOT: path.join(fs.realpathSync(directory), "private-data"),
      FAKE_PNPM_CALLED: callMarker,
      usage_subcommand: "convert-test",
      ELEVENLABS_VOICE_ID: "",
      usage_voice: "",
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /voice ID/);
    assert.equal(fs.existsSync(callMarker), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
