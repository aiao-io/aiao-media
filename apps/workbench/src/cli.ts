import { runCommand } from './commands.ts';
import { describe } from './refusal.ts';

try {
  await runCommand(process.argv.slice(2), { env: process.env, log: line => console.info(line) });
} catch (error) {
  console.error(describe(error));
  process.exitCode = 1;
}
