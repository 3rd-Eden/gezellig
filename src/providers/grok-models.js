// The CLI adapter in discover-ai is synchronous. Run it outside Fastify.
import { discover } from 'discover-ai';

process.stdout.write(JSON.stringify(discover('grok-build').candidates));
