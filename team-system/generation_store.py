"""Generation-scoped storage for the product adapter's single live task.

The original adapter kept one ``product-task.json`` and every stage file in the
project root.  A replacement request after ``invalidate`` must not be allowed to
read the previous generation's plan, turns, candidate, review or release as its
own state.  This module owns the small amount of layout knowledge needed to
give each generation a separate view while keeping the repository, route and
role definitions shared.

Generation 1 keeps the historical root layout until it is superseded.  When a
new generation is created the old root files are moved into
``generations/<project-key>-g1``.  Later generations live in their own directory
from the start.  Every generation directory gets read-only symlinks to the
shared project configuration, so ``live_project`` can continue to use a single
``root`` argument without risking a cross-generation read.
"""
import json
from pathlib import Path
import shutil
import uuid


GENERATIONS = 'generations'
TASK = 'product-task.json'
INDEX = 'task-index.json'
META = 'generation.json'
SHARED = ('repository', 'route.json', 'roles.json', 'role-settings.json', 'team-template.json',
          'product-binding.json', 'product-role-seed.json', 'product-rework-probe')
MOVED_FILES = ('events.jsonl', 'messages.sqlite', 'parallel-contribution.json')
MOVED_PATTERNS = ('plan-*.json', 'turn-*.json', 'candidate-*.json', 'review-*.json',
                  'release-*.json', 'rejected-*.json', 'returned-*.json',
                  'role-planning-*.json', 'review-retry-*.json', 'dependencies-*.json',
                  'issue-*.lock', 'work-item-authority-*.lock', 'work-item-revoked-*.json', 'peer-wait-*.json', 'usage-*.json', 'core-*.json', 'contribution-*.json')
MOVED_DIRS = ('reviews', 'actors', 'worktrees', 'developer', 'helper', 'helper-repair')


def load(path):
    return json.loads(path.read_text()) if path.exists() else None


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    tmp.write_text(json.dumps(value, indent=2) + '\n')
    tmp.replace(path)


def generation_of(task):
    generation = task.get('generation', 1) if task else 1
    if type(generation) is not int or not 0 < generation <= 2**53 - 1:
        raise ValueError('invalid task generation')
    return generation


def generation_dir(project_root, generation):
    if type(generation) is not int or not 0 < generation <= 2**53 - 1:
        raise ValueError('invalid task generation')
    return project_root / GENERATIONS / f'{project_root.name}-g{generation}'


def current_task(project_root):
    return load(project_root / TASK)


def ensure_shared(project_root, target):
    """Add missing links from a generation view to shared project state."""
    target.mkdir(parents=True, exist_ok=True)
    for name in SHARED:
        source = project_root / name
        destination = target / name
        if source == destination or destination.exists() or destination.is_symlink() or not source.exists():
            continue
        destination.symlink_to(source, target_is_directory=source.is_dir())


def _write_meta(target, project_root, generation, *, archived=False):
    value = {'generation': generation, 'project': str(project_root)}
    if archived:
        value['archived'] = True
    save(target / META, value)


def task_root(project_root, task):
    """Return the directory from which this task's stage files must be read."""
    generation = generation_of(task)
    target = generation_dir(project_root, generation)
    if target.is_dir():
        ensure_shared(project_root, target)
        return target
    if generation == 1:
        return project_root
    raise FileNotFoundError(f'missing generation directory for {generation}')


def archive_legacy(project_root, task):
    """Move generation 1's root-level stage files into an isolated directory."""
    generation = generation_of(task)
    if generation != 1:
        return task_root(project_root, task)
    target = generation_dir(project_root, 1)
    target.mkdir(parents=True, exist_ok=True)
    ensure_shared(project_root, target)
    for name in MOVED_FILES:
        source = project_root / name
        if source.exists() and not (target / name).exists():
            shutil.move(str(source), str(target / name))
    for pattern in MOVED_PATTERNS:
        for source in project_root.glob(pattern):
            destination = target / source.name
            if not destination.exists():
                shutil.move(str(source), str(destination))
    for name in MOVED_DIRS:
        source = project_root / name
        if source.exists() and not (target / name).exists():
            shutil.move(str(source), str(target / name))
    save(target / TASK, task)
    _write_meta(target, project_root, 1, archived=True)
    return target


def new_generation(project_root, task):
    generation = generation_of(task)
    target = generation_dir(project_root, generation)
    target.mkdir(parents=True, exist_ok=True)
    ensure_shared(project_root, target)
    _write_meta(target, project_root, generation)
    save(target / TASK, task)
    return target


def index_task(project_root, task):
    """Remember which generation owned a request id for late-call reporting."""
    index = load(project_root / INDEX) or {}
    if index.get(task['requestId']) != generation_of(task):
        index[task['requestId']] = generation_of(task)
        save(project_root / INDEX, index)


def request_generation(project_root, request_id):
    index = load(project_root / INDEX) or {}
    return index.get(request_id)


def tasks(project_root):
    """Yield every known (task, directory) pair, current first."""
    seen = set()
    current = current_task(project_root)
    if current:
        seen.add((current.get('requestId'), generation_of(current)))
        yield current, task_root(project_root, current)
    root = project_root / GENERATIONS
    if root.is_dir():
        for directory in sorted(root.iterdir()):
            task = load(directory / TASK)
            if not task:
                continue
            marker = (task.get('requestId'), generation_of(task))
            if marker in seen:
                continue
            seen.add(marker)
            ensure_shared(project_root, directory)
            yield task, directory


def find_task(project_root, request_id):
    """Return (task, directory, is_current) for any live or retired request."""
    current = current_task(project_root)
    if current and current.get('requestId') == request_id:
        return current, task_root(project_root, current), True
    generation = request_generation(project_root, request_id)
    if generation is not None:
        target = generation_dir(project_root, generation)
        task = load(target / TASK)
        if task and task.get('requestId') == request_id:
            return task, target, False
    for task, directory in tasks(project_root):
        if task.get('requestId') == request_id:
            return task, directory, False
    return None, None, False


def generation_for_issue(project_root, issue, item=None):
    """Find the generation that owns a Paperclip issue, without global state."""
    issue = str(issue)
    parent = (item or {}).get('parentId')
    for task, directory in tasks(project_root):
        plan = task.get('planIssueId')
        if plan and (str(plan) == issue or (parent and str(plan) == str(parent))):
            return directory, task
    return None, None


def tag_for(root, tag):
    meta = load(root / META) or {}
    generation = meta.get('generation', 1)
    return tag if generation <= 1 else f'{tag}-g{generation}'

def title_for(root, title):
    meta = load(root / META) or {}
    generation = meta.get('generation', 1)
    return title if generation <= 1 else f'{title} - g{generation}'
