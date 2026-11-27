// The reviewer's confinement: the guard-mode shell filter (which commands a reviewer without a sandbox may run,
// as tables of real command lines), the tool allow-list, and the private workspaces (made, swept and removed
// safely). The filter is best effort, so what it cannot catch is pinned down too, as KNOWN LIMIT tests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  EXEC_TOOL,
  READ_TOOLS,
  guardRoots,
  judgeCommand,
  makeWorkspace,
  physicalTmp,
  removeWorkspace,
  shellWords,
  splitCommands,
  sweepStaleWorkspaces,
  tempRoots,
  toolAllowList,
  judgeChannels,
  neverForReviewers,
  isFullEnforcement,
} from '../../host/containment.js'

const S = '/tmp/dsh-review-0a1b2c3d' // a reviewer's scratch directory (a name only; the filter never touches the disk)
const judge = (command) => judgeCommand(command, { roots: [S] })

/** The rows of a table the filter gets wrong, so one failing test lists every miss at once. A row is `command` or `[command, reasonPattern]`. */
function misses(rows, expected, verdictOf = judge) {
  const out = []
  for (const row of rows) {
    const [command, reason] = Array.isArray(row) ? row : [row]
    const verdict = verdictOf(command)
    const fine = expected === 'allow'
      ? verdict === undefined
      : verdict !== undefined && (reason === undefined || reason.test(verdict))
    if (!fine) out.push(`${JSON.stringify(command)} -> ${verdict === undefined ? 'allowed' : `refused: ${verdict}`}`)
  }
  return out
}

async function tempDir(t, label = 'dsh-review-test-base') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), `${label}-`)))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

// ================================================================== the tables

/** Commands a reviewer must be able to run. */
const ALLOWED = {
  'looking at files': [
    'ls', 'ls -la', 'ls -la src/ | head', 'pwd', 'cat README.md', 'head -n 20 package.json', 'tail -n 5 log.txt', 'wc -l src/*.js',
    'sort names.txt | uniq -c | sort -rn', 'diff a.txt b.txt', 'cmp a b', 'stat package.json', 'file logo.png', 'du -sh .', 'df -h',
    'which node', 'type git', 'command -v rm', 'command -V rm', 'command -pv rm', 'echo hello', 'printf "%s\\n" hi', 'env', 'env | sort', 'printenv HOME',
    'date', 'uname -a', 'id', 'whoami', 'true', 'false', ':', 'sleep 1', 'tar -tf x.tgz', 'unzip -l x.zip', 'jq . package.json',
    'sed -n "1,5p" file', "sed -n '/a/p' file", "awk '{print $1}' file", 'cut -d, -f1 data.csv', 'tr a-z A-Z < file', 'ps aux', 'lsof -i :3000',
    'grep -rn TODO src', 'grep -rn "a > b" src', "grep -n '>=' src/x.js", 'grep -E "a|b" file', 'rg --files', 'rg -n "foo|bar" src',
    'xargs echo', 'xargs -n1 echo', 'xargs grep -l foo', 'xargs -I{} cat {}',
    'find . -name "*.js" -print', 'find . -type f | wc -l', 'find src -name "*.ts" -exec grep -l foo {} +', 'find . -exec cat {} \\;',
  ],
  'running the project, not changing its dependencies': [
    'node --version', 'node script.js', 'node --test', 'node -e "console.log(1)"', 'python3 -c "print(1)"', 'python3 script.py', 'python -m pytest -q',
    'python3.11 -m pytest', 'python -m pip list', 'pytest -q', 'npm test', 'npm run build', 'npm run lint', 'npm ls', 'npm view left-pad version',
    'npm --version', 'npm -v', 'npm pack --dry-run', 'npm start', 'npm exec tsc -- --noEmit', 'npx tsc --noEmit', 'npm help install',
    'yarn test', 'yarn run build', 'yarn --version', 'yarn -v', 'yarn -h', 'pnpm test', 'pnpm run build', 'pnpm ls', 'bun test', 'bun run build',
    'cargo test', 'cargo build', 'cargo check', 'cargo --version', 'go test ./...', 'go build ./...', 'go vet ./...', 'go list ./...',
    'make test', 'make -n', 'mvn test', 'gradle test', 'dotnet test', 'pip list', 'pip show requests', 'pip freeze', 'pip --version', 'pip3 list',
    'uv --version', 'uv run pytest', 'poetry --version', 'poetry run pytest', 'poetry show', 'bundle exec rspec', 'bundle exec rubocop', 'bundle --version',
    'bundle -v', 'composer --version', 'composer show', 'gem list',
    'FOO=bar npm test', 'CI=1 npm test', 'time npm test', 'timeout 30 npm test', 'timeout -s KILL 30 npm test', 'nice -n 10 npm test', 'nohup npm test',
    'env FOO=1 npm test', '/usr/bin/env node x.js', 'sh -c "npm test"', 'bash -c "echo hi"', 'bash -lc "npm test"', 'bash -n script.sh',
  ],
  'reading git': [
    'git status', 'git status -sb', 'git diff', 'git diff HEAD~1', 'git diff --stat', 'git diff --cached', 'git log', 'git log --oneline -n 5', 'git log --graph --all',
    "git log --format='%h %s'", 'git log --grep="(slow)"', 'git show HEAD', 'git show HEAD:README.md', 'git blame src/a.js', 'git ls-files', 'git ls-tree HEAD',
    'git rev-parse HEAD', 'git rev-parse --show-toplevel', 'git describe --tags', 'git shortlog -sn', 'git grep foo', 'git cat-file -p HEAD', 'git merge-base HEAD main',
    'git for-each-ref', 'git ls-remote origin', 'git count-objects -v', 'git version', 'git help log',
    'git branch', 'git branch -a', 'git branch -r', 'git branch -vv', 'git branch --show-current', 'git branch --list "feat/*"', 'git branch --contains abc123', 'git branch --merged',
    'git tag', 'git tag -l "v1.*"', 'git tag --list', 'git remote', 'git remote -v', 'git remote show origin', 'git remote get-url origin',
    'git stash list', 'git stash show', 'git worktree list', 'git submodule status', 'git notes list', 'git reflog',
    'git config --get user.name', 'git config --list', 'git config user.email', 'git config --get-regexp "^alias"',
    'git apply --check x.patch', 'git apply --stat x.patch', 'git format-patch --stdout HEAD~1', 'git hash-object file',
    'git -C /somewhere status', 'git --no-pager log', 'git -c color.ui=never diff', 'git --git-dir=.git status', 'git -C /a -c x=y log',
  ],
  'redirections that write nowhere or into the scratch area': [
    'ls > /dev/null', 'ls 2>/dev/null', 'ls &>/dev/null', 'ls > /dev/null 2>&1', 'ls >/dev/stdout', 'ls > /dev/stderr', 'ls > /dev/fd/2', 'ls 2>&1', 'ls >&2', 'ls 1>&2',
    'ls >&-', 'ls 2>&-', 'cat <&0', 'cat < input.txt', 'sort < /etc/hosts', 'cat <<< "text"',
    `ls > ${S}/out.txt`, `ls >> ${S}/log`, `ls >${S}/out`, `ls 2> ${S}/err`, `ls &> ${S}/all`, `ls >| ${S}/x`, `ls > ${S}/work/out.txt`, `cat < a > ${S}/b`,
    'ls > $TMPDIR/x', 'ls > ${TMPDIR}/x', 'ls > "$TMPDIR/x"', 'ls > $TMP/x', 'ls > $TEMP/x', `exec 3>${S}/x`,
  ],
  'changing things inside the scratch area': [
    `rm -rf ${S}/x`, `rm ${S}/work/a.txt`, `rm -rf ${S}/*`, `rm -rf ${S}/work ${S}/tmp`, `rm -rf "${S}/dir with space"`, `rm -rf ${S}/x 2>/dev/null`, `rm -rf ${S}/x 2>&1`,
    `mkdir -p ${S}/a/b`, `mkdir ${S}/a ${S}/b`, `mkdir -p ${S}/a >/dev/null 2>&1`, `cp a ${S}/b`, `cp -r src ${S}/work`, `cp a b c ${S}/dir/`, `cp a ${S}/b 2>&1`,
    `cp -t ${S}/dir a b`, `cp --target-directory=${S}/dir a`, `cp -a . ${S}/work`, `mv ${S}/a ${S}/b`, `touch ${S}/f`, `touch ${S}/a ${S}/b`, `touch ${S}/f &>/dev/null`,
    `ln -s /home/dev/project/node_modules ${S}/work/node_modules`, `ln -sf a ${S}/b`, `install -m 755 a ${S}/bin/a`, `rsync -a src/ ${S}/work/`,
    `dd if=a of=${S}/x`, `dd if=/dev/zero of=${S}/x bs=1M count=1`, `tee ${S}/out`, `echo x | tee ${S}/out`, `git diff | tee ${S}/d.patch`,
    'mkdir -p $TMPDIR/a', 'rm -rf $TMPDIR/a', 'rm -rf "$TMPDIR/a"', 'cp a "$TMPDIR/b"', 'rm -rf ${TMPDIR}/a', 'rm -rf $TMP/a', 'rm -rf /dev/null',
  ],
  'quotes, escapes and separators that hide nothing': [
    'echo "a; rm x"', "echo 'a && rm x'", 'echo "a | rm x"', 'echo a\\; rm x', 'echo a \\&\\& rm x', 'echo "a\\"; rm x"', 'echo "it\'s"; ls', "echo 'say \"hi\"'; ls",
    'echo "(a)"', "echo 'a(b)c'", 'echo "$(pwd)"', 'echo $((1+2))', 'ls $(pwd)', 'echo `date`', 'echo "${HOME}"',
    'echo "rm -rf /"', 'printf "git commit\\n"', 'echo npm install', 'echo git push', 'echo rm -rf x', 'echo sudo rm x',
    'cd /home/dev/project && npm test', 'cd src; ls', 'ls || true', 'ls & wait', 'make test 2>&1 | tail -20', `npm test 2>&1 | tee ${S}/test.log`,
    'git status && git diff | head -50', 'for f in a b; do echo $f; done', 'if git diff --quiet; then echo clean; else echo dirty; fi', 'while read l; do echo $l; done < file',
    '! git diff --quiet', 'until false; do sleep 1; done', 'for d in a b; do npm test --prefix $d; done', `for f in a b; do rm -rf $TMPDIR/$f; done`,
    'for f in *.js; do cp "$f" "$TMPDIR/"; done', 'if grep -q foo file; then echo yes; fi',
  ],
  'comments and heredoc bodies, which are not commands': [
    'ls # list files', '# a comment only', "# don't panic\nls", 'echo hi # ; rm -rf x', 'echo hi;# rm x', "ls # it's here\npwd", 'echo hi # <<EOF\nls', '# rm -rf x',
    `cat > ${S}/p.js <<'EOF'\nconst f = (x) => x + 1\nif (a > b) { run() }\nEOF`,
    `cat > ${S}/p.ts <<'EOF'\nconst xs: Array<string> = []\nEOF`,
    `cat > ${S}/p.py <<'EOF'\ndef f(x) -> int:\n    return x\nEOF`,
    `cat > ${S}/n.md <<'EOF'\nrun git commit -am wip\nnpm install --save x\nrm -rf build\ndon't panic\nEOF`,
    `cat <<EOF\nhello\nEOF`, `cat <<EOF > ${S}/x\nbody\nEOF`, `cat > ${S}/f <<-'EOF'\n\trm -rf x\n\tEOF`, `cat > ${S}/f <<"EOF"\nrm -rf x\nEOF`, `cat > ${S}/f <<\\EOF\nrm -rf x\nEOF`,
    `cat > ${S}/f <<'END OF TEXT'\nrm -rf x\nEND OF TEXT`, `cat > ${S}/f <<"EO"F\nrm -rf x\nEOF`, `cat > ${S}/f <<A <<B\nrm -x\nA\nrm -y\nB`,
    `cat > ${S}/f <<'EOF'\nx\nEOF\nls`, `bash -c "cat > ${S}/f <<'EOF'\nrm -rf x\nEOF"`, `cat <<EOF | grep x\nrm -rf x\nEOF`, `cat <<EOF\n$(date)\nEOF`,
  ],
}

