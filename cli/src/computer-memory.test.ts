import assert from "node:assert/strict";
import test from "node:test";

import { gitCredentialResponse, memoryCredentialHelper } from "./computer-memory.js";

const credential = {
  remoteUrl: "https://acme.code.storage/memory-org_1.git",
  username: "t",
  password: "jwt",
  expiresAt: "2026-12-16T02:00:00.000Z",
};

test("the credential helper answers a get for the memory remote", () => {
  assert.equal(
    gitCredentialResponse("get", "protocol=https\nhost=acme.code.storage\npath=memory-org_1.git\n", credential),
    "username=t\npassword=jwt\n",
  );
});

test("the credential helper answers nothing for another host, so git moves on", () => {
  assert.equal(gitCredentialResponse("get", "protocol=https\nhost=github.com\n", credential), "");
});

test("the credential helper answers nothing for store and erase", () => {
  assert.equal(gitCredentialResponse("store", "protocol=https\nhost=acme.code.storage\n", credential), "");
});

test("the clone's helper pins the gateway, quoted for the shell", () => {
  assert.equal(
    memoryCredentialHelper("https://api.example.com/x'y"),
    "!opencomputer --api-url 'https://api.example.com/x'\\''y' computer memory git-credential",
  );
});
