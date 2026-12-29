import { chmod, copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const helpersDir = path.dirname(fileURLToPath(import.meta.url));

export async function installHelperScript(
  sourceName: string,
  dir: string,
  name: string,
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const destination = path.join(dir, name);
  await copyFile(path.join(helpersDir, sourceName), destination);
  await chmod(destination, 0o755);
  return destination;
}
