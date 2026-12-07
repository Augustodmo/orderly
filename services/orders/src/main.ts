import './load-env.js';
import { initTelemetry } from '@orderly/platform/telemetry';
import { createApp } from './app.js';

initTelemetry('orders');
const app = await createApp();
await app.listen(Number(process.env.PORT ?? 3001), '0.0.0.0');