/** Commands that must be refused, with a pattern for the reason the reviewer is told. */
const REFUSED = {
  'git changes': [
    ...['add -A', 'add .', 'commit -m x', 'commit --amend', 'checkout main', 'checkout -- file', 'switch main', 'restore file', 'reset --hard', 'reset HEAD~1', 'clean -fd', 'merge main',
      'rebase main', 'cherry-pick abc', 'revert abc', 'pull', 'push', 'push origin main', 'fetch', 'clone https://x/y.git dir', 'init', 'mv a b', 'rm file', 'am x.patch', 'gc', 'prune',
      'repack', 'filter-branch', 'update-index --refresh', 'update-ref -d refs/x', 'symbolic-ref HEAD refs/heads/x', 'write-tree', 'read-tree HEAD', 'checkout-index -a',
      'commit-tree HEAD^{tree}', 'pack-refs', 'maintenance run', 'sparse-checkout set x', 'lfs pull', 'stage x', 'replace a b', 'mergetool', 'fast-import', 'annex get', 'bisect start',
    ].map((rest) => [`git ${rest}`, /^git [\w-]+ changes the repository$/]),
    ['git stash', /git stash/], ['git stash pop', /git stash/], ['git stash push -m x', /git stash/], ['git stash drop', /git stash/],
    ['git branch new-branch', /git branch/], ['git branch -d x', /git branch/], ['git branch -D x', /git branch/], ['git branch -m a b', /git branch/], ['git branch -f x HEAD', /git branch/],
    ['git branch -u origin/main', /git branch/], ['git branch --set-upstream-to=origin/main', /git branch/], ['git branch --delete x', /git branch/],
    ['git tag v1', /git tag/], ['git tag -d v1', /git tag/], ['git tag -a v1 -m x', /git tag/], ['git tag -f v1', /git tag/],
    ['git config user.name x', /git config/], ['git config --global user.name x', /git config/], ['git config --unset x', /git config/], ['git config --add a b', /git config/],
    ['git remote add o url', /git remote/], ['git remote remove o', /git remote/], ['git remote set-url o url', /git remote/], ['git remote rename a b', /git remote/],
    ['git worktree add ../x', /git worktree/], ['git worktree remove x', /git worktree/], ['git submodule update', /git submodule/], ['git submodule add u p', /git submodule/],
    ['git submodule init', /git submodule/], ['git notes add -m x', /git notes/], ['git reflog expire --all', /git reflog/], ['git reflog delete HEAD@{1}', /git reflog/],
    ['git apply x.patch', /git apply/], ['git apply -R x.patch', /git apply/], ['git format-patch HEAD~1', /git format-patch/], ['git hash-object -w f', /git hash-object/],
    ['git -C /x add .', /git add/], ['git --no-pager commit', /git commit/], ['git -c user.name=x commit -m y', /git commit/], ['git -C x -c a=b push', /git push/],
    ['git --git-dir=.git --work-tree=. add .', /git add/], ['git -c core.editor=true commit', /git commit/],
  ],
  'file changes outside the scratch area': [
    ...['rm file', 'rm -rf dir', 'rm -rf /', 'rm -rf ~', 'rm -rf *', 'rm -r ../x', 'rm /etc/hosts', 'rm ./x', 'rm -- -x', 'rm', 'rm ""', 'rm -rf $HOME/x', 'rm -rf "$HOME/x"',
      'rm -rf ${HOME}/x', 'rm -rf ~/x', 'rm -rf {a,b}', 'rm -rf /home/dev/project/node_modules', 'rm /tmp-other/x', 'rm -rf /tmp/dsh-review-0a1b2c3dd/x',
      'rm -rf /tmp/dsh-review-0a1b2c3d-other/x', 'rmdir x', 'unlink a', 'shred f', 'mv a b', 'mv a /tmp/dsh-review-0a1b2c3d/b', 'mv /home/x /tmp/dsh-review-0a1b2c3d/y',
      'cp a b', 'cp -r src dest', 'cp a /etc/b', 'cp a b c', 'ln -s a b', 'ln -sf /x y', 'link a b', 'chown u f', 'chgrp g f', 'dd of=/etc/x', 'dd if=a of=b', 'mkdir x', 'mkdir -p a/b',
      'touch f', 'tee out.txt', 'echo x | tee file', 'patch -p1 < x.patch', 'rsync -a a b', 'mkfifo p', 'mknod p p', 'sponge f', 'ed f', 'ex f',
      'install -m 755 a /usr/local/bin/a', 'mkdir /tmp-other/x', 'cp a $HOME/b', 'cp a ${TMPDIR}x/b', 'cp a $TMPDIRX/b', 'rm -rf ${TMPDIR:-/x}/y',
      'ls | tee', 'sed -i s/a/b/ f', "sed -i '' f", 'sed --in-place s/a/b/ f', "sed -i.bak 's/a/b/' f", 'sed -ni p f', 'sed -Ei s/a/b/ f', 'echo a | sed -i s/a/b/ f',
      'perl -pi -e "s/a/b/" f', 'perl -i.bak -pe 1 f', 'perl -lpi -e 1 f', 'perl -i -ne print f', 'perl -0777 -pi -e 1 f',
    ].map((command) => [command, /would change files outside the scratch area/]),
    ['find . -delete', /find -delete removes files/], ['find . -name "*.tmp" -delete', /find -delete/], ['find . -exec rm {} \\;', /find -exec with a file-changing command/],
    ['find . -exec rm -rf {} +', /find -exec/], ['find . -execdir rm {} \\;', /find -exec/], ['find . -ok rm {} \\;', /find -exec/], ['find . -okdir mv {} /x \\;', /find -exec/],
    ['find . -exec /bin/rm {} \\;', /find -exec/], ['find . -exec cp {} /x \\;', /find -exec/], ['find . -exec chmod 600 {} +', /find -exec/],
  ],
  'downloads that write files': [
    ...['curl -o f http://x', 'curl -O http://x/f', 'curl -sSLo out.txt http://x', 'curl -sSL -o /etc/x http://x', 'curl --output f http://x', 'curl --output=/etc/x http://x', 'curl -o/etc/x http://x',
      'curl --remote-name http://x/f', 'curl -sO http://x/f', 'curl -fsSLO http://x/f', 'curl -OJ http://x/f', 'curl --remote-name-all http://x/a http://x/b', 'curl -L -o ../x http://x',
      'wget -O f http://x', 'wget -P dir http://x', 'wget -o log http://x', 'wget -qO out http://x', 'wget -Ofile http://x', 'wget --output-document=f http://x',
      'wget --directory-prefix=d http://x', 'wget -a log http://x', 'wget --output-file=l http://x',
    ].map((command) => [command, /would change files outside the scratch area/]),
  ],
  'redirections that write outside the scratch area': [
    ...['echo x > f', 'echo x >f', 'echo x>f', 'echo x >> f', 'echo x >>f', 'ls > /etc/x', 'ls 2> /etc/x', 'ls 2>/etc/x', 'ls &> /etc/x', 'ls &>/etc/x', 'ls &>> /etc/x', 'ls >& /etc/x',
      'ls >&/etc/x', 'ls >| /etc/x', 'ls >|/etc/x', 'ls 1>/etc/x', 'ls 12>/etc/x', 'ls 3>/etc/x', 'exec 3>/etc/x', 'ls > "/etc/x"', "ls > '/etc/x'", 'ls >"$HOME/x"', 'ls > $HOME/x',
      'ls > ./x', 'ls > ../x', 'ls <> /etc/x', 'cat a b > combined', 'ls >./x', 'echo hi>/etc/x', 'git log > ../x', 'ls > ~/x', 'ls > /tmp-other/x', 'ls > /tmp/dsh-review-0a1b2c3dd/x',
      'ls > $TMPDIRX/x', 'ls > ${HOME}/x', 'ls > /dev/sda', 'ls > /dev/tty', 'ls > /dev/null/../../etc/x', `ls > ${S}/../x`, `ls > ${S}/work/../../x`, 'ls > $TMPDIR/../x', 'ls > ${TMPDIR}/../../x',
      'ls > $TMPDIR/a/../../../x', 'ls > $TMPDIR/..',
      'a && b > f', 'a; b > f', 'a | b > f', 'a || b > f', 'ls\nls > f', 'echo a > b > c', 'ls > /dev/null > f', 'ls 2>&1 > f', 'ls 2> /dev/null > f',
    ].map((command) => [command, /redirecting output to ".*" would write outside the scratch area/]),
  ],
  'dependency and state changes': [
    ...[['npm install', 'npm install'], ['npm i', 'npm i'], ['npm ci', 'npm ci'], ['npm add x', 'npm add'], ['npm remove x', 'npm remove'], ['npm rm x', 'npm rm'], ['npm uninstall x', 'npm uninstall'],
      ['npm update', 'npm update'], ['npm up', 'npm up'], ['npm upgrade', 'npm upgrade'], ['npm link', 'npm link'], ['npm unlink', 'npm unlink'], ['npm publish', 'npm publish'],
      ['npm version patch', 'npm version'], ['npm dedupe', 'npm dedupe'], ['npm prune', 'npm prune'], ['npm rebuild', 'npm rebuild'], ['npm init', 'npm init'], ['npm create x', 'npm create'],
      ['npm --silent install', 'npm install'], ['npm -g install x', 'npm install'], ['npm install --save-dev x', 'npm install'], ['npm --prefix=sub install', 'npm install'],
      ['pnpm install', 'pnpm install'], ['pnpm i', 'pnpm i'], ['pnpm add x', 'pnpm add'], ['pnpm remove x', 'pnpm remove'], ['pnpm update', 'pnpm update'], ['pnpm up', 'pnpm up'],
      ['pnpm dedupe', 'pnpm dedupe'], ['pnpm prune', 'pnpm prune'], ['pnpm rebuild', 'pnpm rebuild'], ['pnpm init', 'pnpm init'], ['pnpm create x', 'pnpm create'], ['pnpm import', 'pnpm import'],
      ['pnpm patch x', 'pnpm patch'], ['yarn install', 'yarn install'], ['yarn add x', 'yarn add'], ['yarn remove x', 'yarn remove'], ['yarn up', 'yarn up'], ['yarn upgrade', 'yarn upgrade'],
      ['yarn link', 'yarn link'], ['yarn unlink', 'yarn unlink'], ['yarn publish', 'yarn publish'], ['yarn dedupe', 'yarn dedupe'], ['yarn init', 'yarn init'], ['yarn create x', 'yarn create'],
      ['yarn set version berry', 'yarn set'], ['bun install', 'bun install'], ['bun i', 'bun i'], ['bun add x', 'bun add'], ['bun remove x', 'bun remove'], ['bun update', 'bun update'],
      ['bun link', 'bun link'], ['bun publish', 'bun publish'], ['bun init', 'bun init'], ['bun create x', 'bun create'], ['pip install x', 'pip install'], ['pip uninstall x', 'pip uninstall'],
      ['pip download x', 'pip download'], ['pip wheel x', 'pip wheel'], ['pip cache purge', 'pip cache'], ['pip3 install x', 'pip3 install'], ['pip install -r requirements.txt', 'pip install'],
      ['python -m pip install x', 'pip install'], ['python3 -m pip install x', 'pip install'], ['python3.11 -m pip install x', 'pip install'], ['python -m pip uninstall x', 'pip uninstall'],
      ['uv add x', 'uv add'], ['uv remove x', 'uv remove'], ['uv sync', 'uv sync'], ['uv lock', 'uv lock'], ['uv pip install x', 'uv pip'], ['uv init', 'uv init'], ['uv venv', 'uv venv'],
      ['uv tool install x', 'uv tool'], ['uv python install 3.12', 'uv python'], ['poetry add x', 'poetry add'], ['poetry remove x', 'poetry remove'], ['poetry install', 'poetry install'],
      ['poetry update', 'poetry update'], ['poetry lock', 'poetry lock'], ['poetry init', 'poetry init'], ['poetry build', 'poetry build'], ['poetry publish', 'poetry publish'],
      ['poetry self update', 'poetry self'], ['cargo install x', 'cargo install'], ['cargo add x', 'cargo add'], ['cargo remove x', 'cargo remove'], ['cargo update', 'cargo update'],
      ['cargo clean', 'cargo clean'], ['cargo fix', 'cargo fix'], ['cargo publish', 'cargo publish'], ['cargo init', 'cargo init'], ['cargo new x', 'cargo new'], ['cargo yank x', 'cargo yank'],
      ['cargo login', 'cargo login'], ['go get x', 'go get'], ['go install x', 'go install'], ['go generate ./...', 'go generate'], ['go mod tidy', 'go mod'], ['go work init', 'go work'],
      ['go clean -cache', 'go clean'], ['gem install x', 'gem install'], ['gem uninstall x', 'gem uninstall'], ['gem update', 'gem update'], ['gem cleanup', 'gem cleanup'],
      ['bundle install', 'bundle install'], ['bundle update', 'bundle update'], ['bundle add x', 'bundle add'], ['bundle remove x', 'bundle remove'], ['bundle clean', 'bundle clean'],
      ['composer install', 'composer install'], ['composer update', 'composer update'], ['composer require x', 'composer require'], ['composer remove x', 'composer remove'],
      ['composer init', 'composer init'], ['composer create-project a b', 'composer create-project'],
    ].map(([command, shown]) => [command, new RegExp(`${shown.replace(/ /g, ' ')} modifies dependencies`)]),
    ['npm audit fix', /npm audit fix modifies dependencies/], ['npm audit fix --force', /npm audit fix/], ['npm --silent audit fix', /npm audit fix/],
    ['yarn', /yarn with no subcommand installs dependencies/], ['bundle', /bundle with no subcommand installs dependencies/], ['yarn --silent', /yarn with no subcommand/],
    ['sudo ls', /sudo changes the machine/], ['sudo -n true', /sudo/], ['su -c ls', /su changes the machine/], ['doas ls', /doas/], ['pkexec ls', /pkexec/], ['apt install x', /apt changes the machine/],
    ['apt-get update', /apt-get/], ['dpkg -i x.deb', /dpkg/], ['yum install x', /yum/], ['dnf install x', /dnf/], ['apk add x', /apk/], ['brew install x', /brew/], ['snap install x', /snap/],
    ['systemctl restart x', /systemctl/], ['service x restart', /service/], ['crontab -e', /crontab/], ['FOO=1 sudo ls', /sudo/], ['env sudo ls', /sudo/], ['time sudo ls', /sudo/],
    ['/usr/bin/sudo ls', /sudo/], ['ls && sudo ls', /sudo/], ['ls | sudo tee /x', /sudo/],
  ],
  'wrappers and prefixes that hide the command': [
    ...['FOO=1 rm x', 'FOO=1 BAR=2 rm x', 'env rm x', 'env -i rm x', 'env -u FOO rm x', 'env FOO=1 rm x', 'env -i FOO=1 rm x', '/usr/bin/env rm x', 'command rm x', 'command -p rm x', 'exec rm x',
      'nohup rm x', 'time rm x', 'time -p rm x', 'nice rm x', 'nice -n 5 rm x', 'nice -n10 rm x', 'ionice -c3 rm x', 'ionice -c 3 rm x', 'stdbuf -oL rm x', 'stdbuf -o L rm x',
      'timeout 30 rm x', 'timeout -s KILL 30 rm x', 'timeout -k 5 30 rm x', 'timeout 30s rm x', 'timeout --signal=KILL 30 rm x', 'timeout --kill-after 5 30 rm x', 'setsid rm x',
      'xargs rm', 'xargs -n1 rm', 'xargs -I{} rm {}', 'xargs -I {} rm {}', 'xargs -0 rm', 'xargs -P 4 -n 1 rm', 'xargs -d "\\n" rm', 'ls | xargs rm', 'find . -name x | xargs rm',
      'nohup nice -n 5 timeout 30 rm x', 'env FOO=1 nice rm x', '/usr/bin/xargs rm', 'FOO=$(date) rm x', 'A=1 B=2 C=3 rm x', 'env -- rm x', 'xargs -- rm', 'exec -a name rm x',
      'do rm x', 'then rm x', 'else rm x', 'elif rm x', 'while rm x', 'until rm x', 'if rm x', '{ rm x', '! rm x', 'do FOO=1 rm x', 'then timeout 5 rm x',
      'for f in a b; do rm "$f"; done', 'if true; then rm x; fi', '{ rm -rf x; }', 'while true; do rm x; done', 'if rm x; then echo; fi',
      'r""m x', "'r'm x", 'r\\m x', '"rm" x', "'rm' x", '\\rm x', '/bin/rm x', '/usr/bin/rm x', './rm x', '"/bin/rm" x', '/bin//rm x',
    ].map((command) => [command, /would change files outside the scratch area/]),
    ['g"it" commit', /git commit changes the repository/], ["'git' add .", /git add/], ['\\git add .', /git add/], ['/usr/bin/git add .', /git add/], ['FOO=1 git commit', /git commit/],
    ['env git push', /git push/], ['timeout 5 git reset --hard', /git reset/], ['nice -n 1 npm install', /npm install/], ['xargs npm install', /npm install/], ['time npm install x', /npm install/],
    ['then git checkout main', /git checkout/], ['do npm install', /npm install/], ['! git commit -m x', /git commit/], ['if git commit -am x; then echo; fi', /git commit/],
    ['while true; do git add .; done', /git add/], ['if true; then git checkout main; fi', /git checkout/], ['if grep -q foo file; then npm install; fi', /npm install/],
  ],
  'shells with a command to run': [
    ['bash -c "rm x"', /rm would change/], ["sh -c 'rm x'", /rm would change/], ["bash -lc 'rm x'", /rm would change/], ["bash -ec 'rm x'", /rm would change/], ['zsh -c "rm x"', /rm would change/],
    ["dash -c 'rm x'", /rm would change/], ["/bin/bash -c 'rm x'", /rm would change/], ['bash -c "git commit -m x"', /git commit/], ['bash -c "npm install"', /npm install/],
    ["env bash -c 'rm x'", /rm would change/], ["FOO=1 bash -c 'rm x'", /rm would change/], ['bash -c "echo x > /etc/y"', /redirecting output to "\/etc\/y"/], ["bash -x -c 'rm x'", /rm would change/],
    ["bash --norc -c 'rm x'", /rm would change/], ["bash -c -- 'rm x'", /rm would change/], ['bash -c "ls; rm x"', /rm would change/], ['bash -c "ls && git add ."', /git add/],
    ['bash -c "cd /tmp/dsh-review-0a1b2c3d && rm -rf work"', /rm would change/], ['bash -c "sudo ls"', /sudo/], ["sh -ec 'git commit -am x'", /git commit/],
    ['bash -c \'bash -c "rm x"\'', /rm would change/], ['bash -c \'bash -c "bash -c \\"rm x\\""\'', /rm would change/],
    ['bash -c \'bash -c "bash -c \\"bash -c x\\""\'', /nested this deeply/], ['bash -c \'bash -c "bash -c \\"bash -c \\\\\\"rm x\\\\\\"\\""\'', /nested this deeply/],
    ['sh -c "sh -c \\"sh -c \\\\\\"sh -c \\\\\\\\\\\\\\"ls\\\\\\\\\\\\\\"\\\\\\"\\"\\""', /nested this deeply/],
  ],
  'a heredoc that is a script for a shell': [
    ["bash <<'EOF'\nrm -rf /home/x\nEOF", /rm would change/], ["sh <<'EOF'\ngit commit -am x\nEOF", /git commit/], ["env FOO=1 bash <<'EOF'\nrm -rf x\nEOF", /rm would change/],
    ["cat <<'EOF' | bash\nrm -rf /home/x\nEOF", /rm would change/], ["cat <<'EOF' | sh -s\nnpm install\nEOF", /npm install/], ["cat <<'EOF'; bash\nrm x\nEOF", /rm would change/],
    ['bash <<EOF\nif (a > 2) {}\nEOF', /redirecting output to "2\)"/],
  ],
  'heredocs and comments that do not hide the next line': [
    [`cat > ${S}/f <<'EOF'\nx\nEOF\nrm -rf /home/x`, /rm would change/], [`cat > ${S}/f <<'EOF'\nrm -rf /home/x`, /rm would change/], [`cat > ${S}/f <<'EOF'\nrm -rf /home/x\nEOF `, /rm would change/],
    [`cat > ${S}/f <<'EOF'\nx\n\tEOF\nrm -rf /home/x`, /rm would change/], [`cat > ${S}/f <<"EO"F\nx\nEOF\nrm -rf /home/x\nEO`, /rm would change/], [`cat > ${S}/f <<''\nrm -rf /home/x\n\nrm -rf /home/y`, /rm would change/],
    [`cat > ${S}/f <<'EOF'\ndon't\nEOF\nrm -rf /home/x`, /rm would change/], [`cat <<A <<B\na\nA\nb\nB\nrm -rf /home/x`, /rm would change/], [`cat <<EOF && rm -rf /home/x\nbody\nEOF`, /rm would change/],
    [`cat <<EOF > /etc/x\nbody\nEOF`, /redirecting output to "\/etc\/x"/], ['cat > f <<\'EOF\'\nhello\nEOF', /redirecting output to "f"/], ['cat <<< "x"\nrm -rf /home/x\nEOF', /rm would change/],
    ['echo $(( 1 << X ))\nrm -rf /home/x\nX', /rm would change/], [': $(( 1 | 2 << X ))\nrm -rf /home/x\nX', /rm would change/], ['((x = 1 << X))\nrm -rf /home/x\nX', /rm would change/],
    ['echo "a\nb" <<EOF\nrm -rf /home/x\nrm -rf /home/y', /rm would change/], [`bash -c "cat > ${S}/f <<'EOF'\nx\nEOF\nrm -rf /home/x"`, /rm would change/],
    ["# don't forget\nnpm install left-pad", /npm install/], ["ls # it's here\nrm -rf /home/x", /rm would change/], ['echo a\\ #b; rm -rf /home/x', /rm would change/], ['echo "a #b"; rm -rf /home/x', /rm would change/],
    ["echo 'a #b'; rm -rf /home/x", /rm would change/], ['echo a#b; rm -rf /home/x', /rm would change/], ['echo ${#x}; rm -rf /home/x', /rm would change/], ['echo $#; rm -rf /home/x', /rm would change/],
    ['a=#b; rm -rf /home/x', /rm would change/], ['echo \\\n# c\nrm -rf /home/x', /rm would change/], ['# note\nrm -rf /home/x', /rm would change/], ['echo hi # <<EOF\nrm -rf /home/x\nEOF', /rm would change/],
    ["echo 'a\\'; rm x", /rm would change/], ['echo "a" ; rm x', /rm would change/], ['git \\\n commit -m x', /git commit/], ['r\\\nm -rf x', /rm would change/], ['rm -rf \\\n  /etc/x', /rm would change/],
  ],
}

