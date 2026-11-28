import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Loads ./.env if there is one. Imported first, so every other module sees the values. */
const file = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(file)) process.loadEnvFile(file);
