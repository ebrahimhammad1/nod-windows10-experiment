import { realpath, stat } from 'node:fs/promises';
import nodePath from 'node:path';
import type { Approver } from '../../ports/instinct-link.ts';
import { ProjectFileError, createProjectFiles, type ProjectFiles } from './project-files.ts';

/**
 * One folder, shared on purpose and only for now. The share lives in memory: it is never
 * written anywhere, it ends when the user closes it, when the chat switches back to Nod's
 * model, or when the server restarts. There is no permanent grant to revoke.
 */
export interface SharedProject {
  name: string;
  path: string;
  since: number;
}

export interface ProjectSession {
  open(raw: string): Promise<SharedProject>;
  close(): void;
  state(): SharedProject | null;
  /** The folder offered in the UI, when one was configured at startup. */
  suggested(): string | null;
  files(): ProjectFiles;
}

export async function createProjectSession(options: {
  approve: Approver;
  suggested?: string;
  now?: () => number;
  makeFiles?: (root: string, approve: Approver) => Promise<ProjectFiles>;
}): Promise<ProjectSession> {
  const makeFiles =
    options.makeFiles ??
    ((root: string, approve: Approver) => createProjectFiles({ root, approve }));
  const now = options.now ?? (() => Date.now());
  let current: { shared: SharedProject; files: ProjectFiles } | undefined;

  async function open(raw: string): Promise<SharedProject> {
    const wanted = raw.trim();
    if (!wanted || wanted.includes('\0') || wanted.length > 4096)
      throw new ProjectFileError('Name the folder to share.');
    if (!nodePath.isAbsolute(wanted))
      throw new ProjectFileError('The folder must be an absolute path, such as /home/you/project.');
    const path = await realpath(wanted).catch(() => {
      throw new ProjectFileError(`${wanted} does not exist.`);
    });
    const info = await stat(path).catch(() => undefined);
    if (!info?.isDirectory()) throw new ProjectFileError(`${wanted} is not a folder.`);
    if (nodePath.dirname(path) === path)
      throw new ProjectFileError('Sharing a whole drive is refused. Choose a folder inside it.');
    const files = await makeFiles(path, options.approve);
    current = { shared: { name: nodePath.basename(path), path, since: now() }, files };
    return current.shared;
  }

  return {
    open,
    close() {
      current = undefined;
    },
    state: () => current?.shared ?? null,
    suggested: () => options.suggested ?? null,
    files() {
      if (!current)
        throw new ProjectFileError(
          'No folder is shared with Instinct right now. Share a folder in the chat first.',
        );
      return current.files;
    },
  };
}

/** The link reads, edits and runs through whatever folder is shared at that moment. */
export function sessionFiles(session: ProjectSession): ProjectFiles {
  return {
    read: (path) => session.files().read(path),
    edit: (path, edits, signal) => session.files().edit(path, edits, signal),
    run: (command, signal) => session.files().run(command, signal),
  };
}