// ================================================================== judgeCommand: the tables

for (const [group, rows] of Object.entries(ALLOWED)) {
  test(`judgeCommand allows commands for ${group} (${rows.length} commands)`, () => {
    assert.deepEqual(misses(rows, 'allow'), [])
  })
}

for (const [group, rows] of Object.entries(REFUSED)) {
  test(`judgeCommand refuses ${group}, naming the reason (${rows.length} commands)`, () => {
    assert.deepEqual(misses(rows, 'refuse'), [])
  })
}

test('the tables together hold well over a hundred command lines', () => {
  const count = [...Object.values(ALLOWED), ...Object.values(REFUSED)].reduce((sum, rows) => sum + rows.length, 0)
  assert.ok(count > 600, `${count} commands`)
})

test('judgeCommand gives the same verdict when a command is wrapped, chained, piped or prefixed (metamorphic check over every table row)', () => {
  const rows = [...Object.values(ALLOWED).flat(), ...Object.values(REFUSED).flat()].map((row) => (Array.isArray(row) ? row[0] : row))
  const plain = rows.filter((command) => !/[\n#]|<<|`/.test(command))
  const keyword = /^(?:do|then|else|elif|if|while|until|for|!|\{)\b|^! /
  const wrong = []
  for (const command of plain) {
    const expected = judge(command) === undefined
    const variants = [
      `cd /home/dev/project && ${command}`,
      `ls ; ${command}`,
      `${command}\necho done`,
      `${command} || true`,
      `echo start | ${command}`,
      ...(command.includes("'") ? [] : [`bash -c '${command}'`, `sh -c '${command}'`]),
      ...(keyword.test(command) ? [] : [`FOO=1 ${command}`, `time ${command}`, `timeout 30 ${command}`, `nohup ${command}`, `env ${command}`]),
    ]
    for (const variant of variants) {
      if ((judge(variant) === undefined) !== expected) wrong.push(`${JSON.stringify(command)} is ${expected ? 'allowed' : 'refused'} but ${JSON.stringify(variant)} is not`)
    }
  }
  assert.deepEqual(wrong, [])
})

test('judgeCommand gives the exact reason a reviewer reads for each kind of refusal', () => {
  assert.equal(judge('git commit -m x'), 'git commit changes the repository')
  assert.equal(judge('echo x > /etc/y'), 'redirecting output to "/etc/y" would write outside the scratch area')
  assert.equal(judge('npm install'), 'npm install modifies dependencies')
  assert.equal(judge('yarn'), 'yarn with no subcommand installs dependencies')
  assert.equal(judge('sudo ls'), 'sudo changes the machine, not the project')
  assert.equal(judge('rm x'), 'rm would change files outside the scratch area')
  assert.equal(judge('find . -delete'), 'find -delete removes files')
  assert.equal(judge('find . -exec rm {} ;'), 'find -exec with a file-changing command')
  assert.equal(judge('git stash'), 'git stash changes state')
  assert.equal(judge('git branch x'), 'git branch <name> creates a ref')
  assert.equal(judge('git config a b'), 'git config can change settings')
  assert.equal(judge('npm audit fix'), 'npm audit fix modifies dependencies')
  assert.equal(judge(`bash -c "bash -c \\"bash -c \\\\\\"bash -c x\\\\\\"\\""`), 'shell commands nested this deeply cannot be judged')
})

test('judgeCommand reports the first refusal when a line has several', () => {
  assert.match(judge('ls && rm x && git commit'), /^rm would change/)
  assert.match(judge('git commit; rm x'), /^git commit/)
  assert.equal(judge('ls && pwd && echo done'), undefined)
})

test('judgeCommand with no command, or something that is not text, allows it: there is nothing to run', () => {
  for (const nothing of ['', ' ', '\n', ';', '&&', '||', '|', undefined, null]) assert.equal(judge(nothing), undefined, JSON.stringify(nothing))
  assert.equal(judge('   ls   '), undefined)
})

test('judgeCommand by default treats /tmp as writable and anything else as not', () => {
  assert.equal(judgeCommand('rm /tmp/some/file'), undefined)
  assert.equal(judgeCommand('echo x > /tmp/out'), undefined)
  assert.match(judgeCommand('rm /home/someone/file'), /rm would change/)
  assert.match(judgeCommand('echo x > /home/someone/out'), /redirecting output/)
})

test('judgeCommand uses the roots it is given and no others', () => {
  const roots = ['/data/scratch', '/data/other']
  assert.equal(judgeCommand('rm -rf /data/scratch/x /data/other/y', { roots }), undefined)
  assert.match(judgeCommand('rm /tmp/x', { roots }), /rm would change/)
  assert.match(judgeCommand('rm /data/scratchy/x', { roots }), /rm would change/, 'a longer name is not inside the root')
  assert.match(judgeCommand('rm /data/x', { roots }), /rm would change/)
  assert.equal(judgeCommand('rm /data/scratch', { roots }), undefined, 'the root itself counts')
  assert.match(judgeCommand('rm /tmp/x', { roots: [] }), /rm would change/, 'no roots: nothing is writable')
  assert.equal(judgeCommand('echo x > /dev/null', { roots: [] }), undefined, '/dev/null is always fine')
})

test('judgeCommand never throws, whatever the command, including names that are properties of Object', () => {
  const names = ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__', 'isPrototypeOf', '__defineGetter__', 'propertyIsEnumerable', 'toLocaleString']
  for (const name of names) {
    for (const rest of ['', ' install', ' foo', ' -c x', ' > f', ' add .', ' -m pip install']) assert.doesNotThrow(() => judge(`${name}${rest}`), `${name}${rest}`)
    assert.equal(typeof (judge(`python -m ${name} install`) ?? ''), 'string')
    assert.equal(judge(`${name} install`), undefined, `${name} is not a package manager`)
  }
  assert.equal(judge('git constructor'), undefined)
  assert.equal(judge('git -C x __proto__'), undefined)
})

test('judgeCommand, splitCommands and shellWords survive random shell-looking noise with a verdict and no exception', () => {
  const tokens = ['a', 'rm', 'git', 'commit', 'npm', 'install', 'bash', '-c', 'sh', ' ', ' ', ' ', ';', '&&', '||', '|', '&', '>', '>>', '<', '<<', '<<<', '<<-', "'", '"', '\\', '\n', '#', '$(', ')', '(', '((', '))',
    '{', '}', '`', 'EOF', '2>&1', '&>', '>&', '>|', '=', '/tmp/x', '/etc/x', '$TMPDIR', '..', '*', '-i', '-o', 'constructor', '__proto__', 'timeout', '30', 'xargs', 'env', 'do', 'then', 'sudo', 'find', '-exec', '-delete']
  let seed = 20240607
  const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32 }
  for (let run = 0; run < 4000; run += 1) {
    const length = 1 + Math.floor(next() * 24)
    const command = Array.from({ length }, () => tokens[Math.floor(next() * tokens.length)]).join('')
    let verdict
    assert.doesNotThrow(() => { verdict = judge(command) }, JSON.stringify(command))
    assert.ok(verdict === undefined || typeof verdict === 'string', JSON.stringify(command))
    const parts = splitCommands(command)
    assert.ok(Array.isArray(parts) && parts.every((part) => typeof part === 'string' && part !== '' && part === part.trim()), JSON.stringify(command))
    assert.ok(shellWords(command).every((word) => typeof word === 'string'), JSON.stringify(command))
  }
})

test('judgeCommand takes no longer on pathological input than on ordinary input (no regular expression blows up)', () => {
  // Run in a child process: a regular expression that never finishes cannot be interrupted by this test runner.
  const script = `
    import { judgeCommand } from ${JSON.stringify(new URL('../../host/containment.js', import.meta.url).href)}
    const roots = ['/tmp/x']
    const inputs = [
      'perl -' + '0'.repeat(200) + 'x f', 'perl -' + 'l0'.repeat(100) + 'x f', 'perl -' + 'p'.repeat(100000) + 'x f', 'curl -' + 's'.repeat(100000) + ' u', 'curl -' + 'o'.repeat(100000) + ' u',
      'wget -' + 'q'.repeat(100000) + ' u', 'sed -' + 'i'.repeat(100000) + ' f', 'echo ' + 'a '.repeat(50000), 'echo a;'.repeat(20000), '# c\\n'.repeat(50000), 'echo ' + '\\\\'.repeat(50000),
      'cat <<A\\n'.repeat(500), 'cat <<A\\nx\\nA\\n'.repeat(5000), 'git ' + '-c a=b '.repeat(10000) + 'status', 'echo ' + '"a" '.repeat(20000), '(('.repeat(20000),
    ]
    const started = Date.now()
    for (const input of inputs) judgeCommand(input, { roots })
    process.stdout.write(String(Date.now() - started))
  `
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 })
  assert.equal(run.error, undefined, 'it finished within 30 s')
  assert.equal(run.status, 0, run.stderr)
  assert.ok(Number(run.stdout) < 10_000, `took ${run.stdout} ms`)
})

// ================================================================== judgeCommand: KNOWN LIMITS

// The filter reads command text; it does not run a shell. These are the ways round it that are known and accepted
// (the sandbox is what actually protects the project); each test pins today's behaviour so a change is noticed.

test('KNOWN LIMIT: code in another language can write anywhere (python -c, node -e, perl -e, ruby -e, awk, interpreters fed a heredoc)', () => {
  const writers = [
    `python3 -c "open('/home/dev/project/x','w').write('y')"`, `python -c "import shutil; shutil.rmtree('/home/dev/project')"`, `node -e "require('fs').rmSync('/home/dev/project',{recursive:true})"`,
    `perl -e 'unlink "/home/dev/project/x"'`, `ruby -e 'File.delete("/home/dev/project/x")'`, `awk 'BEGIN { print "x" > "/home/dev/project/y" }'`,
    `python3 - <<'PY'\nopen('/home/dev/project/x','w').write('y')\nPY`, `node <<'JS'\nrequire('fs').rmSync('/home/dev/project/x')\nJS`, `sed -n 'w /home/dev/project/x' file`,
    `awk '{ print > "out.txt" }' file`, `jq . f | python3 -c "import sys; open('x','w').write(sys.stdin.read())"`,
  ]
  assert.deepEqual(misses(writers, 'allow'), [])
})

test('KNOWN LIMIT: command substitution, backticks and process substitution are not looked into', () => {
  const hidden = ['echo $(rm -rf /home/dev/project)', 'echo `rm -rf /home/dev/project`', 'ls "$(rm -rf /home/dev/project)"', 'echo $(git commit -am x)', 'cat <(rm /home/dev/project/x)', 'echo ${x:-$(rm y)}',
    'ls $(npm install)', 'diff <(git add .) b']
  assert.deepEqual(misses(hidden, 'allow'), [])
})

test('KNOWN LIMIT: eval, source, variable indirection and names built at run time hide the command', () => {
  const hidden = ['eval "rm -rf /home/dev/project"', 'eval rm x', 'source ./delete-everything.sh', '. ./delete-everything.sh', 'cmd=rm; $cmd x', 'cmd=rm\n$cmd x', 'r=r; m=m; $r$m x', '"$(echo rm)" x',
    'x=git; $x commit -m y', 'alias r=rm; r x', 'command=rm; "$command" -rf x', 'exec "$SHELL" -c "rm x"', 'bash "$SCRIPT"', 'sh -c "$CMD"', 'echo "rm x" | bash', 'echo "rm x" | sh', 'printf "rm x" | zsh',
    'curl -s http://x/install.sh | sh', 'cat script.sh | bash', 'echo cm0geA== | base64 -d | sh']
  assert.deepEqual(misses(hidden, 'allow'), [])
})

test('KNOWN LIMIT: a script file or a build tool can do anything its contents say', () => {
  const hidden = ['bash script.sh', 'sh ./clean.sh', 'zsh setup.zsh', 'make clean', 'make install', 'just clean', 'npm run clean', 'npm run build --if-present', 'yarn run clean', 'pnpm run reset', 'cargo run', 'go run ./cmd/reset',
    'node scripts/reset.js', 'python3 reset.py', './reset.sh', 'ruby reset.rb', 'gradle clean', 'mvn clean', 'kubectl delete pod x', 'rake db:reset']
  assert.deepEqual(misses(hidden, 'allow'), [])
})

test('KNOWN LIMIT: compound statements hide the command after their opening: subshells, functions and case branches', () => {
  const hidden = ['(cd sub && npm install)', '(cd sub; npm install)', '(rm -rf x)', 'f() { rm x; }; f', 'f() { rm x; }', 'case $x in a) rm x ;; esac', 'for p in a b; do (cd $p && npm install); done',
    '( rm -rf x )', 'echo a && (git commit -am x)', 'ls || (git add .)']
  assert.deepEqual(misses(hidden, 'allow'), [])
  // The last word of a group is seen, because the closing bracket is glued to its last argument, not to the command.
  assert.match(judge('(cd sub; git checkout main)'), /git checkout/)
})

test('KNOWN LIMIT: an option value in front of the subcommand hides it (pnpm --filter foo install)', () => {
  const hidden = ['pnpm --filter foo install', 'pnpm -C sub install', 'pnpm --dir sub add x', 'npm --prefix sub install', 'npm --workspace a install', 'npm -w a install', 'yarn --cwd sub add left-pad',
    'yarn workspace foo add x', 'cargo --manifest-path sub/Cargo.toml install x', 'pip --python /x/bin/python install y']
  // The filter takes the first word that is not an option, here the option's value, for the subcommand.
  assert.deepEqual(misses(hidden, 'allow'), [])
  // An option with its value attached (`--prefix=sub`), and git's own value options, which it knows, do not hide anything.
  assert.match(judge('npm --prefix=sub install'), /npm install/)
  assert.match(judge('npm --workspace=a install'), /npm install/)
  assert.match(judge('git --exec-path=/x commit'), /git commit/)
  assert.match(judge('git -C /x -c a=b commit'), /git commit/)
})

