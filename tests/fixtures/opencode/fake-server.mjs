import http from "node:http";

const hostname = option("--hostname") || "127.0.0.1";
const port = Number(option("--port") || 0);
const expectedAuth = process.env.OPENCODE_SERVER_PASSWORD
  ? `Basic ${Buffer.from(
      `${process.env.OPENCODE_SERVER_USERNAME || "opencode"}:${process.env.OPENCODE_SERVER_PASSWORD}`,
    ).toString("base64")}`
  : "";

const server = http.createServer((request, response) => {
  if (expectedAuth && request.headers.authorization !== expectedAuth) {
    response.writeHead(401).end();
    return;
  }
  if (request.url === "/global/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ healthy: true, version: "fixture-1.0" }));
    return;
  }
  response.writeHead(404).end();
});

server.listen(port, hostname);
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => server.close(() => process.exit(0)));
}

function option(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : process.argv[index + 1];
}
