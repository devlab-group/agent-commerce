import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Start `main.ts` or `agent-commerce start --config` and capture stdout and
 * stderr. The YAML loader accepts the config as JSON. Set an inherited
 * variable to `undefined` in `env` to omit it from the child process.
 */
export function startMain(
  dir: string,
  config: unknown,
  env: Record<string, string | undefined> = {},
  entry: 'main' | 'cli' = 'main',
) {
  const path = join(dir, 'config.yaml');
  writeFileSync(path, JSON.stringify(config));
  const args =
    entry === 'main' ? ['src/gateway/main.ts'] : ['src/cli/index.ts', 'start', '--config', path];
  const child = spawn(process.execPath, ['--import', 'tsx', ...args], {
    // Production logging puts the bound URL in a JSON log entry
    env: {
      ...process.env,
      // Give the CLI a missing fallback file so the test depends on `--config`
      AGENT_COMMERCE_CONFIG: entry === 'main' ? path : join(dir, 'absent.yaml'),
      NODE_ENV: 'production',
      LOG_LEVEL: 'info',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk: Buffer) => {
    output.stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    output.stderr += chunk.toString('utf8');
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));

  // Wait for every fragment because pino and console.log write to stdout separately
  const printed = (...pieces: string[]) =>
    Promise.race([
      new Promise<void>((resolve) => {
        const check = () => {
          if (pieces.every((piece) => output.stdout.includes(piece))) resolve();
        };
        child.stdout.on('data', check);
        check();
      }),
      exited.then((code) => {
        throw new Error(`gateway exited with ${code}: ${output.stderr}`);
      }),
    ]);

  const url = () =>
    output.stdout
      .split('\n')
      .filter((line) => line.startsWith('{') && line.endsWith('}'))
      .map((line) => JSON.parse(line) as { msg?: string; url?: string })
      .find((line) => line.msg === 'gateway listening')?.url ?? '';

  const stop = () => {
    if (child.exitCode === null) child.kill('SIGKILL');
  };
  return { child, output, exited, printed, url, stop };
}
