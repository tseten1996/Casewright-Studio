// Only server configuration selects a repository, revision and file. Never send run data.
const demoRepo = 'tseten1996/Casewright-Studio';
const validRepo = /^[\w-]+\/[\w.-]+$/;
const number = value => Number.isSafeInteger(value) && value > 0;

function references(pr, repo) {
  const text = [pr.title, pr.body].join('\n')
    .replace(/```[\s\S]*?```|`[^`\n]*`|<!--[\s\S]*?-->/g, '');
  const pattern = /(?:^|[\s([,:])(?:(?:https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/issues\/)|(?:([\w-]+\/[\w.-]+))?#)([1-9]\d*)\b/gi;
  const found = new Map();
  for (const [, urlRepo, shortRepo, id] of text.matchAll(pattern)) {
    const owner = urlRepo || shortRepo || repo;
    if (number(Number(id))) found.set(owner + '#' + id, { repo: owner, number: Number(id) });
    if (found.size === 10) break;
  }
  return found.values();
}

type History = {
  repo?: string, path?: string, pull?: number, status?: 'unconfigured' | 'unavailable',
  issue?: { repo: string, number: number, title?: string },
};

export async function githubHistory(demo: boolean, env = process.env, request = fetch): Promise<History> {
  const repo = env.CASEWRIGHT_GITHUB_REPO;
  const path = demo ? 'web/demo.html' : env.CASEWRIGHT_GITHUB_PATH;
  if (!repo || !validRepo.test(repo) || !path || (demo && repo.toLowerCase() !== demoRepo.toLowerCase()))
    return { status: 'unconfigured' };

  const signal = AbortSignal.timeout(5000);
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json' };
  if (env.CASEWRIGHT_GITHUB_TOKEN) headers.Authorization = 'Bearer ' + env.CASEWRIGHT_GITHUB_TOKEN;
  async function get(repository, endpoint) {
    if (/^\.{1,2}$/.test(repository.split('/')[1])) throw new Error('Invalid repository');
    const response = await request('https://api.github.com/repos/' + repository + endpoint,
      { method: 'GET', redirect: 'error', headers, signal });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('GitHub unavailable');
    return response.json();
  }

  const history: History = { repo, path };
  try {
    const query = new URLSearchParams({ path, per_page: '1' });
    if (env.CASEWRIGHT_GITHUB_REF) query.set('sha', env.CASEWRIGHT_GITHUB_REF);
    const commits = await get(repo, '/commits?' + query);
    if (!Array.isArray(commits)) throw new Error('History unavailable');
    if (!commits.length) return history;
    const sha = commits[0].sha;
    if (!/^[a-f0-9]{40}$/i.test(sha)) throw new Error('Invalid commit');
    const pulls = await get(repo, '/commits/' + sha + '/pulls?per_page=100');
    const merged = pulls.filter(pr => pr.merged_at && number(pr.number) &&
      pr.base?.repo?.full_name?.toLowerCase() === repo.toLowerCase());
    const pr = merged.find(item => item.merge_commit_sha === sha) ??
      (merged.length === 1 ? merged[0] : undefined);
    if (!pr) return history;
    history.pull = pr.number;
    for (const ref of references(pr, repo)) {
      const issue = await get(ref.repo, '/issues/' + ref.number);
      // GitHub's issues endpoint also returns pull requests.
      if (issue?.number === ref.number && !issue.pull_request) {
        history.issue = ref;
        if (typeof issue.title === 'string') ref.title = issue.title.slice(0, 256);
        break;
      }
    }
    return history;
  } catch {
    return { ...history, status: 'unavailable' };
  }
}