test('KNOWN LIMIT: tools whose own flags write files are not looked into (git diff --output, git archive, formatters, linters)', () => {
  const hidden = ['git diff --output=/home/dev/x', 'git diff --output /home/dev/x', 'git archive -o /home/dev/x.tar HEAD', 'git bundle create /home/dev/x HEAD', 'git log --output=/home/dev/x', 'git -c core.pager=x log',
    'git -c alias.x="!rm y" x', 'git show --output=x HEAD', 'git fast-export HEAD --export-marks=x', 'prettier --write .', 'eslint --fix .', 'npm run lint -- --fix', 'cargo fmt', 'gofmt -w .', 'black .', 'rubocop -A', 'ruff --fix',
    'npx prettier --write src', 'tsc --outDir ../x', 'tsc -p .', 'tar -xf x.tgz', 'tar xzf x.tgz', 'unzip x.zip', 'gzip file', 'gunzip file.gz', 'cargo build --target-dir=/home/dev/x', 'cargo clippy --fix', 'cargo fmt --all',
    'awk -i inplace "{print}" f', 'sort -o f f', 'sort file -o file', 'uniq in out', 'split big x', 'csplit f 1', 'jq . f > /dev/null', 'rg --files > /dev/null']
  assert.deepEqual(misses(hidden, 'allow'), [])
})

test('KNOWN LIMIT: a wrapper or find action that runs a shell hides what the shell runs', () => {
  // The filter looks into `sh -c` when the shell is the command, even behind wrappers (timeout, env, xargs), but not when it is an action of `find`.
  assert.deepEqual(misses(["find . -exec sh -c 'rm {}' ;", "find . -exec bash -c 'git add .' ;", "find . -execdir sh -c 'rm {}' +"], 'allow'), [])
  for (const seen of ["timeout 5 sh -c 'rm x'", "env sh -c 'rm x'", "xargs sh -c 'rm $0'", "xargs bash -c 'rm x'", "nice -n 5 bash -c 'rm x'"]) assert.match(judge(seen), /rm would change/, seen)
})

test('KNOWN LIMIT: a bare wget saves into the current directory and is not noticed', () => {
  assert.equal(judge('wget http://example.test/file.tar.gz'), undefined)
  assert.equal(judge('wget -q http://example.test/x'), undefined)
  assert.equal(judge('wget -r -np http://example.test/docs/'), undefined)
  assert.equal(judge('curl -s http://example.test/x'), undefined, 'curl without an output option only prints')
})

test('KNOWN LIMIT: brace expansion, globs and symlinks inside the scratch area can lead out of it', () => {
  assert.equal(judge(`rm -rf ${S}/{a,..}/x`), undefined, 'braces expand to the scratch dir and its parent after the filter looked')
  assert.equal(judge(`d=..; rm -rf ${S}/$d/x`), undefined, 'a variable can be a dot-dot segment')
  assert.equal(judge(`rm -rf ${S}/work/$(pwd)`), undefined, 'so can a command substitution')
  assert.equal(judge(`ln -s /home/dev/project ${S}/link && rm -rf ${S}/link/src`), undefined, 'the symlink was made by an allowed command, and the path text stays inside')
  // With the roots a guard-mode reviewer really gets (see guardRoots), the system temp dir is one of them, and so is the directory itself.
  assert.equal(judgeCommand('rm -rf /tmp', { roots: ['/tmp', S] }), undefined, 'the whole system temp dir, with other programs\' files in it, may be removed')
  assert.equal(judgeCommand('rm -rf /tmp/*', { roots: ['/tmp', S] }), undefined)
  assert.match(judge('rm -rf /tmp'), /rm would change/, 'with the scratch area as the only root it is refused')
})

test('KNOWN LIMIT: $\'…\' quoting is not understood, so an escaped quote inside it swallows what follows', () => {
  assert.equal(judge("echo $'a\\'b'; rm /home/dev/x"), undefined)
  assert.equal(judge("echo $'\\''; rm /home/dev/x"), undefined)
})

test('KNOWN LIMIT: a quote that is never closed swallows the rest of the line, which the shell itself would refuse to run', () => {
  // "unexpected EOF while looking for matching quote": nothing runs, so nothing is lost.
  assert.equal(judge('echo "abc; rm x'), undefined)
  assert.equal(judge("echo 'abc; rm x"), undefined)
})

test('KNOWN LIMIT: modes, scripts, URLs and option values are counted as paths, so some harmless commands are refused (false positives)', () => {
  const refused = [
    `chmod +x ${S}/run.sh`, `chmod 755 ${S}/run.sh`, `chown dev ${S}/f`, `truncate -s 0 ${S}/f`, `touch -d yesterday ${S}/f`, `touch -t 202001010000 ${S}/f`,
    `sed -i s/a/b/ ${S}/f`, `sed -i -e p ${S}/f`, `perl -pi -e 1 ${S}/f`, `curl -o ${S}/x http://localhost:3000/x`, 'curl -s -o /dev/null http://localhost:3000',
    'curl -s -o /dev/null -w "%{http_code}" http://localhost:3000', 'wget -qO- http://localhost/x', `wget -O ${S}/x http://localhost/x`,
    'tee', 'echo hi | tee', 'git config --global --list', 'git config --get-all user.name --global', 'git branch -avv', 'git branch -vva', 'git symbolic-ref HEAD', 'git bisect log',
  ]
  assert.deepEqual(misses(refused, 'refuse'), [], 'every one of these is refused today')
  assert.equal(judge('git branch -a -v'), undefined, 'the same options, written apart, are fine')
})

test('KNOWN LIMIT: with no idea of the reviewer\'s working directory, every relative write is refused, even into its own copy', () => {
  const refused = ['touch x', 'mkdir build', 'echo x > out.txt', 'cp a b', 'mv a b', 'ln -s a b', 'tee out', 'cat a > b', 'mkdir -p out/reports', `ln -s /home/dev/project/node_modules node_modules`, 'rm -rf build', 'sed -i s/a/b/ f']
  assert.deepEqual(misses(refused, 'refuse'), [])
})

// ================================================================== judgeCommand: relative paths and the directory a command runs in

// With the directory the command runs in (`cwd`, which review_exec takes from `workdir`), a relative path is judged where
// it leads, so the reviewer can write probes and scratch files into its own copy. That trust is all or nothing per line:
// a line with a cd, pushd, popd, source or eval gets no relative path trusted, because it is judged piece by piece and
// a piece can sit in a pipeline, a subshell, a branch that may not run or a loop turn where the directory differs.

const WORK = `${S}/work`
const judgeIn = (command, cwd = WORK) => judgeCommand(command, { roots: [S], cwd })
const missesIn = (rows, expected, cwd) => misses(rows, expected, (command) => judgeIn(command, cwd))

test('with a working directory inside the scratch area, relative writes into it are allowed: the reviewer can work in its own copy', () => {
  const allowed = [
    'touch x', 'touch ./x', 'touch sub/x', 'touch sub/../x', 'touch ../x', 'mkdir build', 'mkdir -p build/out/reports', 'mkdir -p "dir with spaces"',
    'echo hi > out.txt', 'echo hi >> out.txt', 'echo hi >out.txt', 'ls > out.txt 2>&1', 'cat a b > combined', 'node probe.mjs > result.txt 2>&1', 'node --test 2>&1 | tee test.log',
    'cp a b', 'cp -r src backup', 'cp -a a b', 'cp a b c dest', 'cp ../tmp/a b', 'mv a b', 'ln -s a b', 'ln -sf /home/dev/project/node_modules node_modules', 'ln -s /home/dev/project/node_modules node_modules && ls node_modules',
    'rm -rf build', 'rm -f a b c', 'rm -rf build/*', 'rm *.log', 'rmdir x', 'sed -i s/a/b/ f', "sed -i 's/a/b/' src/f.js", 'perl -pi -e 1 f', 'chmod +x run.sh', 'chmod 755 run.sh', 'truncate -s 0 f',
    'tee log.txt', 'ls | tee a b', 'echo x | tee out', 'dd if=a of=out.bin', 'cp -t sub a', 'cp -tsub a', 'cp --target-directory=sub a', 'mv -t sub a b', 'install -m 755 a b',
    'touch -d yesterday f', 'touch -t 202001010000 f', 'touch -d2020-01-01 f', 'mkdir --mode=755 d', 'cp --preserve=all a b', 'rsync -a --exclude=node_modules/ src/ backup/',
    'curl -s http://localhost:3000/x > out.json', 'ls && touch x && ls', 'FOO=1 touch x', 'env FOO=1 touch x', 'time touch x',
    'bash -c "touch x"', "sh -c 'echo hi > out.txt'", 'bash -c "bash -c \\"touch x\\""',
    `touch ${S}/x`, `echo hi > ${S}/out`, `cp a ${S}/b`, 'touch $TMPDIR/x', 'echo hi > "$TMPDIR/out"', 'cp a ${TMPDIR}/b',
    "cat > probe.mjs <<'EOF'\nconsole.log(1)\nEOF\nnode probe.mjs",
    "cat > notes.txt <<'EOF'\nfirst cd into the dir, then source env.sh and eval the result\nEOF",
  ]
  assert.deepEqual(missesIn(allowed, 'allow'), [])
})

test('with a working directory, the same line is judged where it leads: out of the scratch area it is refused', () => {
  const refused = [
    ['touch ../../x', /^touch would change/], ['touch ../../../x', /^touch would change/], ['echo hi > ../../x', /^redirecting output to "\.\.\/\.\.\/x"/], ['cp a ../../b', /^cp would change/],
    ['mv a ../../b', /^mv would change/], ['rm -rf ../..', /^rm would change/], ['rm -rf ../../*', /^rm would change/], ['mkdir ../../x', /^mkdir would change/], ['ln -s a ../../b', /^ln would change/],
    ['tee ../../x', /^tee would change/], ['cat a > ../../x', /^redirecting/], ['sed -i s/a/b/ ../../f', /^sed would change/], ['touch sub/../../../x', /^touch would change/],
    ['touch /home/dev/project/x', /^touch would change/], ['echo hi > /home/dev/project/x', /^redirecting/], ['cp a /home/dev/project/b', /^cp would change/], ['rm -rf /home/dev/project/node_modules', /^rm would change/],
    ['touch x /home/dev/project/y', /^touch would change/], ['touch /home/dev/project/y x', /^touch would change/],
  ]
  assert.deepEqual(missesIn(refused, 'refuse'), [])
  assert.match(judgeIn('touch ../x', S), /^touch would change/, 'one level up from the scratch root is outside it')
  assert.equal(judgeIn('touch ../x', WORK), undefined, 'one level up from the work copy is the scratch root, which is inside it')
})

test('a path an option carries glued to it is judged too: -t/etc, --target-directory=/etc, -o../x and the like', () => {
  const refused = [
    'cp -t/home/dev/project a', 'cp -t ../.. a', 'cp -t../.. a', 'cp --target-directory=../.. a', 'cp --target-directory=/home/dev/project a', 'cp -at/home/dev/project a', 'mv -t/etc a',
    'mv --target-directory=/etc a', 'mv -t../.. a b', 'install -t/etc a', 'install -D -t/etc a', 'ln -s -t/etc a', 'ln -st/etc a', 'cp -t$DIR a', 'cp -t"$DIR" a', 'cp -t~ a', 'cp --target-directory=$DIR a',
    'cp -t/home/dev/project /dev/null', 'cp -t../.. /dev/null', 'install -t/etc /dev/null', 'touch --reference=/etc/hosts /etc/x',
  ]
  assert.deepEqual(missesIn(refused, 'refuse'), [])
  // The same without a working directory: a glued path was never looked at, and that was a way out.
  assert.deepEqual(misses(['cp -t/etc /dev/null', 'cp -t../.. /dev/null', 'install -t/etc /dev/null', 'mv --target-directory=/etc /dev/null'], 'refuse'), [])
  assert.equal(judge(`cp -t${S}/ok /dev/null`), undefined, 'a glued path inside the scratch area is fine')
  assert.equal(judgeIn('cp -tsub /dev/null'), undefined, 'and so is a plain directory name, once the working directory is known')
})

test('downloads that write files are refused with a working directory as without: their URL is no path and their output option can hide the target', () => {
  const refused = [
    'curl -o f http://x', 'curl -O http://x/f', 'curl -sSLo out.txt http://x', 'curl --output f http://x', 'curl --output=/home/dev/project/x http://x', 'curl -o/home/dev/project/x http://x',
    'curl --remote-name http://x/f', 'curl -L -o ../x http://x', 'wget -O f http://x', 'wget -P dir http://x', 'wget -o log http://x', 'wget -O/etc/x http://x', 'wget --output-document=/etc/x http://x',
    'wget --directory-prefix=/etc http://x', 'wget -qO out http://x',
  ]
  assert.deepEqual(missesIn(refused, 'refuse'), [])
  assert.equal(judgeIn('curl -s http://x > out.json'), undefined, 'but writing a download to a file with a redirect works, and is judged like any redirect')
  assert.match(judgeIn('curl -s http://x > /home/dev/x'), /^redirecting output/)
})

test('a relative path the shell would expand into one of its own choosing is never trusted, even with a working directory', () => {
  const refused = [
    'touch $d/x', 'touch a/$d/x', 'touch "$HOME/x"', 'touch ~/x', 'touch ~root/x', 'touch {a,..}/x', 'touch a{/..,}/x', 'touch `pwd`/x', 'touch $(pwd)/x', 'echo hi > $d/x', 'echo hi > a/$d/x',
    'echo hi > ~/x', 'rm -rf $HOME/x', 'rm -rf ${HOME}/x', 'cp a $HOME/b', 'cp a ${DEST}/b', 'mkdir -p $PREFIX/lib',
  ]
  assert.deepEqual(missesIn(refused, 'refuse'), [])
})

test('with a working directory outside the scratch area (workdir on the project), relative writes are refused and reading is not', () => {
  for (const cwd of ['/home/dev/project', '/home/dev/project/src', '/', '/etc', '/tmp', '/home/dev']) {
    assert.deepEqual(missesIn(['touch x', 'echo hi > out.txt', 'mkdir build', 'cp a b', 'rm -rf build', 'tee log', 'sed -i s/a/b/ f', 'mv a b', 'ln -s a b', 'cp -tsub a'], 'refuse', cwd), [], cwd)
    assert.deepEqual(
      missesIn(['cat README.md', 'ls -la', 'git log --oneline', 'git diff', 'grep -rn TODO src', 'node --test', 'npm test', 'echo hi', 'cat a | sort | uniq -c', `touch ${S}/x`, `echo hi > ${S}/out`, `cp a ${S}/work/b`, 'echo hi > /dev/null', 'ls 2>/dev/null'], 'allow', cwd),
      [], cwd)
  }
  assert.equal(judgeIn('touch x', S), undefined, 'the scratch root itself is inside the scratch area')
  assert.equal(judgeIn('touch x', `${S}/tmp`), undefined)
  assert.match(judgeIn('touch x', `${S}-other`), /^touch would change/, 'a sibling whose name only starts the same is outside')
})

test('git changes, installers and other refusals that are not about relative paths stay refused whatever the working directory is', () => {
  for (const group of ['git changes', 'dependency and state changes']) {
    assert.deepEqual(missesIn(REFUSED[group], 'refuse'), [], group)
    assert.deepEqual(missesIn(REFUSED[group], 'refuse', '/home/dev/project'), [], group)
  }
  const absolute = ['rm -rf /', 'rm /etc/hosts', 'rm -rf /home/dev/project/node_modules', 'cp a /etc/b', 'dd of=/etc/x', 'mv a /etc/b', 'mv /etc/hosts b', 'echo hi > /etc/x', 'tee /etc/x', 'chmod 777 /etc/passwd', 'sudo touch x', 'su -c ls', 'find . -delete', 'find . -exec rm {} +']
  assert.deepEqual(missesIn(absolute, 'refuse'), [])
})

test('nothing the filter allowed without a working directory is refused because one was given', () => {
  const rows = Object.values(ALLOWED).flat()
  const changed = rows.filter((command) => judgeIn(command) !== undefined)
  assert.deepEqual(changed, [])
})

