export interface ParsedRepo {
  owner: string;
  repo: string;
  fullName: string;
}

const VALID_SEGMENT = /^[A-Za-z0-9._-]+$/;

function validateSegment(value: string, label: string): string {
  if (!value || value === '.' || value === '..' || !VALID_SEGMENT.test(value)) {
    throw new Error(`Invalid GitHub ${label}: "${value}"`);
  }
  return value;
}

/**
 * Parses a GitHub repository slug (`owner/repo`) or URL (`https://github.com/owner/repo`,
 * `git@github.com:owner/repo.git`, etc.) into validated owner/repo components.
 */
export function parseRepoInput(input: string): ParsedRepo {
  const trimmed = (input ?? '').trim();
  if (!trimmed) {
    throw new Error('Repository cannot be empty. Expected "owner/repo" or a GitHub URL.');
  }

  let owner: string | undefined;
  let repo: string | undefined;

  const sshMatch = trimmed.match(/^git@[^:]+:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  if (sshMatch) {
    owner = sshMatch[1];
    repo = sshMatch[2];
  } else if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error(`Invalid repository URL: "${trimmed}"`);
    }
    if (!url.hostname.toLowerCase().includes('github.com')) {
      throw new Error(`Unsupported host "${url.hostname}". Please provide a GitHub repository URL or "owner/repo".`);
    }
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2) {
      throw new Error(`Repository URL must include owner and repo name: "${trimmed}"`);
    }
    owner = parts[0];
    repo = parts[1].replace(/\.git$/i, '');
  } else {
    const cleaned = trimmed.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    const parts = cleaned.split('/');
    if (parts.length !== 2) {
      throw new Error(
        `Invalid repository format "${trimmed}". Expected "owner/repo" or "https://github.com/owner/repo".`
      );
    }
    owner = parts[0];
    repo = parts[1];
  }

  const validOwner = validateSegment(owner, 'owner');
  const validRepo = validateSegment(repo.replace(/\.git$/i, ''), 'repository name');

  return {
    owner: validOwner,
    repo: validRepo,
    fullName: `${validOwner}/${validRepo}`,
  };
}
