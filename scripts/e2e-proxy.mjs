// Minimal CONNECT/absolute-URI proxy for the Tokenplan compose stand E2E.
// It is attached to the stand network so the backend can reach the provider
// through a proxy without publishing a host port.
import http from "node:http";
import net from "node:net";

const PORT = Number(process.env.PORT || 3128);

const server = http.createServer((req, res) => {
  const target = new URL(req.url);
  const upstream = http.request(
    { host: target.hostname, port: target.port || 80, path: target.pathname + target.search, method: req.method, headers: req.headers },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  upstream.on("error", () => { res.writeHead(502); res.end(); });
  req.pipe(upstream);
});

server.on("connect", (req, clientSocket, head) => {
  const [host, port] = (req.url || "").split(":");
  const upstream = net.connect(Number(port || 443), host, () => {
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on("error", () => clientSocket.destroy());
  clientSocket.on("error", () => upstream.destroy());
});

server.listen(PORT, "0.0.0.0", () => console.log(`proxy listening on ${PORT}`));