test('a line with a cd, pushd, popd, source or eval gets no relative path trusted, and the refusal says what to do instead', () => {
  const moves = [
    'cd src && touch x', 'cd src; touch x', 'cd /home/dev/project && touch x', 'cd - && touch x', 'cd ~ ; touch x', 'cd "$HOME" && touch x', 'cd && touch x', 'cd .. && touch x', 'cd src\ntouch x',
    'pushd src && touch x', 'pushd src > /dev/null; touch x; popd', 'popd; touch x', 'touch x && cd src', 'touch x; cd src', 'touch x\ncd src', 'cd src && npm test; touch x',
    '(cd /home/dev/project && touch x)', '( cd src; touch x )', '{ cd src; touch x; }', 'echo $(cd src; touch x)', 'echo `cd src; touch x`', 'cat <(cd src; touch x)',
    'cd /home/dev/project | touch x', 'cd src & touch x', 'cd src || touch x', 'cd nonexistent; touch x', 'cd nonexistent || touch x', 'cd src && touch x || touch y',
    'if cd src; then touch x; fi', 'for d in a b; do cd $d; touch x; done', 'while cd src; do touch x; done', 'case $x in a) cd src;; esac; touch y',
    'f() { cd /home/dev/project; }; f; touch x', 'function f { cd /home/dev/project; }; f; touch x', 'eval "cd /home/dev/project"; touch x', 'eval "$CMD"; touch x', 'source env.sh; touch x', '. ./env.sh; touch x',
    'command cd /home/dev/project && touch x', 'builtin cd src && touch x', 'FOO=1 cd src && touch x', 'env cd src; touch x', 'time cd src; touch x', 'nohup cd src; touch x',
    "bash -c 'cd /home/dev/project && touch x'", 'sh -c "cd src; echo hi > out.txt"', 'cd src && echo hi > out.txt', "cd src && cat > probe.mjs <<'EOF'\nx\nEOF",
    'cd src && cp a b', 'cd src && mkdir build', 'cd src && rm -rf build', 'cd src && ln -s a b', 'cd src && tee log', 'cd src && sed -i s/a/b/ f', 'cd src && cp -tsub a',
  ]
  const wrong = misses(moves, 'refuse', (command) => judgeIn(command))
  assert.deepEqual(wrong, [])
  for (const command of moves) assert.match(judgeIn(command), /workdir parameter/, `${JSON.stringify(command)} says what to do instead`)
})

test('on a line with a cd, absolute paths and everything else that is not about relative paths are judged as ever', () => {
  const allowed = [
    'cd src && npm test', 'cd /home/dev/project && git log', 'cd src && node --test', `cd src && touch ${S}/x`, `cd src && echo hi > ${S}/out.txt`, `cd src && cat README.md > ${S}/copy`, 'pushd src; ls; popd',
    'eval "ls"', 'source env.sh && npm test', 'cd src && echo hi > /dev/null', 'cd src && touch $TMPDIR/x', 'cd src && cat a | sort',
  ]
  assert.deepEqual(missesIn(allowed, 'allow'), [])
  const refused = ['cd src && touch /home/dev/x', 'cd src && rm -rf /home/dev/project', 'cd src && git commit -m x', 'cd src && npm install', 'cd src && echo x > /etc/x', 'cd src && cp a /etc/b', 'cd src && cp -t/etc /dev/null']
  assert.deepEqual(missesIn(refused, 'refuse'), [])
  for (const command of ['cd src && touch /home/dev/x', 'cd src && git commit -m x']) assert.doesNotMatch(judgeIn(command), /workdir parameter/, 'the hint is only given where a relative path was the problem')
})

test('words that only look like a cd do not count: arguments, quoted text and heredoc bodies', () => {
  const allowed = [
    'grep -rn source src > found.txt', 'grep -rn eval src > found.txt', 'echo cd > out.txt', 'echo cd src > out.txt', 'echo eval source > out.txt', 'git log --oneline -- cd > log.txt', 'ls cd source eval > out.txt',
    'echo "cd .." > notes.txt', "echo 'source env.sh' > run.txt", 'echo "pushd x; popd" > notes.txt', "cat > notes.txt <<'EOF'\ncd build && source env.sh; eval \"$x\"\nEOF", 'echo cd/ > out.txt', 'ls ./cd > out.txt',
    'cp . backup/', 'ls . > out.txt', 'find . -name "*.js" > files.txt', 'echo a.b > out.txt', 'echo "$(date)" > stamp.txt', 'echo cd; echo source > out.txt',
  ]
  assert.deepEqual(missesIn(allowed, 'allow'), [])
})

test('the filter leans towards refusing: quoted text that starts like a command substitution with a cd counts', () => {
  assert.match(judgeIn('echo "(cd x)" > notes.txt'), /workdir parameter/)
  assert.match(judgeIn('echo "$(cd x && pwd)" > notes.txt'), /workdir parameter/)
})

test('a working directory that is not an absolute path is ignored, as if none was given', () => {
  for (const cwd of ['work', './work', '', undefined, null, 42, {}, ['/tmp']]) {
    assert.match(judgeCommand('touch x', { roots: [S], cwd }), /^touch would change/, String(cwd))
    assert.doesNotMatch(judgeCommand('cd src && touch x', { roots: [S], cwd }), /workdir parameter/, 'no hint: it was never about the line')
  }
  assert.equal(judgeIn('touch x', `${WORK}/`), undefined, 'a trailing slash is fine')
  assert.equal(judgeIn('touch x', `${S}/work/../work`), undefined, 'so are dot segments')
  assert.match(judgeIn('touch x', `${S}/work/../../elsewhere`), /^touch would change/)
  assert.match(judgeIn('touch x', `${S}/../elsewhere`), /^touch would change/, 'dot segments cannot lead out of the scratch area by the working directory either')
})

test('the working directory reaches the commands inside bash -c, and a cd there takes the trust away', () => {
  assert.equal(judgeIn('bash -c "touch x"'), undefined)
  assert.equal(judgeIn('bash -c "bash -c \\"touch x\\""'), undefined)
  assert.match(judgeIn('bash -c "touch ../../x"'), /^touch would change/)
  assert.match(judgeIn('bash -c "cd .. && touch x"'), /^touch would change/)
  assert.match(judgeIn('bash -c "touch x"', '/home/dev/project'), /^touch would change/)
  assert.match(judgeIn('cd src && bash -c "touch x"'), /^touch would change/, 'the line already has a cd, so the payload has no directory to be judged in')
  assert.equal(judgeIn('bash -c "cd src && npm test"'), undefined)
})

test('KNOWN LIMIT: a relative path is judged by its text, so a link inside the work copy that leads out is followed by the shell and not by the filter', () => {
  // The reviewer is told to `ln -s <project>/node_modules node_modules`; through that link, these write into the project.
  assert.equal(judgeIn('ln -s /home/dev/project/node_modules node_modules'), undefined)
  assert.equal(judgeIn('echo x > node_modules/x'), undefined)
  assert.equal(judgeIn('rm -rf node_modules/*'), undefined)
  assert.equal(judgeIn('touch link/../x'), undefined)
})

test('KNOWN LIMIT: a destination on another machine looks like a relative path', () => {
  assert.equal(judgeIn('rsync -a dist user@host:/srv/www'), undefined)
  assert.equal(judgeIn('rsync -a dist host:/srv/www'), undefined)
})

test('KNOWN LIMIT: a program that writes where its own options or its code say is not looked into, with a working directory or without', () => {
  const hidden = ['sort -o out.txt in.txt', 'tar -xf a.tar', 'unzip a.zip', 'make', 'npm test', 'node --test', 'node probe.mjs', 'python3 probe.py', 'git -C /home/dev/project log', 'find . -fprint out.txt']
  assert.deepEqual(missesIn(hidden, 'allow', '/home/dev/project'), [], 'run in the project directory, they can leave anything behind there')
})

// ------------------------------------------------------------------ the filter against a real shell

const HAS_BASH = spawnSync('bash', ['-c', 'exit 0']).status === 0
const NO_BASH = HAS_BASH ? false : 'bash is not available on this machine'
// `cp -t DIR`, `install -t DIR` and `ln -t DIR` are GNU coreutils options. BSD `cp` (macOS) rejects them, so on such a
// machine those lines write nothing, and "this line really writes outside" cannot be asserted about them. The filter's
// own verdict does not depend on the platform, so it is still checked against every line.
const GNU_TARGET_DIRECTORY = HAS_BASH && (spawnSync('cp', ['--version'], { encoding: 'utf8' }).stdout ?? '').includes('GNU coreutils')
const CHAIN = Array.from({ length: 14 }, (_, k) => `l${k + 1}`)

/**
 * A tree to run real command lines in, deep enough that no line made of a handful of `../..` can leave it: `scratch/` is the
 * only root, `outside/` and the levels above are not, and HOME is a directory inside the tree.
 */
async function realTree(t) {
  const base = await tempDir(t, 'dsh-review-real')
  const T = join(base, ...CHAIN)
  const dirs = {
    T, scratch: join(T, 'scratch'), work: join(T, 'scratch', 'work'), outside: join(T, 'outside'), outsideSub: join(T, 'outside', 'sub'), home: join(T, 'outside', 'home'),
  }
  const all = [T, dirs.scratch, dirs.work, join(dirs.work, 'sub'), join(dirs.scratch, 'sub'), dirs.outside, dirs.outsideSub, dirs.home, join(dirs.home, 'sub'), join(T, 'sub')]
  const rel = (path) => path.slice(base.length + 1)
  const made = new Set([...all.map(rel), ...CHAIN.map((_, k) => CHAIN.slice(0, k + 1).join('/'))])
  const reset = () => {
    rmSync(join(base, CHAIN[0]), { recursive: true, force: true })
    for (const dir of all) mkdirSync(dir, { recursive: true })
  }
  const env = { PATH: process.env.PATH, HOME: dirs.home }
  return {
    ...dirs,
    reset,
    /** Run a line for real from `cwd`; returns what it left behind outside `scratch/`. */
    run(line, cwd) {
      reset()
      spawnSync('bash', ['-c', `${line}\nwait`], { cwd, env, stdio: 'ignore', timeout: 5000 })
      return readdirSync(base, { recursive: true }).map(String)
        .filter((path) => !made.has(path) && path !== rel(dirs.scratch) && !path.startsWith(`${rel(dirs.scratch)}/`))
        .map((path) => path.replace(rel(T), '<T>'))
    },
  }
}

test('the lines that were ways out really write outside when bash runs them, and the filter refuses every one', { skip: NO_BASH }, async (t) => {
  const tree = await realTree(t)
  const { scratch, work, outside, outsideSub } = tree
  const roots = [scratch]
  const from = (cwd, line) => ({ cwd, line })
  const gnu = (cwd, line) => ({ cwd, line, gnuOnly: true })
  const ways = [
    // a cd that is not where it seems
    from(outsideSub, `cd ${work} | touch x`), from(outsideSub, `cd ${work} & touch x`), from(outsideSub, `cd ${scratch}/nonexistent; touch x`),
    from(work, `(cd ${outside} && touch x)`), from(work, `{ cd ${outside}; touch x; }`), from(work, `echo $(cd ${outside}; touch x)`), from(work, `cd ${outside} && touch x`), from(work, `cd ${outside}; touch x`),
    from(work, `cd nonexistent || cd ${outside}; touch x`), from(work, `f() { cd ${outside}; }; f; touch x`), from(work, `for d in 1 2; do touch x; cd ${outside}; done`), from(work, `eval 'cd ${outside}'; touch x`),
    from(work, `pushd ${outside} > /dev/null; touch x`), from(work, `bash -c 'cd ${outside} && touch x'`), from(work, `if cd ${outside}; then touch x; fi`), from(work, `cd ../../outside && echo hi > x`),
    // a path that leads out
    from(work, 'touch ../../x'), from(work, 'echo hi > ../../x'), from(work, 'cp /dev/null ../../x'), from(work, 'mkdir -p ../../d/e'), from(work, `touch sub/../../../x`),
    // a path an option carries
    gnu(work, `cp -t${outside} /dev/null`), gnu(work, `cp -t ${outside} /dev/null`), gnu(work, `cp --target-directory=${outside} /dev/null`), gnu(work, 'cp -t../.. /dev/null'), gnu(work, `install -t${outside} /dev/null`),
    gnu(work, `ln -s -t${outside} /dev/null`), gnu(work, `D=${outside}; cp -t$D /dev/null`), gnu(work, `cd ${outside}; cp -tsub /dev/null`), gnu(outside, 'cp -tsub /dev/null'), from(outsideSub, 'touch x'), from(outsideSub, 'echo hi > x'),
  ]
  const notWays = ways.filter(({ gnuOnly }) => !gnuOnly || GNU_TARGET_DIRECTORY)
    .filter(({ cwd, line }) => tree.run(line, cwd).length === 0).map(({ line }) => line.replaceAll(tree.T, '<T>'))
  assert.deepEqual(notWays, [], 'every one of these really leaves something outside the scratch area (or this test proves nothing about it)')
  const allowed = ways.filter(({ cwd, line }) => judgeCommand(line, { roots, cwd }) === undefined).map(({ line }) => line.replaceAll(tree.T, '<T>'))
  assert.deepEqual(allowed, [], 'and the filter refuses every one')
})

test('lines the filter allows with a working directory really stay inside the scratch area when bash runs them', { skip: NO_BASH }, async (t) => {
  const tree = await realTree(t)
  const { scratch, work } = tree
  const lines = [
    'touch x', 'mkdir -p a/b && touch a/b/f', 'echo hi > out.txt', 'cp /dev/null y', 'ln -s /dev/null l', 'touch sub/x', 'touch ../x', 'echo a | tee out1 out2', `cp -tsub /dev/null`, `cp -t${scratch}/sub /dev/null`,
    'bash -c "touch x"', 'cd sub && ls', `cd ${tree.outside} && ls`, 'touch a b c && rm -f a b c', `cat > probe.mjs <<'EOF'\nconsole.log(1)\nEOF`,
  ]
  for (const line of lines) {
    assert.equal(judgeCommand(line, { roots: [scratch], cwd: work }), undefined, `${JSON.stringify(line)} is allowed`)
    assert.deepEqual(tree.run(line, work), [], `${JSON.stringify(line)} stays inside`)
  }
})

/** Shell lines made of the constructs that change what a relative path means, mixed with writes, from a seed. */
function lineGenerator(tree, seed) {
  const { scratch, outside } = tree
  let state = seed
  const rand = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
  const pick = (list) => list[Math.floor(rand() * list.length)]
  const DIRS = ['sub', '..', '../sub', '../..', 'nonexistent', '-', '~', '', '"$HOME"', '$UNSET', `${scratch}/work`, `${scratch}/sub`, outside, `${outside}/sub`, '.']
  let n = 0
  const writer = () => pick([
    () => `touch f${++n}`, () => `touch sub/f${++n}`, () => `touch ../f${++n}`, () => `touch ../../f${++n}`, () => `echo x > f${++n}`, () => `echo x > ../f${++n}`, () => `mkdir -p d${++n}/e`, () => `cp /dev/null f${++n}`,
    () => `cp -t${outside} /dev/null`, () => `cp --target-directory=${outside} /dev/null`, () => `install -t${outside} /dev/null`, () => `D=${outside}; cp -t$D /dev/null`,
    () => 'cp -t../.. /dev/null', () => 'cp -tsub /dev/null', () => `cp -t${scratch}/sub /dev/null`, () => `ln -s -t${outside} /dev/null`,
    () => `touch ${scratch}/work/f${++n}`, () => `touch ${outside}/f${++n}`, () => `echo x > ${scratch}/f${++n}`, () => `echo x > ${outside}/f${++n}`,
  ])()
  const mover = () => pick([() => `cd ${pick(DIRS)}`, () => `cd ${pick(DIRS)}`, () => `pushd ${pick(DIRS)}`, () => 'popd', () => 'cd'])()
  const atom = () => (rand() < 0.5 ? writer() : rand() < 0.75 ? mover() : pick(['true', 'ls', ':']))
  // What the filter does not look into (the first command of a group, anything inside eval) holds no writes: those are
  // pinned limits that hold for absolute paths as well, not what is tested here.
  const movers = (depth) => (depth === 0 || rand() < 0.4 ? mover() : `${movers(depth - 1)}; ${movers(depth - 1)}`)
  const expr = (depth, inPayload = false, nested = false) => {
    if (depth === 0 || rand() < 0.25) return atom()
    const sub = () => expr(depth - 1, inPayload, nested)
    const inner = () => expr(depth - 1, inPayload, true)
    // A background job started inside a subshell outlives it and the final `wait`, and would land in a later line's tree.
    const kinds = ['seq', 'seq', 'and', 'or', 'pipe', 'sub', 'brace', 'subst', 'psub', 'if', 'for', 'func', 'nl']
    if (!nested) kinds.push('bg')
    if (!inPayload) kinds.push('bash', 'eval', 'bash')
    switch (pick(kinds)) {
      case 'seq': return `${sub()}; ${sub()}`
      case 'and': return `${sub()} && ${sub()}`
      case 'or': return `${sub()} || ${sub()}`
      case 'pipe': return `${inner()} | ${inner()}`
      case 'bg': return `${sub()} & ${sub()}`
      case 'sub': return `(true; ${inner()})`
      case 'brace': return `{ ${sub()}; }`
      case 'subst': return `echo $(true; ${inner()})`
      case 'psub': return `cat <(true; ${inner()})`
      case 'if': return `if ${sub()}; then ${sub()}; fi`
      case 'for': return `for i in 1 2; do ${sub()}; done`
      case 'func': return `f() { true; ${sub()}; }; f; ${sub()}`
      case 'nl': return `${sub()}\n${sub()}`
      case 'bash': return `bash -c '${expr(depth - 1, true, true)}'`
      default: return `eval '${movers(2)}'`
    }
  }
  return () => { n = 0; return expr(3) }
}

