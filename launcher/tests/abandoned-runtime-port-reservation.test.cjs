"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), net = require("node:net");

test("port reservation rejects an unexpected client and releases without processing its request", async () => {
  const servers = [], sockets = [];
  const realNet = { ...net, createServer(...args) {
    const server = net.createServer(...args);
    server.on("connection", socket => sockets.push(socket));
    servers.push(server); return server;
  } };
  const sandbox = { module: { exports: {} }, process, Buffer, setTimeout, clearTimeout,
    require(name) { return name === "node:net" ? realNet : require(name); } };
  // Exercise the actual private function without adding a production test API.
  const source = fs.readFileSync(path.join(__dirname, "../electron/abandoned-runtime.cjs"), "utf8");
  vm.runInNewContext(source + "\nmodule.exports.testReserve = reservePorts;", sandbox);
  const release = await sandbox.module.exports.testReserve([0]);
  const client = net.createConnection({ host: "127.0.0.1", port: servers[0].address().port });
  client.on("error", () => {});
  let closeObserved = false, responseBytes = 0;
  client.on("close", () => { closeObserved = true; });
  client.on("data", chunk => { responseBytes += chunk.length; });
  let releaseCompleted = false, releaseError = null;
  try {
    await new Promise(resolve => client.once("connect", resolve));
    // An old Workbench page sends data while the port is only being reserved.
    client.end("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
    const released = release().then(() => { releaseCompleted = true; }, error => { releaseError = error; });
    await Promise.race([released, new Promise(resolve => setTimeout(resolve, 150))]);
    assert.equal(releaseError, null);
    assert.equal(releaseCompleted, true, "server.close must not wait on an unconsumed client socket");
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(closeObserved, true);
    assert.equal(responseBytes, 0, "reservation must not act as a fake application service");
  } finally {
    // Only disposable fixture-owned sockets; never process termination.
    client.destroy(); for (const socket of sockets) socket.destroy();
    if (!releaseCompleted) await new Promise(resolve => servers[0].once("close", resolve));
  }
});
