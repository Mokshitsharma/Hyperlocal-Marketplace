// `npm run db:migrate`: apply pending migrations from ./drizzle, then exit.
import { config } from '../config.js';
import { connect, disconnect, migrate } from './index.js';

await connect();
await migrate();
console.log(`[db] migrations applied to ${config.databaseUrl.replace(/\/\/[^@]*@/, '//***@')}`);
await disconnect();
