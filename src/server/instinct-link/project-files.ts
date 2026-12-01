import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import nodePath from 'node:path';
import type { Approver } from '../../ports/instinct-link.ts';

const readBytes = 256 * 1024;
const writeBytes = 1024 * 1024;
const outputBytes = 24 * 1024;
const runMillis = 60_000;
const noFollow = constants.O_NOFOLLOW ?? 0;
const secretNames = [
  /\.(pem|p12|pfx|ppk|kdbx|kdb|keychain|keychain-db|ovpn|gpg|asc|tfstate|1pux|1pif|env)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^wallet\.dat$/i,
  /^ntuser\.dat/i,
  /credentials.*\.csv$/i,
  /^service-account.*\.json$/i,
  /^bitwarden_export/i,
];

export interface Edit {
  oldText: string;
  newText: string;
}

export interface ProjectFiles {
  read(path: string): Promise<string>;
  edit(path: string, edits: Edit[], signal: AbortSignal): Promise<string>;
  run(command: string, signal: AbortSignal): Promise<string>;
}

export class ProjectFileError extends Error {}
export class ApprovalDenied extends Error {}

const refuse = (message: string): never => {
  throw new ProjectFileError(message);
};

export async function createProjectFiles(options: {
  root: string;
  approve: Approver;
  shell?: boolean;
}): Promise<ProjectFiles> {
  if (!nodePath.isAbsolute(options.root)) refuse('The project folder must be an absolute path.');
  const root = await realpath(options.root);
  const inside = (candidate: string) => {
    const relative = nodePath.relative(root, candidate);
    return relative === '' || (!relative.startsWith('..') && !nodePath.isAbsolute(relative));
  };

  async function resolveTarget(raw: string, mustExist: boolean) {
    if (!raw || raw.includes('\0') || raw.length > 4096) return refuse('Name a file path.');
    const joined = nodePath.resolve(root, raw);
    if (!inside(joined)) return refuse(`${raw} is outside the project folder.`);
    const parts = nodePath.relative(root, joined).split(nodePath.sep).filter(Boolean);
    if (!parts.length) return refuse('Name a file, not the project folder itself.');
    for (const part of parts) {
      if (part.startsWith('.')) refuse(`${part} is hidden; hidden files and folders are refused.`);
      if (secretNames.some((pattern) => pattern.test(part)))
        refuse(`${part} looks like it holds secrets and is refused.`);
    }
    let walked = root;
    for (const [index, part] of parts.entries()) {
      walked = nodePath.join(walked, part);
      const info = await lstat(walked).catch(() => undefined);
      if (!info) {
        if (mustExist || index < parts.length - 1) return refuse(`${raw} does not exist.`);
        break;
      }
      if (info.isSymbolicLink())
        return refuse(`${raw} passes through a symbolic link, which is refused.`);
    }
    const real = await realpath(joined).catch(() => joined);
    if (!inside(real)) return refuse(`${raw} resolves outside the project folder.`);
    return joined;
  }

  async function readText(path: string, limit: number) {
    const handle = await open(path, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile()) return refuse('Only regular files can be read or edited.');
      if (info.size > limit)
        return refuse(`The file is ${info.size} bytes; the limit is ${limit}.`);
      const bytes = await handle.readFile();
      if (bytes.includes(0)) return refuse('The file is not text.');
      return bytes.toString('utf8');
    } finally {
      await handle.close();
    }
  }

  async function read(raw: string) {
    const target = await resolveTarget(raw, true);
    const info = await lstat(target);
    if (info.isDirectory()) {
      const entries = await readdir(target, { withFileTypes: true });
      return entries
        .filter((entry) => !entry.name.startsWith('.') && !entry.isSymbolicLink())
        .slice(0, 500)
        .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
        .join('\n');
    }
    return readText(target, readBytes);
  }

  async function edit(raw: string, edits: Edit[], signal: AbortSignal) {
    if (!edits.length || edits.length > 50) refuse('Send between 1 and 50 edits.');
    const target = await resolveTarget(raw, true);
    const before = await readText(target, writeBytes);
    let after = before;
    for (const { oldText, newText } of edits) {
      if (!oldText) refuse('oldText must not be empty.');
      const first = after.indexOf(oldText);
      if (first < 0) refuse('oldText was not found in the file.');
      if (after.indexOf(oldText, first + 1) >= 0) refuse('oldText matches more than once.');
      after = after.slice(0, first) + newText + after.slice(first + oldText.length);
    }
    if (Buffer.byteLength(after) > writeBytes) refuse('The edited file would exceed 1 MB.');
    const summary = [
      `Edit ${nodePath.relative(root, target)}`,
      ...edits.map(
        (item, index) =>
          `${index + 1}. replace ${JSON.stringify(item.oldText.slice(0, 200))} with ${JSON.stringify(item.newText.slice(0, 200))}`,
      ),
    ].join('\n');
    if (!(await options.approve({ kind: 'edit', summary }, signal)))
      throw new ApprovalDenied('The owner did not approve this edit.');
    const again = await resolveTarget(raw, true);
    if (again !== target || (await readText(again, writeBytes)) !== before)
      return refuse(`${raw} changed while waiting for approval; nothing was written.`);
    const temporary = `${target}.nod-${process.pid}-${Date.now()}.tmp`;
    const handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o600,
    );
    try {
      await handle.writeFile(after);
      await handle.close();
      await rename(temporary, target);
    } catch (error) {
      await handle.close().catch(() => {});
      await rm(temporary, { force: true });
      throw error;
    }
    return `Edited ${nodePath.relative(root, target)}.`;
  }

  async function run(command: string, signal: AbortSignal) {
    if (!command.trim() || command.length > 2000 || command.includes('\0'))
      refuse('Send one command of up to 2000 characters.');
    const summary = `Run in ${root}:\n${command}`;
    if (!(await options.approve({ kind: 'run', summary }, signal)))
      throw new ApprovalDenied('The owner did not approve this command.');
    return new Promise<string>((resolve, reject) => {
      const child = spawn(command, {
        cwd: root,
        shell: options.shell ?? true,
        windowsHide: true,
        env: {
          PATH: process.env.PATH ?? '',
          SystemRoot: process.env.SystemRoot ?? '',
          HOME: root,
          USERPROFILE: root,
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(runMillis)]),
      });
      let output = '';
      let cut = false;
      const take = (chunk: Buffer) => {
        if (output.length >= outputBytes) {
          cut = true;
          return;
        }
        output += chunk.toString('utf8').slice(0, outputBytes - output.length);
      };
      child.stdout.on('data', take);
      child.stderr.on('data', take);
      child.on('error', (error) =>
        reject(new ProjectFileError(`The command did not finish: ${error.message}`)),
      );
      child.on('close', (code) => resolve(`exit ${code}${cut ? ' (output cut)' : ''}\n${output}`));
    });
  }

  return { read, edit, run };
}
