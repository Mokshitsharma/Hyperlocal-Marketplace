import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { createApp } from './app.js';
import { verifyToken } from './auth.js';
import { checkConfig, config } from './config.js';
import { connect, disconnect, migrate } from './db/index.js';
import { getOrder, isUuid } from './db/queries.js';
import { seedIfEmpty } from './seed.js';
import { sweepExpiredCheckouts } from './services/checkout.js';
import { dispatchEvents, pollDriverLocations, sweepDispatch, sweepExpiredOrders } from './services/orders.js';
import { attachIo } from './services/realtime.js';
import { recoverInFlightOrders, watchdog } from './services/recovery.js';
import { initServices } from './services/registry.js';

checkConfig();
await connect();
if (config.autoMigrate) await migrate();
if (!config.isProduction) await seedIfEmpty();

initServices(dispatchEvents);

// Re-attach or flag orders that were mid-delivery when the last process died.
await recoverInFlightOrders();

const app = createApp();
const server = createServer(app);
const io = new Server(server, { cors: { origin: config.corsOrigins } });
attachIo(io);

io.on('connection', (socket) => {
  const claims = verifyToken(String(socket.handshake.auth?.token ?? ''));
  if (!claims) return socket.disconnect(true);
  socket.join(`${claims.role}:${claims.sub}`);

  socket.on('order:watch', async (orderId: string) => {
    if (typeof orderId !== 'string' || !isUuid(orderId)) return;
    const o = await getOrder(orderId);
    if (o && claims.role === 'customer' && o.customer_id === claims.sub) socket.join(`order:${o.id}`);
  });
  socket.on('order:unwatch', (orderId: string) => socket.leave(`order:${orderId}`));
});

/** setInterval that never overlaps itself and never crashes the process. */
function every(ms: number, name: string, fn: () => Promise<unknown>) {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await fn();
    } catch (e) {
      console.error(`[${name}]`, e);
    } finally {
      running = false;
    }
  }, ms);
}

const timers = [
  every(5_000, 'orders-sweep', sweepExpiredOrders),
  every(5_000, 'dispatch-sweep', sweepDispatch),
  every(30_000, 'checkout-sweep', sweepExpiredCheckouts),
  every(60_000, 'watchdog', watchdog),
  ...(!config.demoMode && !config.riderApp && config.fleet.locationMode === 'poll' ? [every(10_000, 'location-poll', pollDriverLocations)] : []),
];

server.listen(config.port, () => {
  console.log(`Local Marketplace API on http://localhost:${config.port}`);
});

async function shutdown(signal: string) {
  console.log(`[server] ${signal}: shutting down`);
  timers.forEach(clearInterval);
  io.close();
  server.close();
  await disconnect();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
