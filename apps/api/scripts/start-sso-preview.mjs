import { startSsoPreview } from '../dist-node/sso-preview.mjs';

const server = await startSsoPreview();
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