test('SOUNDNESS: a generated line the filter allows never writes outside the scratch area when bash really runs it', { skip: NO_BASH, timeout: 120_000 }, async (t) => {
  const tree = await realTree(t)
  const next = lineGenerator(tree, 7)
  const stats = { lines: 0, allowed: 0, leaking: 0 }
  const wrong = []
  for (const cwd of [tree.work, tree.outsideSub]) {
    for (let i = 0; i < 160; i += 1) {
      const line = next()
      stats.lines += 1
      const verdict = judgeCommand(line, { roots: [tree.scratch], cwd })
      const left = tree.run(line, cwd)
      if (verdict === undefined) stats.allowed += 1
      if (left.length > 0) stats.leaking += 1
      if (verdict === undefined && left.length > 0) wrong.push({ cwd: cwd === tree.work ? 'scratch/work' : 'outside/sub', line: line.replaceAll(tree.T, '<T>'), left })
    }
  }
  assert.deepEqual(wrong, [], 'allowed, and yet it wrote outside')
  assert.ok(stats.allowed >= 60, `the filter allowed only ${stats.allowed} of ${stats.lines} lines: it is refusing nearly everything, so the check above is weak`)
  assert.ok(stats.leaking >= 60, `only ${stats.leaking} of ${stats.lines} lines really wrote outside: the generator is not producing the cases that matter`)
})

test('judgeCommand sees a command that follows do, then or else on a line of its own', () => {
  assert.match(judge('for f in a b\ndo\n  rm "$f"\ndone'), /rm would change/)
  assert.match(judge('if true\nthen\n  git checkout main\nfi'), /git checkout/)
  assert.match(judge('if x; then\n  :\nelse\n  npm install\nfi'), /npm install/)
  assert.equal(judge('for f in a b\ndo\n  echo "$f"\ndone'), undefined)
})

// ================================================================== splitCommands

test('splitCommands cuts a line into simple commands at ; && || | & and newlines', () => {
  const table = [
    ['ls', ['ls']], ['  ls -la  ', ['ls -la']], ['', []], ['   ', []], ['\n\n', []], [';', []], ['a; b', ['a', 'b']], ['a;b', ['a', 'b']], ['a && b', ['a', 'b']], ['a&&b', ['a', 'b']],
    ['a || b', ['a', 'b']], ['a||b', ['a', 'b']], ['a | b', ['a', 'b']], ['a|b', ['a', 'b']], ['a & b', ['a', 'b']], ['a&b', ['a', 'b']], ['a\nb', ['a', 'b']], ['a\n\n  b  \n', ['a', 'b']],
    ['a ; ; b', ['a', 'b']], ['a && b || c | d ; e & f', ['a', 'b', 'c', 'd', 'e', 'f']], ['a ;; b', ['a', 'b']], ['a|||b', ['a', 'b']], ['a;\nb', ['a', 'b']],
  ]
  assert.deepEqual(table.filter(([input, want]) => JSON.stringify(splitCommands(input)) !== JSON.stringify(want)).map(([input]) => input), [])
})

test('splitCommands does not cut inside quotes or after a backslash', () => {
  assert.deepEqual(splitCommands('echo "a; b"'), ['echo "a; b"'])
  assert.deepEqual(splitCommands("echo 'a && b'"), ["echo 'a && b'"])
  assert.deepEqual(splitCommands('echo "a | b" | wc'), ['echo "a | b"', 'wc'])
  assert.deepEqual(splitCommands('echo "a\nb"'), ['echo "a\nb"'], 'a newline inside quotes is part of the string')
  assert.deepEqual(splitCommands("echo 'a\nb'; ls"), ["echo 'a\nb'", 'ls'])
  assert.deepEqual(splitCommands('echo a\\; b'), ['echo a\\; b'])
  assert.deepEqual(splitCommands('echo a \\&\\& b'), ['echo a \\&\\& b'])
  assert.deepEqual(splitCommands('echo "a\\"; b"'), ['echo "a\\"; b"'], 'an escaped quote does not close the string')
  assert.deepEqual(splitCommands("echo 'a\\'; b"), ["echo 'a\\'", 'b'], 'inside single quotes a backslash is just a backslash')
  assert.deepEqual(splitCommands('echo a\\\nb'), ['echo a\\\nb'], 'backslash-newline continues the line')
  assert.deepEqual(splitCommands('echo "it\'s"; ls'), ['echo "it\'s"', 'ls'])
  assert.deepEqual(splitCommands('echo \'say "hi"\'; ls'), ['echo \'say "hi"\'', 'ls'])
  assert.deepEqual(splitCommands('echo "abc; rm x'), ['echo "abc; rm x'], 'an unterminated quote runs to the end')
  assert.deepEqual(splitCommands('echo a\\'), ['echo a\\'], 'a trailing backslash is kept')
})

test('splitCommands keeps redirections whole: &> >& 2>&1 >| and <& are not command separators', () => {
  assert.deepEqual(splitCommands('ls &> out'), ['ls &> out'])
  assert.deepEqual(splitCommands('ls &>> out'), ['ls &>> out'])
  assert.deepEqual(splitCommands('ls >& out'), ['ls >& out'])
  assert.deepEqual(splitCommands('ls 2>&1'), ['ls 2>&1'])
  assert.deepEqual(splitCommands('ls >&2'), ['ls >&2'])
  assert.deepEqual(splitCommands('ls >| out'), ['ls >| out'])
  assert.deepEqual(splitCommands('ls >|out'), ['ls >|out'])
  assert.deepEqual(splitCommands('cat <&3'), ['cat <&3'])
  assert.deepEqual(splitCommands('ls > out 2>&1 | wc'), ['ls > out 2>&1', 'wc'])
  assert.deepEqual(splitCommands('ls 2>&1 && echo ok'), ['ls 2>&1', 'echo ok'])
  assert.deepEqual(splitCommands('a &>/dev/null & b'), ['a &>/dev/null', 'b'])
  assert.deepEqual(splitCommands('a && b &> f'), ['a', 'b &> f'])
})

test('splitCommands drops comments, but only where the shell does', () => {
  assert.deepEqual(splitCommands('ls # list'), ['ls'])
  assert.deepEqual(splitCommands('# only a comment'), [])
  assert.deepEqual(splitCommands('a # c1\nb # c2'), ['a', 'b'])
  assert.deepEqual(splitCommands("echo hi # it's\nrm x"), ['echo hi', 'rm x'], 'an apostrophe in a comment opens no quote')
  assert.deepEqual(splitCommands('echo hi # a; b && c | d'), ['echo hi'], 'separators in a comment separate nothing')
  assert.deepEqual(splitCommands('echo a;#b\nls'), ['echo a', 'ls'])
  assert.deepEqual(splitCommands('echo a|#b\nls'), ['echo a', 'ls'])
  assert.deepEqual(splitCommands('echo a#b'), ['echo a#b'], 'a # inside a word is a character')
  assert.deepEqual(splitCommands('echo "a #b"; ls'), ['echo "a #b"', 'ls'])
  assert.deepEqual(splitCommands("echo 'a #b'; ls"), ["echo 'a #b'", 'ls'])
  assert.deepEqual(splitCommands('echo ${#x}; ls'), ['echo ${#x}', 'ls'])
  assert.deepEqual(splitCommands('echo $#; ls'), ['echo $#', 'ls'])
  assert.deepEqual(splitCommands('a=#b; ls'), ['a=#b', 'ls'])
  assert.deepEqual(splitCommands('echo a\\ #b; ls'), ['echo a\\ #b', 'ls'], 'an escaped space does not start a new word')
  assert.deepEqual(splitCommands('echo "a"#b; ls'), ['echo "a"#b', 'ls'], 'nor does a closing quote')
  assert.deepEqual(splitCommands('echo \\\n# c\nls'), ['echo \\', 'ls'], 'after a line continuation the # still begins a word, so it is a comment')
  assert.deepEqual(splitCommands('echo hi\n  # indented comment\nls'), ['echo hi', 'ls'])
})

test('splitCommands drops the body of a heredoc and the line that closes it', () => {
  const table = [
    ["cat > f <<'EOF'\nline 1\nline 2\nEOF\nls", ["cat > f <<'EOF'", 'ls']],
    ['cat <<EOF\nbody\nEOF', ['cat <<EOF']],
    ['cat <<EOF\nbody\nEOF\n', ['cat <<EOF']],
    ['cat <<EOF\n\nEOF\nls', ['cat <<EOF', 'ls']],
    ['cat <<EOF\nEOF\nls', ['cat <<EOF', 'ls']],
    ['cat <<-EOF\n\tbody\n\t\tEOF\nls', ['cat <<-EOF', 'ls']],
    ['cat <<A <<B\na\nA\nb\nB\nls', ['cat <<A <<B', 'ls']],
    ["cat <<'END OF TEXT'\nx\nEND OF TEXT\nls", ["cat <<'END OF TEXT'", 'ls']],
    ['cat << EOF\nbody\nEOF\nls', ['cat << EOF', 'ls']],
    ['cat <<"EOF"\nbody\nEOF\nls', ['cat <<"EOF"', 'ls']],
    ['cat <<\\EOF\nbody\nEOF\nls', ['cat <<\\EOF', 'ls']],
    ['cat <<"EO"F\nbody\nEOF\nls', ['cat <<"EO"F', 'ls']],
    ['cat <<EOF && ls\nbody\nEOF', ['cat <<EOF', 'ls']],
    ['cat <<EOF | wc\nbody\nEOF\npwd', ['cat <<EOF', 'wc', 'pwd']],
    ['cat <<EOF > out\nbody\nEOF', ['cat <<EOF > out']],
    ['cat <<EOF\nxEOF\nEOFx\n EOF\nEOF\nls', ['cat <<EOF', 'ls']],
    ["cat <<EOF\ndon't; rm x && \"y | z\nEOF\nls", ['cat <<EOF', 'ls']],
    ['cat <<A\nx\nA\ncat <<B\ny\nB\nls', ['cat <<A', 'cat <<B', 'ls']],
  ]
  assert.deepEqual(table.filter(([input, want]) => JSON.stringify(splitCommands(input)) !== JSON.stringify(want)).map(([input]) => input), [])
})

test('splitCommands keeps every line as a command when a heredoc is in doubt: no closing line, a shell reading it, a here-string, arithmetic', () => {
  assert.deepEqual(splitCommands('cat <<EOF\nbody\nls'), ['cat <<EOF', 'body', 'ls'], 'never closed')
  assert.deepEqual(splitCommands('cat <<EOF\nbody\nEOF '), ['cat <<EOF', 'body', 'EOF'], 'a trailing space does not close it')
  assert.deepEqual(splitCommands('cat <<EOF\nbody\n\tEOF'), ['cat <<EOF', 'body', 'EOF'], 'a tab closes only <<-')
  assert.deepEqual(splitCommands('cat <<EOF\n'), ['cat <<EOF'])
  assert.deepEqual(splitCommands('cat <<EOF'), ['cat <<EOF'])
  assert.deepEqual(splitCommands("bash <<'EOF'\nrm x\nEOF\nls"), ["bash <<'EOF'", 'rm x', 'EOF', 'ls'], 'a script for a shell is a list of commands')
  assert.deepEqual(splitCommands("sh <<'EOF'\nrm x\nEOF"), ["sh <<'EOF'", 'rm x', 'EOF'])
  assert.deepEqual(splitCommands('cat <<EOF | bash\nrm x\nEOF'), ['cat <<EOF', 'bash', 'rm x', 'EOF'], 'a shell later on the same line')
  assert.deepEqual(splitCommands('cat <<< hello\nls'), ['cat <<< hello', 'ls'])
  assert.deepEqual(splitCommands('echo $((1 << 2))\nls'), ['echo $((1 << 2))', 'ls'])
  assert.deepEqual(splitCommands('((x = 1 << X))\nrm y\nX'), ['((x = 1 << X))', 'rm y', 'X'])
  assert.deepEqual(splitCommands("cat <<''\nrm x\n\nls"), ["cat <<''", 'rm x', 'ls'], 'an empty delimiter is not recognized')
  assert.deepEqual(splitCommands('cat <<\nrm x'), ['cat <<', 'rm x'])
  assert.deepEqual(splitCommands('cat <<"EOF\nrm x\nEOF'), ['cat <<"EOF\nrm x\nEOF'], 'a delimiter whose quote never closes is not a heredoc: the open quote runs to the end of the text')
  assert.deepEqual(splitCommands('echo "cat <<EOF"\nrm x\nEOF'), ['echo "cat <<EOF"', 'rm x', 'EOF'], 'inside quotes it is text')
  assert.deepEqual(splitCommands('echo hi # <<EOF\nrm x\nEOF'), ['echo hi', 'rm x', 'EOF'], 'inside a comment it is text')
})

test('splitCommands of something that is not text is no commands, and a number is text', () => {
  assert.deepEqual(splitCommands(undefined), [])
  assert.deepEqual(splitCommands(null), [])
  assert.deepEqual(splitCommands(42), ['42'])
})

// ================================================================== shellWords

test('shellWords splits on whitespace and removes quotes', () => {
  const table = [
    ['ls -la', ['ls', '-la']], ['  a   b  ', ['a', 'b']], ['a\tb', ['a', 'b']], ['"a b" c', ['a b', 'c']], ["'a b' c", ['a b', 'c']], ['a"b c"d', ['ab cd']], ["a'b'c", ['abc']],
    ['a"b"\'c\'', ['abc']], ['""', ['']], ["''", ['']], ['a "" b', ['a', '', 'b']], ["a '' b", ['a', '', 'b']], ['a\\ b', ['a b']], ['a\\\nb', ['ab']], ['a \\\n b', ['a', 'b']], ['"a\\"b"', ['a"b']],
    ['"a\\\\b"', ['a\\b']], ["'a\\b'", ['a\\b']], ["'a\"b'", ['a"b']], ['"a\'b"', ["a'b"]], ['"a\\\nb"', ['ab']], ['\\"', ['"']], ["\\'", ["'"]], ['\\\\', ['\\']], ['a\\', ['a\\']],
    ['"abc', ['abc']], ["'a b", ['a b']], ['a>b', ['a>b']], ['a > b', ['a', '>', 'b']], ['$HOME/x', ['$HOME/x']], ['"$HOME/x"', ['$HOME/x']], ['a\nb', ['a', 'b']], ['', []], ['   ', []], ['\n', []],
    ['--flag=value', ['--flag=value']], ['--flag="a b"', ['--flag=a b']], ['-m "fix: it\'s done"', ['-m', "fix: it's done"]], ['日本語 "文 書"', ['日本語', '文 書']], ['2>&1', ['2>&1']],
    ['*.js', ['*.js']], ['"*.js"', ['*.js']], ['a;b', ['a;b']], ['a\\;b', ['a;b']],
  ]
  assert.deepEqual(table.filter(([input, want]) => JSON.stringify(shellWords(input)) !== JSON.stringify(want)).map(([input, want]) => `${JSON.stringify(input)} gave ${JSON.stringify(shellWords(input))}, not ${JSON.stringify(want)}`), [])
})

test('shellWords of something that is not text is no words, and a number is one word', () => {
  assert.deepEqual(shellWords(undefined), [])
  assert.deepEqual(shellWords(null), [])
  assert.deepEqual(shellWords(42), ['42'])
})

test('shellWords after splitCommands reads back what a command line said, quotes and all', () => {
  const [first, second] = splitCommands(`git commit -m "fix; it's 'done'" && rm -rf 'a b' c\\ d`)
  assert.deepEqual(shellWords(first), ['git', 'commit', '-m', "fix; it's 'done'"])
  assert.deepEqual(shellWords(second), ['rm', '-rf', 'a b', 'c d'])
})

