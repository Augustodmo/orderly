import './load-env.js';
import { initTelemetry } from '@orderly/platform/telemetry';
import { createApp } from './app.js';

initTelemetry('inventory');
const app = await createApp();
await app.listen(Number(process.env.PORT ?? 3002), '0.0.0.0');
