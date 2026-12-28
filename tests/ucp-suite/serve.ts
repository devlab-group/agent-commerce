// Start the gateway with config.yaml and run a local merchant for the UCP
// conformance suite. The suite calls the proxy at http://localhost:8180
// without a platform API key. The proxy adds the key and routes /testing/
// requests directly to the merchant to simulate shipping.
//
//   SIMULATION_SECRET=<secret> npx tsx tests/ucp-suite/serve.ts
import { createServer, request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { runGateway } from '../../src/gateway/run';
import { startFlowerShop } from '../conformance/ucp/support/flower-shop';

const PROXY_PORT = 8180;
const GATEWAY_PORT = 8181;
const MERCHANT_PORT = 3100;
const API_KEY = 'conformance-suite-key';

const simulationSecret = process.env['SIMULATION_SECRET'];
if (simulationSecret === undefined) throw new Error('SIMULATION_SECRET is not set');

const { signingKey } = await startFlowerShop({
  port: MERCHANT_PORT,
  businessProfile: () => `http://localhost:${PROXY_PORT}/.well-known/ucp`,
  simulationSecret,
});

createServer((req, res) => {
  const { method, url: path = '/', headers } = req;
  const upstream = request(
    {
      host: '127.0.0.1',
      port: path.startsWith('/testing/') ? MERCHANT_PORT : GATEWAY_PORT,
      method,
      path,
      headers: { ...headers, 'x-api-key': API_KEY },
    },
    (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(res);
    },
  );
  upstream.on('error', () => res.writeHead(502).end());
  req.pipe(upstream);
}).listen(PROXY_PORT, 'localhost');

process.env['AGENT_COMMERCE_CONFIG'] = fileURLToPath(new URL('config.yaml', import.meta.url));
process.env['UCP_SUITE_API_KEY'] = API_KEY;
process.env['UCP_ORDER_KEY_X'] = String(signingKey['x']);
process.env['UCP_ORDER_KEY_Y'] = String(signingKey['y']);
await runGateway();