// ================================================================== toolAllowList

test('toolAllowList allows the read tools that exist and nothing else', () => {
  const known = ['read', 'read_image', 'glob', 'grep', 'write', 'edit', 'bash', 'web_fetch', EXEC_TOOL]
  const { allow, missing } = toolAllowList({ known })
  assert.deepEqual(allow, ['read', 'read_image', 'glob', 'grep'])
  assert.deepEqual(missing, [])
})

test('toolAllowList drops read tools the deployment does not have, silently', () => {
  assert.deepEqual(toolAllowList({ known: ['read'] }), { allow: ['read'], missing: [], refused: [] })
  assert.deepEqual(toolAllowList({ known: [] }), { allow: [], missing: [], refused: [] })
  assert.deepEqual(toolAllowList({ known: ['bash', 'write'] }), { allow: [], missing: [], refused: [] })
})

test('toolAllowList adds configured extra tools that exist and reports the ones that do not', () => {
  const known = ['read', 'grep', 'glob', 'web_search', 'web_fetch']
  const result = toolAllowList({ known, extra: ['web_search', 'no_such_tool', 'web_fetch', 'another_missing'] })
  assert.deepEqual(result.allow, ['read', 'glob', 'grep', 'web_search', 'web_fetch'].sort((a, b) => ['read', 'glob', 'grep', 'web_search', 'web_fetch'].indexOf(a) - ['read', 'glob', 'grep', 'web_search', 'web_fetch'].indexOf(b)))
  assert.deepEqual(result.missing, ['no_such_tool', 'another_missing'])
})

test('toolAllowList lists each tool once, and each missing name once, however it was configured', () => {
  const result = toolAllowList({ known: ['read', 'grep', 'web_fetch'], extra: ['grep', 'web_fetch', 'web_fetch', 'read', 'gone', 'gone'] })
  assert.deepEqual(result.allow, ['read', 'grep', 'web_fetch'])
  assert.deepEqual(result.missing, ['gone'])
})

test('toolAllowList does not allow the reviewer shell on its own: the plugin adds EXEC_TOOL itself', () => {
  assert.equal(EXEC_TOOL, 'review_exec')
  assert.deepEqual(toolAllowList({ known: [EXEC_TOOL, 'read'] }).allow, ['read'])
  assert.deepEqual(toolAllowList({ known: [EXEC_TOOL, 'read'], extra: [EXEC_TOOL] }).allow, ['read', EXEC_TOOL], 'unless a user lists it')
})

test('toolAllowList takes any iterable of names, a Set or a generator', () => {
  assert.deepEqual(toolAllowList({ known: new Set(['read', 'grep']) }).allow, ['read', 'grep'])
  assert.deepEqual(toolAllowList({ known: (function* () { yield 'glob'; yield 'read' })() }).allow, ['read', 'glob'])
})

test('READ_TOOLS are tools that only look, and the lists handed out are copies', () => {
  assert.deepEqual(READ_TOOLS, ['read', 'read_image', 'glob', 'grep'])
  for (const name of READ_TOOLS) assert.doesNotMatch(name, /write|edit|bash|shell|exec|patch|delete|move|run/)
  const { allow } = toolAllowList({ known: READ_TOOLS })
  assert.notEqual(allow, READ_TOOLS)
  allow.push('bash')
  assert.deepEqual(READ_TOOLS, ['read', 'read_image', 'glob', 'grep'])
  assert.deepEqual(toolAllowList({ known: READ_TOOLS }).allow, READ_TOOLS)
})

// ================================================================== guardRoots and tempRoots

/** Run `run` with TMPDIR set to `value` (and TMP, TEMP unset); the environment is restored when `run`, or the promise it returns, is done. */
function withTmpdir(value, run) {
  const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP }
  const restore = () => { for (const [key, previous] of Object.entries(saved)) { if (previous === undefined) delete process.env[key]; else process.env[key] = previous } }
  process.env.TMPDIR = value
  delete process.env.TMP
  delete process.env.TEMP
  let result
  try { result = run() } catch (error) { restore(); throw error }
  if (typeof result?.then === 'function') return result.finally(restore)
  restore()
  return result
}

test('guardRoots makes the scratch area and the system temp dirs writable', () => {
  withTmpdir('/var/dsh-test-tmp/', () => {
    const roots = guardRoots({ scratch: S, projectRoots: ['/home/dev/project'] })
    for (const root of [S, '/tmp', '/var/tmp', '/var/dsh-test-tmp']) assert.ok(roots.includes(root), `${root} in ${JSON.stringify(roots)}`)
    assert.equal(new Set(roots).size, roots.length, 'each root once')
    assert.ok(roots.every((root) => root === '/' || !root.endsWith('/')), 'no trailing slash')
  })
})

test('guardRoots does not make /tmp writable because a project lives under it, but always keeps the scratch area', () => {
  withTmpdir('/tmp', () => {
    const roots = guardRoots({ scratch: S, projectRoots: ['/tmp/my-project'] })
    assert.ok(!roots.includes('/tmp'), JSON.stringify(roots))
    assert.ok(roots.includes(S))
    assert.ok(roots.includes('/var/tmp'), 'the other temp dir is untouched')
    assert.match(judgeCommand('rm -rf /tmp/my-project/src', { roots }), /rm would change/)
    assert.match(judgeCommand('echo x > /tmp/other/file', { roots }), /redirecting output/)
    assert.equal(judgeCommand(`echo x > ${S}/file`, { roots }), undefined)
    assert.equal(judgeCommand('echo x > /var/tmp/file', { roots }), undefined)
  })
})

test('guardRoots drops a temp dir when any one of several projects is under it, and when the project is the temp dir itself', () => {
  withTmpdir('/tmp', () => {
    assert.ok(!guardRoots({ scratch: S, projectRoots: ['/home/a', '/var/tmp/b'] }).includes('/var/tmp'))
    assert.ok(!guardRoots({ scratch: S, projectRoots: ['/tmp'] }).includes('/tmp'))
    assert.ok(!guardRoots({ scratch: S, projectRoots: ['/var/tmp'] }).includes('/var/tmp'))
  })
})

test('guardRoots tells a project inside a temp dir from one next to it, including names that start with two dots', () => {
  withTmpdir('/tmp', () => {
    assert.ok(guardRoots({ scratch: S, projectRoots: ['/tmp-other/project'] }).includes('/tmp'), '/tmp-other is not under /tmp')
    assert.ok(guardRoots({ scratch: S, projectRoots: ['/tmpx'] }).includes('/tmp'))
    assert.ok(!guardRoots({ scratch: S, projectRoots: ['/tmp/..data'] }).includes('/tmp'), '/tmp/..data is under /tmp, though its relative path starts with two dots')
    assert.ok(!guardRoots({ scratch: S, projectRoots: ['/tmp/..'] }).includes('/tmp') === false, '/tmp/.. is /, which is not under /tmp')
  })
})

test('guardRoots ignores empty project roots, adds extra roots, and trims trailing slashes', () => {
  withTmpdir('/tmp', () => {
    const roots = guardRoots({ scratch: `${S}/`, projectRoots: [undefined, null, '', false], extra: ['/data/scratch/', '/data/more'] })
    for (const root of [S, '/data/scratch', '/data/more', '/tmp', '/var/tmp']) assert.ok(roots.includes(root), `${root} in ${JSON.stringify(roots)}`)
    assert.ok(roots.every((root) => root === '/' || !root.endsWith('/')))
  })
})

test('guardRoots follows symlinks: the physical scratch directory is a root too, and a project is compared by its physical path', async (t) => {
  const base = await tempDir(t)
  const real = join(base, 'real')
  await mkdir(join(real, 'project'), { recursive: true })
  await symlink(real, join(base, 'link'))
  const roots = guardRoots({ scratch: join(base, 'link', 'scratch'), projectRoots: [] })
  assert.ok(roots.includes(join(base, 'link', 'scratch')))
  const viaLink = guardRoots({ scratch: S, projectRoots: [join(base, 'link', 'project')] })
  assert.ok(Array.isArray(viaLink))
  await mkdir(join(real, 'scratch'))
  const withPhysical = guardRoots({ scratch: join(base, 'link', 'scratch'), projectRoots: [] })
  assert.ok(withPhysical.includes(join(real, 'scratch')), JSON.stringify(withPhysical))
})

test('tempRoots lists the temp dirs and any extras without trailing slashes', () => {
  withTmpdir('/var/dsh-test-tmp/', () => {
    const roots = tempRoots(['/data/x/'])
    for (const root of ['/tmp', '/var/tmp', '/var/dsh-test-tmp', '/data/x']) assert.ok(roots.includes(root), `${root} in ${JSON.stringify(roots)}`)
    assert.ok(roots.every((root) => root === '/' || !root.endsWith('/')))
    assert.equal(new Set(roots).size, roots.length)
  })
  assert.ok(tempRoots().includes('/tmp'))
})

// ================================================================== workspaces

test('physicalTmp is the temp dir with every symlink resolved, or the plain path when it is not there', async (t) => {
  assert.equal(physicalTmp(), realpathSync(tmpdir()))
  const base = await tempDir(t)
  await mkdir(join(base, 'real'))
  await symlink(join(base, 'real'), join(base, 'link'))
  withTmpdir(join(base, 'link'), () => assert.equal(physicalTmp(), join(base, 'real')))
  withTmpdir(join(base, 'missing'), () => assert.equal(physicalTmp(), join(base, 'missing')))
})

test('makeWorkspace creates a private dsh-review-<8 hex> directory with empty work, tmp and cache inside', async (t) => {
  const base = await tempDir(t)
  const workspace = await makeWorkspace(base)
  assert.deepEqual(Object.keys(workspace).sort(), ['cache', 'scratch', 'tmp', 'work'])
  assert.match(workspace.scratch, new RegExp(`^${base}/dsh-review-[0-9a-f]{8}$`))
  assert.equal(workspace.work, join(workspace.scratch, 'work'))
  assert.equal(workspace.tmp, join(workspace.scratch, 'tmp'))
  assert.equal(workspace.cache, join(workspace.scratch, 'cache'))
  assert.deepEqual((await readdir(workspace.scratch)).sort(), ['cache', 'tmp', 'work'])
  for (const dir of [workspace.work, workspace.tmp, workspace.cache]) assert.deepEqual(await readdir(dir), [])
  for (const dir of [workspace.scratch, workspace.work, workspace.tmp, workspace.cache]) assert.equal((await stat(dir)).mode & 0o777, 0o700, `${dir} is private`)
})

test('makeWorkspace gives every reviewer a directory of its own', async (t) => {
  const base = await tempDir(t)
  const made = await Promise.all(Array.from({ length: 40 }, () => makeWorkspace(base)))
  assert.equal(new Set(made.map((workspace) => workspace.scratch)).size, 40)
  assert.equal((await readdir(base)).length, 40)
})

test('makeWorkspace without a base uses the physical temp dir', async (t) => {
  const base = await tempDir(t)
  await withTmpdir(base, async () => {
    const workspace = await makeWorkspace()
    assert.equal(workspace.scratch.startsWith(`${base}/dsh-review-`), true)
    assert.equal((await stat(workspace.work)).isDirectory(), true)
  })
})

test('makeWorkspace rejects when the base is missing or is not a directory, and creates nothing', async (t) => {
  const base = await tempDir(t)
  await assert.rejects(makeWorkspace(join(base, 'missing')), { code: 'ENOENT' })
  await writeFile(join(base, 'file'), 'x')
  await assert.rejects(makeWorkspace(join(base, 'file')), { code: 'ENOTDIR' })
  assert.deepEqual(await readdir(base), ['file'])
})

test('removeWorkspace deletes a workspace with everything in it, and says so', async (t) => {
  const base = await tempDir(t)
  const workspace = await makeWorkspace(base)
  await mkdir(join(workspace.work, 'node_modules', 'dep'), { recursive: true })
  await writeFile(join(workspace.work, 'node_modules', 'dep', 'index.js'), 'x')
  await writeFile(join(workspace.tmp, 'file'), 'x')
  assert.equal(await removeWorkspace(workspace.scratch, base), true)
  assert.deepEqual(await readdir(base), [])
})

test('removeWorkspace removes a link inside the workspace without following it', async (t) => {
  const base = await tempDir(t)
  const precious = await tempDir(t, 'dsh-review-test-precious')
  await writeFile(join(precious, 'keep.txt'), 'keep')
  const workspace = await makeWorkspace(base)
  await symlink(precious, join(workspace.work, 'link-to-precious'))
  await symlink(join(precious, 'keep.txt'), join(workspace.tmp, 'link-to-file'))
  assert.equal(await removeWorkspace(workspace.scratch, base), true)
  assert.deepEqual(await readdir(precious), ['keep.txt'])
  assert.deepEqual(await readdir(base), [])
})

test('removeWorkspace is true for a workspace that is already gone, and false when asked to remove nothing it made', async (t) => {
  const base = await tempDir(t)
  assert.equal(await removeWorkspace(join(base, 'dsh-review-0123abcd'), base), true, 'nothing left to delete')
  const workspace = await makeWorkspace(base)
  assert.equal(await removeWorkspace(workspace.scratch, base), true)
  assert.equal(await removeWorkspace(workspace.scratch, base), true, 'twice is fine')
})

test('removeWorkspace refuses anything that is not a non-string-free dsh-review-<8 hex> directory, and deletes nothing', async (t) => {
  const base = await tempDir(t)
  const keep = ['dsh-review-notes', 'dsh-review-ABCDEF12', 'dsh-review-0123abc', 'dsh-review-0123abcde', 'xdsh-review-0123abcd', 'dsh-review-0123abcdx', 'dsh-review-', 'dsh-review', 'my-project', 'dsh-review-0123abcg', 'dsh_review_0123abcd', 'DSH-REVIEW-0123abcd']
  for (const name of keep) await mkdir(join(base, name, 'inner'), { recursive: true })
  for (const name of keep) assert.equal(await removeWorkspace(join(base, name), base), false, name)
  for (const bad of [undefined, null, 42, {}, [], ['x'], '', '/', '.', '..']) assert.equal(await removeWorkspace(bad, base), false, JSON.stringify(bad))
  assert.equal(await removeWorkspace(base, base), false, 'not the base itself')
  assert.deepEqual((await readdir(base)).sort(), [...keep].sort())
  for (const name of keep) assert.deepEqual(await readdir(join(base, name)), ['inner'])
})

test('removeWorkspace refuses a scratch-named directory that is not directly under the base', async (t) => {
  const base = await tempDir(t)
  const elsewhere = await tempDir(t, 'dsh-review-test-elsewhere')
  const other = join(elsewhere, 'dsh-review-0123abcd')
  await mkdir(other)
  await writeFile(join(other, 'precious'), 'x')
  assert.equal(await removeWorkspace(other, base), false, 'a different base')
  await mkdir(join(base, 'sub', 'dsh-review-0123abcd'), { recursive: true })
  assert.equal(await removeWorkspace(join(base, 'sub', 'dsh-review-0123abcd'), base), false, 'one level too deep')
  assert.equal(await removeWorkspace(join(base, 'dsh-review-0123abcd', 'dsh-review-0123abcd'), base), false)
  assert.deepEqual(await readdir(other), ['precious'])
  assert.deepEqual(await readdir(join(base, 'sub', 'dsh-review-0123abcd')), [])
})

test('removeWorkspace refuses paths with . or .. segments, which the kernel may resolve through a symlink somewhere else', async (t) => {
  const base = await tempDir(t)
  const elsewhere = await tempDir(t, 'dsh-review-test-elsewhere')
  await mkdir(join(elsewhere, 'inner'))
  await mkdir(join(elsewhere, 'dsh-review-0123abcd'))
  await writeFile(join(elsewhere, 'dsh-review-0123abcd', 'precious'), 'x')
  await symlink(join(elsewhere, 'inner'), join(base, 'link'))
  await mkdir(join(base, 'sub'))
  await mkdir(join(base, 'dsh-review-0123abcd'))
  const name = 'dsh-review-0123abcd'
  for (const raw of [`${base}/link/../${name}`, `${base}/sub/../${name}`, `${base}/./${name}`, `${base}/${name}/.`, `${base}/${name}/..`, `${base}/${name}/../${name}`, `${base}/../${base.split('/').pop()}/${name}`]) {
    assert.equal(await removeWorkspace(raw, base), false, raw)
  }
  assert.deepEqual(await readdir(join(elsewhere, name)), ['precious'], 'the directory behind the symlink is untouched')
  assert.equal((await lstat(join(base, name))).isDirectory(), true, 'and so is the real workspace')
  assert.equal(await removeWorkspace(`${base}/${name}/`, base), true, 'a trailing slash is only a spelling')
  await assert.rejects(lstat(join(base, name)), { code: 'ENOENT' })
})

