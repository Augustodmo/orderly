import './load-env.js';
import { initTelemetry } from '@orderly/platform/telemetry';
import { createApp } from './app.js';

initTelemetry('payments');
const app = await createApp();
await app.listen(Number(process.env.PORT ?? 3003), '0.0.0.0');
