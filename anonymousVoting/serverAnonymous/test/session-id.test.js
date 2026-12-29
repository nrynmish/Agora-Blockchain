const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");
const { afterEach, test } = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");

const root = path.join(__dirname, "..");
const support = (file) => path.join(__dirname, "support", file);

// Socket.IO's own list, so an upgrade that reserves more names fails here
const { RESERVED_EVENTS } = require(
  path.join(path.dirname(require.resolve("socket.io")), "socket.js")
);

let server;
let origin;

async function startServer(...preloads) {
  server = fork("index.js", {
    cwd: root,
    execArgv: ["preload.js", ...preloads].flatMap((f) => ["-r", support(f)]),
    silent: true,
  });
  const [{ port }] = await once(server, "message");
  origin = `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  if (server.exitCode !== null) return;
  server.kill();
  await once(server, "exit");
});

const routes = {
  "get-auth-qr": (query) => fetch(`${origin}/api/get-auth-qr?${query}`),
  "verification-callback": (query) =>
    fetch(`${origin}/api/verification-callback?${query}`, {
      method: "POST",
      body: "valid-token",
    }),
};

async function assertServes(sessionId) {
  await sleep(100); // let a crash, if any, happen
  assert.equal(server.exitCode, null, "verifier process exited");

  const query = `sessionId=${sessionId}`;
  const qr = await routes["get-auth-qr"](query);
  assert.equal(qr.status, 200);
  const authRequest = await qr.json();
  assert.equal(authRequest.id, sessionId);
  assert.ok(authRequest.body.callbackUrl.endsWith(`?${query}`));

  const verification = await routes["verification-callback"](query);
  assert.equal(verification.status, 200);
  assert.match(await verification.text(), /succesfully authenticated$/);
}

// A minimal Socket.IO client over HTTP long polling.
async function connect() {
  const io = `${origin}/socket.io/?EIO=4&transport=polling`;
  const { sid } = JSON.parse((await (await fetch(io)).text()).slice(1));
  const url = `${io}&sid=${sid}`;
  const send = (body) => fetch(url, { method: "POST", body });
  const poll = async () => (await fetch(url)).text();
  await send("40");
  const { sid: id } = JSON.parse((await poll()).slice(2));

  return {
    id,
    disconnect: () => send("41"),
    async waitFor(text) {
      let received = "";
      while (!received.includes(text)) received += await poll();
      return received;
    },
  };
}

for (const [name, request] of Object.entries(routes)) {
  test(`${name} rejects sessionId=disconnect and keeps serving`, async () => {
    await startServer();
    assert.equal((await request("sessionId=disconnect")).status, 400);
    await assertServes("session");
  });

  test(`${name} rejects every event name Socket.IO reserves`, async () => {
    await startServer();
    assert.ok(RESERVED_EVENTS.has("disconnect"));
    for (const event of RESERVED_EVENTS) {
      assert.equal((await request(`sessionId=${event}`)).status, 400, event);
    }
    await assertServes("session");
  });

  test(`${name} rejects malformed session IDs`, async () => {
    await startServer();
    for (const query of [
      "",
      "sessionId=",
      "sessionId=a%20b",
      "sessionId=session%0A",
      "sessionId=a&sessionId=b",
      "sessionId[]=disconnect",
      "sessionId[toString]=1",
    ]) {
      assert.equal((await request(query)).status, 400, query);
    }
    await assertServes("session");
  });

  test(`${name} survives repeated invalid requests`, async () => {
    await startServer();
    for (let round = 0; round < 10; round++) {
      const responses = await Promise.all(
        Array.from({ length: 20 }, () => request("sessionId=disconnect"))
      );
      assert.ok(responses.every(({ status }) => status === 400));
    }
    await assertServes("session");
  });

  test(`${name} survives an unexpected notification error`, async () => {
    await startServer("failing-emit.js");
    assert.equal((await request("sessionId=session")).status, 500);
    await sleep(100);
    assert.equal(server.exitCode, null, "verifier process exited");
    assert.equal((await fetch(origin)).status, 200);
  });
}

test("accepts session IDs in the socket.id format", async () => {
  await startServer();
  await assertServes("Ab3_-Ab3_-Ab3_-AAAB");
  await assertServes("-_-_-_-_-_-_-_-_AAAC");
});

test("notifies connected clients and survives real disconnects", async () => {
  await startServer();
  const [leaving, staying] = [await connect(), await connect()];

  await assertServes(leaving.id);
  await leaving.waitFor(
    `42["${leaving.id}",{"fn":"handleVerification","status":"DONE"`
  );

  await leaving.disconnect();
  await routes["get-auth-qr"]("sessionId=disconnect");

  await assertServes(leaving.id);
  await assertServes(staying.id);
  await staying.waitFor(
    `42["${staying.id}",{"fn":"handleVerification","status":"DONE"`
  );
});