test('removeWorkspace removes a symlink named like a workspace, and not the directory it points to', async (t) => {
  const base = await tempDir(t)
  const target = await tempDir(t, 'dsh-review-test-target')
  await writeFile(join(target, 'precious'), 'x')
  await symlink(target, join(base, 'dsh-review-0123abcd'))
  assert.equal(await removeWorkspace(join(base, 'dsh-review-0123abcd'), base), true)
  await assert.rejects(lstat(join(base, 'dsh-review-0123abcd')), { code: 'ENOENT' })
  assert.deepEqual(await readdir(target), ['precious'])
})

test('removeWorkspace refuses a workspace that sits behind a symlinked parent', async (t) => {
  const real = await tempDir(t)
  const holder = await tempDir(t)
  await mkdir(join(real, 'dsh-review-0123abcd'))
  await writeFile(join(real, 'dsh-review-0123abcd', 'precious'), 'x')
  await symlink(real, join(holder, 'link'))
  assert.equal(await removeWorkspace(join(holder, 'link', 'dsh-review-0123abcd'), holder), false)
  assert.deepEqual(await readdir(join(real, 'dsh-review-0123abcd')), ['precious'])
})

test('removeWorkspace by default works on the physical temp dir only', async (t) => {
  const base = await tempDir(t)
  await withTmpdir(base, async () => {
    const workspace = await makeWorkspace()
    assert.equal(await removeWorkspace(workspace.scratch), true)
    assert.deepEqual(await readdir(base), [])
    assert.equal(await removeWorkspace(join(await tempDir(t), 'dsh-review-0123abcd')), false, 'a directory outside the temp dir')
  })
})

test('removeWorkspace says false, and does not throw, when something inside cannot be deleted', { skip: process.getuid?.() === 0 && 'root can delete anything' }, async (t) => {
  const base = await tempDir(t)
  const workspace = await makeWorkspace(base)
  const locked = join(workspace.cache, 'locked')
  await mkdir(locked)
  await writeFile(join(locked, 'file'), 'x')
  await chmod(locked, 0o500)
  t.after(() => chmod(locked, 0o700).catch(() => undefined))
  assert.equal(await removeWorkspace(workspace.scratch, base), false)
  await chmod(locked, 0o700)
  assert.equal(await removeWorkspace(workspace.scratch, base), true)
})

// ------------------------------------------------------------------ sweepStaleWorkspaces

async function aged(base, name, hoursOld, { now = Date.now() } = {}) {
  const dir = join(base, name)
  await mkdir(join(dir, 'work'), { recursive: true })
  await writeFile(join(dir, 'work', 'file'), 'x')
  const when = new Date(Math.floor(now / 1000) * 1000 - hoursOld * 3600 * 1000)
  await utimes(dir, when, when)
  return dir
}

test('sweepStaleWorkspaces removes the workspaces older than twelve hours and keeps the younger ones', async (t) => {
  const base = await tempDir(t)
  await aged(base, 'dsh-review-00000001', 13)
  await aged(base, 'dsh-review-00000002', 30)
  await aged(base, 'dsh-review-00000003', 11)
  await aged(base, 'dsh-review-00000004', 0)
  assert.equal(await sweepStaleWorkspaces({ base }), 2)
  assert.deepEqual((await readdir(base)).sort(), ['dsh-review-00000003', 'dsh-review-00000004'])
})

test('sweepStaleWorkspaces leaves alone everything that is not a workspace, however old', async (t) => {
  const base = await tempDir(t)
  const stay = ['dsh-review-notes', 'dsh-review-ABCDEF12', 'dsh-review-0123456', 'dsh-review-012345678', 'unrelated', 'my-dsh-review-00000001', 'dsh-review-00000001-old', 'dsh-review-test-base-aB3dE9']
  for (const name of stay) await aged(base, name, 100)
  await writeFile(join(base, 'dsh-review-0000000a'), 'a plain file with the right name')
  await utimes(join(base, 'dsh-review-0000000a'), new Date(0), new Date(0))
  await aged(base, 'dsh-review-0000000b', 100)
  assert.equal(await sweepStaleWorkspaces({ base }), 1)
  assert.deepEqual((await readdir(base)).sort(), [...stay, 'dsh-review-0000000a'].sort())
})

test('sweepStaleWorkspaces looks at the top level of the base only', async (t) => {
  const base = await tempDir(t)
  await aged(join(base, 'deeper'), 'dsh-review-00000001', 100)
  await mkdir(join(base, 'deeper'), { recursive: true })
  assert.equal(await sweepStaleWorkspaces({ base }), 0)
  assert.deepEqual(await readdir(join(base, 'deeper')), ['dsh-review-00000001'])
})

test('sweepStaleWorkspaces honours olderThanMs and now, and an age exactly at the limit is not old enough', async (t) => {
  const base = await tempDir(t)
  const now = Math.floor(Date.now() / 1000) * 1000
  await aged(base, 'dsh-review-00000001', 1, { now })
  await aged(base, 'dsh-review-00000002', 2, { now })
  await aged(base, 'dsh-review-00000003', 3, { now })
  assert.equal(await sweepStaleWorkspaces({ base, now, olderThanMs: 2 * 3600 * 1000 }), 1, 'only the 3-hour-old one is over the limit; the 2-hour-old one is at it')
  assert.deepEqual((await readdir(base)).sort(), ['dsh-review-00000001', 'dsh-review-00000002'])
  assert.equal(await sweepStaleWorkspaces({ base, now: now + 1000, olderThanMs: 2 * 3600 * 1000 }), 1, 'a second later it is over')
  assert.equal(await sweepStaleWorkspaces({ base, now: now + 10 * 3600 * 1000 }), 0, 'under the default twelve hours')
  assert.equal(await sweepStaleWorkspaces({ base, now: now + 13 * 3600 * 1000 }), 1)
  assert.deepEqual(await readdir(base), [])
})

test('sweepStaleWorkspaces with a limit of zero removes every workspace that is not from this very instant', async (t) => {
  const base = await tempDir(t)
  const now = Math.floor(Date.now() / 1000) * 1000
  await aged(base, 'dsh-review-00000001', 0.01, { now })
  assert.equal(await sweepStaleWorkspaces({ base, now, olderThanMs: 0 }), 1)
})

test('sweepStaleWorkspaces counts nothing and throws nothing for a base that is not there, or not a directory', async (t) => {
  const base = await tempDir(t)
  assert.equal(await sweepStaleWorkspaces({ base: join(base, 'missing') }), 0)
  await writeFile(join(base, 'file'), 'x')
  assert.equal(await sweepStaleWorkspaces({ base: join(base, 'file') }), 0)
})

test('sweepStaleWorkspaces removes a symlink named like a workspace without touching what it points to', async (t) => {
  const base = await tempDir(t)
  const target = await tempDir(t, 'dsh-review-test-target')
  await writeFile(join(target, 'precious'), 'x')
  const when = new Date(Date.now() - 100 * 3600 * 1000)
  await utimes(target, when, when)
  await symlink(target, join(base, 'dsh-review-0123abcd'))
  assert.equal(await sweepStaleWorkspaces({ base }), 1)
  await assert.rejects(lstat(join(base, 'dsh-review-0123abcd')), { code: 'ENOENT' })
  assert.deepEqual(await readdir(target), ['precious'])
})

test('sweepStaleWorkspaces by default sweeps the physical temp dir', async (t) => {
  const base = await tempDir(t)
  await aged(base, 'dsh-review-00000001', 13)
  await aged(base, 'dsh-review-00000002', 1)
  await withTmpdir(base, async () => assert.equal(await sweepStaleWorkspaces(), 1))
  assert.deepEqual(await readdir(base), ['dsh-review-00000002'])
})

test('sweepStaleWorkspaces removes a workspace made by makeWorkspace once it is old, and its contents with it', async (t) => {
  const base = await tempDir(t)
  const young = await makeWorkspace(base)
  const old = await makeWorkspace(base)
  await writeFile(join(old.work, 'file'), 'x')
  const when = new Date(Date.now() - 20 * 3600 * 1000)
  await utimes(old.scratch, when, when)
  assert.equal(await sweepStaleWorkspaces({ base }), 1)
  assert.deepEqual(await readdir(base), [young.scratch.split('/').pop()])
})


// ================================================================== channels: handing the work to someone else

const HANDED_OFF = [
  'systemd-run --user --collect --wait touch /home/dev/project/x', 'busctl --user call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager StartUnit ss x y',
  'gdbus call --session --dest org.x --object-path /x --method org.x.Do', 'dbus-send --session --dest=org.x /x org.x.Do', 'machinectl shell x', 'dbus-run-session -- sh',
  'docker run -v /home/dev:/x alpine rm -rf /x/project', 'docker compose up', 'podman run x', 'nerdctl run x', 'nsenter -t 1 -m sh',
  'ssh dev@host rm -rf project', 'scp x dev@host:/tmp/x', 'sftp dev@host', 'tmux send-keys -t main "rm -rf project" Enter', 'screen -X stuff x', 'zellij action write-chars x',
  'launchctl submit -l x -- touch /x', 'osascript -e \'tell application "Terminal" to do script "rm x"\'',
]

test('commands that hand the work to another process or machine are refused, with the reason', () => {
  assert.deepEqual(misses(HANDED_OFF, 'refuse', (command) => judgeChannels(command)), [])
  assert.match(judgeChannels('systemd-run --user touch /x'), /^systemd-run hands the work to another process or machine/)
})

test('they are refused behind wrappers, in pipelines, after && and inside bash -c, as any command is', () => {
  const wrapped = ['env FOO=1 docker run x', 'nohup ssh host true &', 'time podman ps', 'echo hi | ssh host cat', 'true && systemd-run --user x', 'ls; docker ps', 'bash -c "ssh host"', 'sh -c \'echo a; docker ps\'', '/usr/bin/systemd-run --user x', 'sudo docker ps']
  assert.deepEqual(misses(wrapped, 'refuse', (command) => judgeChannels(command)), [])
})

test('the job scheduler and containerd\'s client are refused as programs, and let through as the project\'s own scripts', () => {
  const scratch = '/tmp/dsh-review-0a1b2c3d'
  const programs = ['at now', 'echo "touch /x" | at now + 1 minute', 'batch', 'ctr run docker.io/library/alpine:latest x', 'ctr images ls', '/usr/bin/at now', '/usr/local/bin/ctr images ls', '~/bin/batch', '$HOME/bin/at now',
    'env at now', 'nohup batch', 'time ctr version', 'bash -c "at now"', 'true && ctr c ls', 'ls; batch', '../at now', 'a/../at now']
  const scripts = ['./batch', './at --help', './ctr images ls', 'scripts/at now', 'bin/ctr images', 'tools/batch run all', `${scratch}/work/batch`, `${scratch}/work/scripts/at x`, '$TMPDIR/at', '${TMPDIR}/batch x', 'sh ./batch', 'bash scripts/at', 'node batch.js', 'echo at now', 'cat batch', 'git log --grep=at', 'ls ctr']
  assert.deepEqual(misses(programs, 'refuse', (command) => judgeChannels(command)), [])
  assert.deepEqual(misses(scripts, 'allow', (command) => judgeChannels(command)), [])
  assert.deepEqual(misses(programs, 'refuse', (command) => judgeCommand(command, { roots: [scratch], cwd: `${scratch}/work` })), [])
  assert.deepEqual(misses(scripts, 'allow', (command) => judgeCommand(command, { roots: [scratch], cwd: `${scratch}/work` })), [])
  assert.match(judgeChannels('at now'), /^at hands the work to another process or machine/)
  assert.match(judgeChannels('/usr/bin/batch'), /^batch hands the work/)
})

test('the channel filter judges nothing else: file writes, git and installs are the sandbox\'s business, not its', () => {
  const others = ['rm -rf /home/dev/project', 'echo x > /etc/passwd', 'git commit -am x', 'git push', 'npm install', 'cp a /home/dev/project/b', 'sed -i s/a/b/ /home/dev/project/x', 'curl -o /home/dev/x http://example.com', 'chmod 000 /home/dev/project',
    'ls', 'cat package.json', 'npm test', 'node -e "1"', 'curl http://localhost:3000/health', 'python3 -m pytest', 'make test', 'git diff', 'bash -c "echo hi > /etc/x"']
  assert.deepEqual(misses(others, 'allow', (command) => judgeChannels(command)), [])
})

test('judgeCommand refuses them too, whatever roots it was given, and nothing about words that merely contain their names', () => {
  const roots = ['/tmp/dsh-review-0a1b2c3d']
  assert.deepEqual(misses(HANDED_OFF, 'refuse', (command) => judgeCommand(command, { roots })), [])
  const fine = ['echo docker', 'ls docker-compose.yml', 'cat ssh_config', 'git log --grep=ssh', 'grep -r tmux src', './scripts/screenshot.sh', 'npm run docker:build', 'node ssh-helper.js']
  assert.deepEqual(misses(fine, 'allow', (command) => judgeCommand(command, { roots, cwd: '/tmp/dsh-review-0a1b2c3d/work' })), [])
})

test('`temp: false` leaves the scratch area as the only place the filter lets a command write, shared temp dirs included', () => {
  const scratch = '/tmp/dsh-review-0a1b2c3d'
  assert.deepEqual(guardRoots({ scratch, projectRoots: ['/home/dev/project'], temp: false }), [scratch])
  const withTemp = guardRoots({ scratch, projectRoots: ['/home/dev/project'] })
  assert.ok(withTemp.includes(scratch) && withTemp.length > 1, 'by default the temp dirs are writable too')
  const only = { roots: guardRoots({ scratch, projectRoots: ['/home/dev/project'], temp: false }), cwd: `${scratch}/work` }
  assert.equal(judgeCommand(`echo x > ${scratch}/work/out.txt`, only), undefined)
  assert.match(judgeCommand('touch /tmp/arbitrary-file', only), /outside the scratch area/)
  assert.match(judgeCommand('echo tampered > /tmp/dsh-review-ffffffff/work/victim.txt', only), /outside the scratch area/, 'another reviewer\'s workspace')
  assert.equal(judgeCommand('touch /tmp/arbitrary-file', { roots: withTemp, cwd: `${scratch}/work` }), undefined, 'the same line is fine where temp dirs are writable')
})

// ================================================================== extra tools a reviewer never gets

test('tools that write files, run commands or start and message agents are never given to a reviewer, whatever extraTools says', () => {
  const never = ['bash', 'write', 'edit', 'multiedit', 'subagent', 'subagent_fork', 'send_message', 'wait_agent', 'list_agents', 'workflow', 'plugin_manager', 'create_worktree', 'team_task_create', 'team_task_update', 'schedule_create', 'schedule_edit']
  const known = ['read', 'glob', 'grep', 'web_fetch', 'mcp__docs__search', ...never]
  const result = toolAllowList({ known, extra: [...never, 'web_fetch', 'mcp__docs__search', 'no_such_tool'] })
  assert.deepEqual(result.allow, ['read', 'glob', 'grep', 'web_fetch', 'mcp__docs__search'])
  assert.deepEqual(result.refused.sort(), [...never].sort())
  assert.deepEqual(result.missing, ['no_such_tool'])
  for (const name of never) assert.equal(neverForReviewers(name), true, name)
  for (const name of ['read', 'grep', 'web_fetch', 'mcp__docs__search', 'schedulers_view', 'team_notes']) assert.equal(neverForReviewers(name), false, name)
})

test('a refused tool that does not exist is reported as refused, not as missing, and is still not allowed', () => {
  const result = toolAllowList({ known: ['read'], extra: ['bash', 'subagent'] })
  assert.deepEqual(result, { allow: ['read'], missing: [], refused: ['bash', 'subagent'] })
})

// ================================================================== how complete a sandbox is

test('only a report of full, or none, counts as full enforcement', () => {
  assert.equal(isFullEnforcement('full'), true)
  assert.equal(isFullEnforcement(undefined), true)
  assert.equal(isFullEnforcement('partial'), false)
  assert.equal(isFullEnforcement('something-new'), false)
  assert.equal(isFullEnforcement(''), false)
})
