import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// Local development: read the service's .env with Node's built-in loader.
// Real environment variables always win; in containers there is no file.
const file = resolve(import.meta.dirname, '../.env');
if (existsSync(file)) process.loadEnvFile(file);
